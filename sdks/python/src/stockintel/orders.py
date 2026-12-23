"""Orders and their updates."""

from __future__ import annotations

import queue
import threading
from dataclasses import dataclass, replace
from datetime import datetime, timezone

from ._proto import capri_pb2 as pb
from .errors import OrderNotConfirmed, api_error

# The server never sends SUBMITTED; RECEIVED means it has the order, nothing filled yet.
_NAMES = {
    pb.ORDER_STATUS_SUBMITTED: "submitted",
    pb.ORDER_STATUS_RECEIVED: "submitted",
    pb.ORDER_STATUS_PARTIAL: "partially filled",
    pb.ORDER_STATUS_UNSPECIFIED: "unknown",
}
FINAL = {"filled", "cancelled", "rejected", "error", "terminated", "expired"}


def status_name(value: int) -> str:
    if value in _NAMES:
        return _NAMES[value]
    try:
        return pb.OrderStatus.Name(value).removeprefix("ORDER_STATUS_").lower()
    except ValueError:
        return "unknown"


def _not_confirmed(why: str) -> OrderNotConfirmed:
    # Never resent: an order with no definite answer may still have been placed.
    return OrderNotConfirmed(
        f"Couldn't confirm the order: {why}. It may or may not have been placed, and it was not "
        "sent again. Check your orders in StockIntel before trying again."
    )


def _name(enum, value: int) -> str:
    try:
        return enum.Name(value).split("_", 2)[-1].replace("_", " ").lower()
    except ValueError:
        return "unknown"


@dataclass(frozen=True)
class Update:
    """One change to an order. outside: the order was placed outside this program."""

    status: str
    filled: float
    remaining: float
    message: str
    symbol: str = ""
    broker_order_id: str = ""
    exchange_order_id: str = ""
    gtc_order_id: str = ""
    outside: bool = False


def _refusal(text: str) -> str:
    """The broker's reject text as a sentence; codes like NOT_ENOUGH_FUNDS become words."""
    if text.isupper() or "_" in text:
        text = text.replace("_", " ").lower()
    return f"The order was refused by the broker: {text.rstrip('.')}." if text else "The order was refused by the broker."


def _update(ex: pb.OrderExecution, outside: bool = False) -> Update:
    status = status_name(ex.status)
    message = _refusal(ex.message) if status in ("rejected", "error") else ex.message
    return Update(status, ex.quantity_executed, ex.quantity_remaining, message,
                  ex.symbol, ex.broker_order_id, ex.exchange_order_id, ex.gtc_order_id, outside)


@dataclass(frozen=True)
class OrderInfo:
    """One order from ``client.list_orders()``. gtc: a good-till-cancelled order (its own status names)."""

    symbol: str
    side: str
    quantity: float
    price: float
    filled: float
    status: str
    type: str
    gtc: bool
    broker_order_id: str
    exchange_order_id: str
    gtc_order_id: str

    @classmethod
    def from_pb(cls, o: pb.Order, gtc: bool) -> "OrderInfo":
        return cls(o.symbol, _name(pb.OrderSide, o.side), o.quantity, o.price, sum(f.quantity for f in o.fills),
                   status_name(o.status), _name(pb.OrderType, o.type), gtc,
                   o.broker_order_id, o.exchange_order_id, o.gtc_order_id)


@dataclass(frozen=True)
class Position:
    symbol: str
    quantity: int
    average_price: float
    market_value: float


@dataclass(frozen=True)
class AccountFigures:
    """``client.get_account()``. last_updated: when the figures were last refreshed (UTC);
    the server refreshes figures older than 5 minutes."""

    balance: float
    buying_power: float
    positions: list[Position]
    last_updated: datetime | None

    @classmethod
    def from_pb(cls, a: pb.GetAccountResponse) -> "AccountFigures":
        updated = a.last_updated.ToDatetime(tzinfo=timezone.utc) if a.HasField("last_updated") else None
        return cls(a.balance, a.buying_power,
                   [Position(p.symbol, p.quantity, p.avg_price, p.market_value) for p in a.positions], updated)


class Order:
    """An order placed on this connection. Iterate ``updates()`` to follow it."""

    def __init__(self, request_id: str, quotas=None, type: str = ""):
        self.request_id = request_id
        self._quotas, self._type = quotas, type
        self.status = "submitted"
        self.filled = 0.0
        self.broker_order_id = self.exchange_order_id = self.gtc_order_id = ""  # known once updates arrive
        self.acked = threading.Event()
        self.error: Exception | None = None
        self._queue: queue.Queue = queue.Queue()
        self._done = False
        self._last: Update | None = None  # the latest update, for a late cancel refusal

    def __repr__(self) -> str:
        return f"<Order {self.status} filled={self.filled:g}>"

    def put(self, frame: pb.ServerFrame | Exception) -> None:
        """Called by the connection's reader thread for every frame with this request_id,
        or with ConnectionLost when the socket ends."""
        kind = frame.WhichOneof("payload") if isinstance(frame, pb.ServerFrame) else None
        if kind == "execution_event":
            ex = frame.execution_event.execution
            update = self._last = _update(ex)
            self.status, self.filled = update.status, update.filled
            self.broker_order_id = ex.broker_order_id or self.broker_order_id
            self.exchange_order_id = ex.exchange_order_id or self.exchange_order_id
            self.gtc_order_id = ex.gtc_order_id or self.gtc_order_id
            self._queue.put(update)
        elif kind == "place_order":
            self.acked.set()
        elif kind == "error":
            error = api_error(frame.error, self._quotas, self._type)
            if error.code in ("UPSTREAM_UNAVAILABLE", "INTERNAL"):
                self._fail(_not_confirmed("the trading service did not answer"))
            elif self.acked.is_set():
                # A refusal after the acknowledgement (e.g. not enough funds) ends the order.
                self.status = "rejected"
                self._queue.put(Update("rejected", self.filled, 0.0, str(error)))
            else:
                self._fail(error)
        elif kind is None:  # ConnectionLost
            self._fail(frame if self.acked.is_set() else _not_confirmed(frame.why))

    def _fail(self, error: Exception) -> None:
        self.error = error
        self.acked.set()
        self._queue.put(error)

    def updates(self):
        """Yield each update in arrival order, ending after a final status."""
        while not self._done:
            item = self._queue.get()
            if isinstance(item, Exception):
                self._done = True
                raise item
            self._done = item.status in FINAL
            yield item


class Cancel:
    """A cancel sent on this connection. acked once the Trading API acknowledges it; what happens
    next (cancelled, or a late refusal) goes to the order's updates() if it was placed here,
    else to outside updates."""

    def __init__(self, request_id: str, order, outside: queue.Queue):
        self.request_id = request_id
        self.acked = threading.Event()
        self.error: Exception | None = None
        self._order = order
        self._to = order._queue if isinstance(order, Order) else outside  # where a late refusal goes
        self._events = order if isinstance(order, Order) else outside  # where its order's events go

    def put(self, frame: pb.ServerFrame | Exception) -> None:
        """Called by the connection's reader thread for every frame with this request_id,
        or with ConnectionLost when the socket ends."""
        kind = frame.WhichOneof("payload") if isinstance(frame, pb.ServerFrame) else None
        if kind == "cancel_order":
            self.acked.set()
        elif kind == "execution_event":
            self._events.put(frame)
        elif kind == "error":
            error = api_error(frame.error, cancelling=True)
            if self.acked.is_set():
                self._to.put(self._refused(str(error)))
                return
            if error.code in ("UPSTREAM_UNAVAILABLE", "INTERNAL") and error.reason != "execution_error":
                error = cancel_not_confirmed("the trading service did not answer")
            self._fail(error)
        elif kind is None and not self.acked.is_set():  # ConnectionLost; after the ack the order's stream reports it
            self._fail(cancel_not_confirmed(frame.why))

    def _fail(self, error: Exception) -> None:
        self.error = error
        self.acked.set()

    def _refused(self, message: str) -> Update:
        """The order as last seen, unchanged except for why the cancel was refused."""
        o = self._order
        if isinstance(o, Order):
            return replace(o._last, status=o.status, message=message)  # it has ids, so it has had an update
        if isinstance(o, Update):
            return replace(o, message=message, outside=True)
        filled = getattr(o, "filled", 0.0)
        return Update(getattr(o, "status", "unknown"), filled, getattr(o, "quantity", filled) - filled, message,
                      getattr(o, "symbol", ""), o.broker_order_id, o.exchange_order_id, o.gtc_order_id, outside=True)


def cancel_not_confirmed(why: str) -> OrderNotConfirmed:
    # Never resent, like an order: the first cancel may still go through.
    return OrderNotConfirmed(
        f"Couldn't confirm the cancel: {why}. The order may or may not have been cancelled, and the cancel "
        "was not sent again. Check your orders in StockIntel before trying again."
    )
