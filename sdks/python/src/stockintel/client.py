"""Connection to the StockIntel Trading API."""

from __future__ import annotations

import logging
import os
import queue
import sys
import threading
import time
import uuid

from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect as ws_connect

from ._proto import capri_pb2 as pb
from .errors import (
    INVALID_CODE_MESSAGE,
    ChooseAccount,
    CodeRequired,
    ConnectTimeout,
    InvalidCode,
    LimitReached,
    OrderNotConfirmed,
    StockIntelError,
    api_error,
    connection_lost,
    refused_at_connect,
    type_names,
)
from .orders import AccountFigures, Cancel, Order, OrderInfo, Update, _update, cancel_not_confirmed

DEFAULT_URL = "wss://trading.stockintel.com/ws/v1"
DEFAULT_TIMEOUT = 15.0
NO_ANSWER = "The Trading API didn't answer. Try again later."
NO_EMAIL = "Add an email address in your StockIntel settings, then connect again."
_ENVIRONMENTS = {"si_sb_": "sandbox", "si_lv_": "live"}
PAGE = 25  # the server's largest ListOrders page
KEEPALIVE = 20.0  # seconds between our own pings, and to wait for each answer: finds a silent network loss
_CONNECTED = {"sandbox": "Connected to the StockIntel sandbox.", "live": "Connected to StockIntel live trading."}


class _NoDebug(logging.LoggerAdapter):
    # websockets logs request headers (the key) and frames (the PIN) at DEBUG, so never enable it.
    def isEnabledFor(self, level):
        return level > logging.DEBUG and self.logger.isEnabledFor(level)


def connect(
    api_key: str,
    *,
    url: str | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    account: str | None = None,
    interactive: bool | None = None,
    quiet: bool = False,
) -> "Client":
    """Connect, ask for the emailed code if the key needs one, and return a ready client.

    url: the Trading API address. Defaults to the STOCKINTEL_URL environment variable, else
    the production address.
    interactive: ask for the code at the keyboard. Defaults to whether stdin is a terminal;
    when False and a code is needed, raises CodeRequired.
    account: the client code to trade on, needed only when the key has more than one active
    account; without it, orders and ``client.account`` raise ChooseAccount listing them.
    quiet: don't print the connection summary.
    """
    url = url or os.environ.get("STOCKINTEL_URL") or DEFAULT_URL
    client = Client(api_key, url=url, timeout=timeout, account=account, quiet=quiet)
    client._open(sys.stdin.isatty() if interactive is None else interactive)
    return client


class Client:
    """One connection to the Trading API. Create it with ``stockintel.connect``."""

    def __init__(self, api_key, *, url=DEFAULT_URL, timeout=DEFAULT_TIMEOUT, account=None, quiet=False):
        prefix = api_key[:6]
        if prefix not in _ENVIRONMENTS:
            raise StockIntelError("A Trading API key starts with si_sb_ or si_lv_.")
        self.environment = _ENVIRONMENTS[prefix]
        self.quotas = None
        self._accounts = None  # active accounts, once the session is unlocked
        self._key = api_key
        self._masked = prefix + "…"
        self._url = url
        self._timeout = timeout
        self._account_name = account
        self._quiet = quiet
        self._pending = {}  # request_id -> anything with put(frame), fed by the reader thread
        # shortcut: unbounded; events pile up if outside_updates() is never read. Cap it if that bites.
        self._outside = queue.Queue()  # ExecutionEvents for no request this connection is following
        self._ws = None
        self._lost = None  # ConnectionLost once the socket has ended
        self._closing = False

    def __repr__(self):
        return f"<stockintel.Client {self.environment} key={self._masked}>"

    def _open(self, interactive: bool) -> None:
        deadline = time.monotonic() + self._timeout
        try:
            self._ws = ws_connect(
                self._url,
                additional_headers={"Authorization": f"Bearer {self._key}"},
                subprotocols=["capri.v1"],
                open_timeout=self._timeout,
                # websockets' own thread answers the server's pings; ours find a connection gone silent.
                ping_interval=KEEPALIVE,
                ping_timeout=KEEPALIVE,
                close_timeout=KEEPALIVE / 2,  # a silent network won't answer our close either
                compression=None,
                legacy=True,  # return the connection itself (no auto-reconnect); still the sync client
                logger=_NoDebug(logging.getLogger("stockintel.transport"), {}),
            )
            first = pb.ServerFrame.FromString(self._ws.recv(timeout=max(0, deadline - time.monotonic())))
        except TimeoutError:
            self.close()
            raise ConnectTimeout(NO_ANSWER) from None
        except InvalidStatus as e:
            raise refused_at_connect(e.response.status_code, e.response.body or b"") from None
        if not first.HasField("welcome"):
            self.close()
            raise StockIntelError("The Trading API sent an unexpected first message.")
        welcome = first.welcome
        if welcome.otp_required and not welcome.has_email:
            self.close()
            raise StockIntelError(NO_EMAIL)
        threading.Thread(target=self._read, daemon=True).start()
        if not welcome.otp_required:
            return self._unlock(welcome)
        if not interactive:
            raise CodeRequired(welcome.otp_message, self)
        print(welcome.otp_message)
        while True:
            try:
                return self.submit_code(input("Enter the 5-digit code: "))
            except InvalidCode as e:
                print(e)

    def _read(self) -> None:
        # Reads everything into our own queues at once, so websockets' 16-message buffer never
        # fills and its thread keeps answering pings while the program is busy.
        try:
            for data in self._ws:
                if isinstance(data, bytes):
                    frame = pb.ServerFrame.FromString(data)
                    target = self._pending.get(frame.request_id)
                    if target is not None:
                        target.put(frame)
                    elif frame.HasField("execution_event"):
                        # No request_id, or one this connection didn't send (e.g. orders from an earlier connection)
                        self._outside.put(frame)
        except ConnectionClosed:
            pass
        finally:
            # Never reconnect: tell everyone waiting, and every later call, why it ended.
            self._lost = connection_lost(self._ws.protocol.close_rcvd, self._closing)
            for target in [*self._pending.values(), self._outside]:
                target.put(self._lost)

    def _send(self, target, **command) -> str:
        request_id = getattr(target, "request_id", None) or str(uuid.uuid4())
        self._pending[request_id] = target
        if self._lost is None:  # checked after registering, so the reader can't miss this target
            try:
                self._ws.send(pb.ClientFrame(request_id=request_id, **command).SerializeToString())
                return request_id
            except ConnectionClosed:
                pass
        self._pending.pop(request_id, None)
        raise self._lost or connection_lost(self._ws.protocol.close_rcvd, self._closing)

    def _ask(self, **command) -> pb.ServerFrame:
        """Send one command and return its answer; raises the plain-words error if refused."""
        answers = queue.Queue()
        request_id = self._send(answers, **command)
        try:
            frame = answers.get(timeout=self._timeout)
        except queue.Empty:
            raise ConnectTimeout(NO_ANSWER) from None
        finally:
            self._pending.pop(request_id, None)
        if isinstance(frame, Exception):
            raise frame
        if frame.HasField("error"):
            if frame.error.code == pb.ERROR_CODE_INVALID_OTP:
                raise InvalidCode(INVALID_CODE_MESSAGE)
            raise api_error(frame.error, self.quotas)
        return frame

    def submit_code(self, code: str) -> None:
        """Send the emailed 5-digit code. Raises InvalidCode if it is wrong or expired."""
        self._unlock(self._ask(submit_otp=pb.SubmitOtpRequest(code=code.strip())).submit_otp)

    def _unlock(self, unlocked) -> None:
        """Take accounts and quotas from a Welcome or SubmitOtpResponse."""
        self.quotas = unlocked.quotas
        active = [a for a in unlocked.accounts if a.status == pb.ACCOUNT_STATUS_ACTIVE]
        if self._account_name:
            active = [a for a in active if a.client_code == self._account_name]
        if not active:
            self.close()
            raise StockIntelError("No active trading account found for this key.")
        self._accounts = active
        if not self._quiet:
            print(self.summary())

    @property
    def account(self):
        """The account orders go to; None until the emailed code is entered.

        Raises ChooseAccount when the key has several active accounts and none was named."""
        if self._accounts is not None and len(self._accounts) > 1:
            raise ChooseAccount(self._accounts)
        return self._accounts[0] if self._accounts else None

    def summary(self) -> str:
        """Where the client is connected and the plan's order limits."""
        q = self.quotas

        def n(value):
            return "unlimited" if value == -1 else str(value)

        return "\n".join([
            _CONNECTED[self.environment],
            f"Orders per day: {n(q.orders_per_day)}",
            f"Requests per minute: {n(q.api_requests_per_minute)}",
            f"Different stocks per day: {n(q.distinct_symbols_per_day)}",
            f"Order types: {', '.join(type_names(q)) or 'none'}",
            f"Active GTC orders: {n(q.gtc_active_orders)}",
        ])

    def place_order(self, symbol, side, quantity, price, pin, *, type="limit", market="REG", gtc=False) -> Order:
        """Place an order and wait for the Trading API to accept it. Never sent twice.

        side: "buy", "sell", "borrow" or "short sell". type: "limit", "market",
        "market to limit" or "stop loss". Quantity and price must be positive.
        gtc: good till cancelled (limit and stop loss orders only).
        """
        account = self._trading_account()
        order = Order(str(uuid.uuid4()), self.quotas, type)
        self._send(order, place_order=pb.PlaceOrderRequest(
            broker_code=account.broker_code,
            client_code=account.client_code,
            market=pb.Market.Value("MARKET_" + market.upper()),
            symbol=symbol,
            type=pb.OrderType.Value("ORDER_TYPE_" + type.upper().replace(" ", "_")),
            side=pb.OrderSide.Value("ORDER_SIDE_" + side.upper().replace(" ", "_")),
            quantity=quantity,
            price=price,
            pin=pin,
            time_in_force=pb.TIME_IN_FORCE_GTC if gtc else pb.TIME_IN_FORCE_UNSPECIFIED,
        ))
        if not order.acked.wait(self._timeout):
            raise OrderNotConfirmed(
                "Couldn't confirm the order: the Trading API didn't answer in time. It may or may not "
                "have been placed, and it was not sent again. Check your orders in StockIntel before trying again."
            )
        if order.error:
            raise order.error
        return order

    def _trading_account(self):
        account = self.account
        if account is None:
            raise StockIntelError("Enter the emailed code before trading.")
        return account

    def cancel_order(self, order, pin: str) -> None:
        """Send a cancel and return once the Trading API acknowledges it. Never sent twice.

        order: an Order placed here, an OrderInfo from list_orders(), or an Update from
        outside_updates(): anything with broker_order_id, exchange_order_id or gtc_order_id.
        The outcome arrives as an update: on order.updates() for an Order placed here, else on
        outside_updates(). It is "cancelled", or the order's current status with a message saying
        why it was not cancelled. Raises ApiError when refused straight away (e.g. a wrong PIN).
        """
        account = self._trading_account()
        ids = [getattr(order, f, "") for f in ("broker_order_id", "exchange_order_id", "gtc_order_id")]
        if not any(ids):
            raise StockIntelError("This order has no order id yet, so it can't be cancelled. Wait for its first update.")
        cancel = Cancel(str(uuid.uuid4()), order, self._outside)
        # shortcut: stays registered after the ack, to pass on its late refusal; one entry per cancel.
        self._send(cancel, cancel_order=pb.CancelOrderRequest(
            broker_code=account.broker_code, client_code=account.client_code, pin=pin,
            broker_order_id=ids[0], exchange_order_id=ids[1], gtc_order_id=ids[2],
        ))
        if not cancel.acked.wait(self._timeout) or cancel.error:
            self._pending.pop(cancel.request_id, None)
            raise cancel.error or cancel_not_confirmed("the Trading API didn't answer in time")

    def list_orders(self) -> list[OrderInfo]:
        """Every order on the account, fetching every page: orders sent to the exchange, then
        good-till-cancelled orders (gtc=True, with their own statuses such as "scheduled")."""
        account = self._trading_account()
        orders, first = [], True
        for gtc in (False, True):
            offset = 0
            while True:
                try:
                    page = self._ask(list_orders=pb.ListOrdersRequest(
                        broker_code=account.broker_code, client_code=account.client_code,
                        offset=offset, count=PAGE, gtc=gtc,
                    )).list_orders
                except LimitReached as e:
                    # Each page is a request: wait out the per-minute limit mid-list, but not on the first page.
                    if first or e.reason != "api_rate_exceeded":
                        raise
                    time.sleep(e.retry_after or 1)
                    continue
                first = False
                orders += [OrderInfo.from_pb(o, gtc) for o in page.orders]
                offset += len(page.orders)
                if not page.orders or offset >= page.total:
                    break
        return orders

    def get_account(self) -> AccountFigures:
        """Balance, buying power, positions and when the figures were last updated."""
        account = self._trading_account()
        return AccountFigures.from_pb(self._ask(get_account=pb.GetAccountRequest(
            broker_code=account.broker_code, client_code=account.client_code,
        )).get_account)

    def outside_updates(self):
        """Yield updates for orders this program is not following: placed elsewhere (e.g. in the
        StockIntel app), by an earlier connection, or cancelled here from list_orders(). Each has outside=True, in arrival order. Ends when this program closes the connection;
        raises ConnectionLost if it drops."""
        while True:
            item = self._outside.get()
            if isinstance(item, Exception):
                self._outside.put(item)  # later calls end the same way
                if self._closing:
                    return
                raise item
            yield item if isinstance(item, Update) else _update(item.execution_event.execution, outside=True)

    def close(self) -> None:
        self._closing = True
        if self._ws is not None:
            self._ws.close()
