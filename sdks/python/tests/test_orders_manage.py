import threading
import time
from datetime import datetime, timezone

import pytest
from google.protobuf.timestamp_pb2 import Timestamp
from websockets.exceptions import ConnectionClosed

import stockintel
from stockintel._proto import capri_pb2 as pb

from fake_capri import ACCOUNT, QUOTAS, SANDBOX_KEY, fake_capri, receive, send, welcome
from test_connection import ACCOUNT_2, LIVE_KEY


def serving(respond, accounts=None):
    """Answer every client frame with respond(ws, frame); every frame is kept in handler.seen."""
    def handler(ws):
        if accounts:
            send(ws, welcome=pb.Welcome(environment="live", accounts=accounts, quotas=QUOTAS))
        else:
            send(ws, welcome=welcome())
        try:
            while True:
                frame = receive(ws)
                handler.seen.append(frame)
                respond(ws, frame)
        except (ConnectionClosed, TimeoutError):
            pass
        finally:
            handler.done.set()
    handler.seen, handler.done = [], threading.Event()
    return handler


def run(respond, action, **connect):
    """Connect to a fake server answering with respond, return (action(client), client frames)."""
    handler = serving(respond)
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True, **connect)
        try:
            return action(client), handler.seen
        finally:
            client.close()
            handler.done.wait(5)


def execution(status, **fields):
    fields = {"symbol": "OGDC", **fields}
    return pb.ExecutionEvent(execution=pb.OrderExecution(
        broker_code="SB01", client_code="C1001", quantity=50, status=status, **fields))


def cancel_answers(*after_ack):
    """Ack a cancel, then send each (request_id or None for the cancel's own, payload name, value)."""
    def respond(ws, frame):
        if frame.HasField("cancel_order"):
            send(ws, frame.request_id, cancel_order=pb.CancelOrderResponse())
            for rid, name, value in after_ack:
                send(ws, frame.request_id if rid is None else rid, **{name: value})
    return respond


class Listed:
    def __init__(self, **ids):
        self.broker_order_id = ids.get("broker_order_id", "")
        self.exchange_order_id = ids.get("exchange_order_id", "")
        self.gtc_order_id = ids.get("gtc_order_id", "")


def placed_and_queued(ws, frame, respond):
    """Ack a PlaceOrder and send it queued as B1; remember its request_id on respond.place_id."""
    respond.place_id = frame.request_id
    send(ws, frame.request_id, place_order=pb.PlaceOrderResponse())
    send(ws, frame.request_id, execution_event=execution(pb.ORDER_STATUS_QUEUED, broker_order_id="B1",
                                                         quantity_remaining=50))


def test_ac14_cancel_returns_on_ack_and_cancelled_arrives_on_the_order():
    def respond(ws, frame):
        if frame.HasField("place_order"):
            placed_and_queued(ws, frame, respond)
        elif frame.HasField("cancel_order"):
            send(ws, frame.request_id, cancel_order=pb.CancelOrderResponse())
        else:  # held back until the next request, so cancel_order can only have returned on the ack
            send(ws, frame.request_id, get_account=pb.GetAccountResponse())
            # the cancelled event follows the order it cancels, on the order's request_id
            send(ws, respond.place_id, execution_event=execution(
                pb.ORDER_STATUS_CANCELLED, broker_order_id="B2", broker_orig_order_id="B1"))

    def action(client):
        order = client.place_order("OGDC", "buy", 50, 100.0, "1234")
        updates = order.updates()
        assert next(updates).status == "queued"
        returned = client.cancel_order(order, pin="1234")
        client.get_account()
        return returned, list(updates), order.status

    (returned, rest, status), seen = run(respond, action)
    assert returned is None
    assert [(u.status, u.outside) for u in rest] == [("cancelled", False)] and status == "cancelled"
    sent = seen[1].cancel_order
    assert (sent.broker_order_id, sent.client_code, sent.pin) == ("B1", "C1001", "1234")


def test_ac15_late_refusal_shows_on_the_order_and_keeps_its_status():
    def respond(ws, frame):
        if frame.HasField("place_order"):
            placed_and_queued(ws, frame, respond)
        else:
            send(ws, frame.request_id, cancel_order=pb.CancelOrderResponse())
            send(ws, frame.request_id, error=pb.Error(code=pb.ERROR_CODE_INVALID_REQUEST, reason="order_not_found"))

    def action(client):
        order = client.place_order("OGDC", "buy", 50, 100.0, "1234")
        updates = order.updates()
        next(updates)
        client.cancel_order(order, pin="1234")
        return next(updates), order.status

    (update, status), seen = run(respond, action)
    assert (update.status, update.remaining, update.broker_order_id, update.outside) == ("queued", 50, "B1", False)
    assert update.message == (
        "The order was not cancelled because no open order with that id was found: it may have already finished.")
    assert status == "queued"
    assert [f.WhichOneof("command") for f in seen] == ["place_order", "cancel_order"]  # never resent


def test_ac14_scheduled_gtc_order_from_the_list_shows_cancelled_on_outside_updates():
    respond = cancel_answers(("", "execution_event", execution(pb.ORDER_STATUS_CANCELLED, gtc_order_id="G7")))
    gtc = stockintel.OrderInfo("OGDC", "buy", 50, 100.0, 0, "scheduled", "limit", True, "", "", "G7")
    (returned, cancelled), seen = run(respond, lambda c: (c.cancel_order(gtc, "1234"), next(c.outside_updates())))
    assert returned is None
    assert cancelled.status == "cancelled" and cancelled.gtc_order_id == "G7" and cancelled.outside
    assert seen[0].cancel_order.gtc_order_id == "G7" and seen[0].cancel_order.broker_order_id == ""


def test_ac14_cancelled_event_on_the_cancels_own_request_id_goes_to_outside_updates():
    respond = cancel_answers((None, "execution_event", execution(pb.ORDER_STATUS_CANCELLED, broker_order_id="B1")))
    cancelled, _ = run(respond, lambda c: (c.cancel_order(Listed(broker_order_id="B1"), "1234"),
                                           next(c.outside_updates()))[1])
    assert (cancelled.status, cancelled.broker_order_id, cancelled.outside) == ("cancelled", "B1", True)


@pytest.mark.parametrize("answer, message", [
    (pb.Error(code=pb.ERROR_CODE_INVALID_REQUEST, reason="order_not_found"),
     "The order was not cancelled because no open order with that id was found: it may have already finished."),
    (pb.Error(code=pb.ERROR_CODE_INVALID_REQUEST, reason="gtc_not_cancellable"),
     "The order was not cancelled because this good-till-cancelled order has already ended."),
    (pb.Error(code=pb.ERROR_CODE_INVALID_REQUEST, reason="gtc_cancel_unavailable"),
     "The order was not cancelled because this good-till-cancelled order is at the exchange and can't be "
     "cancelled right now. Try again later."),
    (pb.Error(code=pb.ERROR_CODE_INTERNAL, reason="execution_error"),
     "The order was not cancelled because the broker refused the cancel."),
])
def test_ac15_late_refusal_of_a_listed_order_shows_on_outside_updates(answer, message):
    listed = stockintel.OrderInfo("OGDC", "buy", 50, 100.0, 20, "partially filled", "limit", False, "B1", "", "")
    update, seen = run(cancel_answers((None, "error", answer)),
                       lambda c: (c.cancel_order(listed, "1234"), next(c.outside_updates()))[1])
    assert update == stockintel.Update("partially filled", 20, 30, message, "OGDC", "B1", "", "", outside=True)
    assert [f.WhichOneof("command") for f in seen] == ["cancel_order"]  # never resent


@pytest.mark.parametrize("answer, cls, message", [
    (pb.Error(code=pb.ERROR_CODE_INVALID_PIN), stockintel.ApiError,
     "The order was not cancelled because the trading PIN is wrong."),
    (pb.Error(code=pb.ERROR_CODE_PIN_NOT_SETUP), stockintel.ApiError,
     "The order was not cancelled because no trading PIN is set. Set one in StockIntel first."),
    (pb.Error(code=pb.ERROR_CODE_RATE_LIMITED, reason="order_rate_exceeded", retry_info=pb.RetryInfo(retry_after_ms=200)),
     stockintel.LimitReached, "Order action limit reached: at most 5 order actions per second. Try again in 0.2 seconds."),
])
def test_ac15_refusal_before_the_ack_is_raised_and_not_resent(answer, cls, message):
    def respond(ws, frame):
        send(ws, frame.request_id, error=answer)

    def action(client):
        with pytest.raises(cls) as raised:
            client.cancel_order(Listed(exchange_order_id="E1"), "0000")
        return str(raised.value)

    shown, seen = run(respond, action)
    assert shown == message
    assert [f.WhichOneof("command") for f in seen] == ["cancel_order"]


def test_ac15_cancel_without_ack_is_not_confirmed_and_not_resent():
    def action(client):
        client._timeout = 0.3
        with pytest.raises(stockintel.OrderNotConfirmed) as raised:
            client.cancel_order(Listed(broker_order_id="B1"), "1234")
        return str(raised.value)

    shown, seen = run(lambda ws, frame: None, action)
    assert shown.startswith("Couldn't confirm the cancel: the Trading API didn't answer in time.")
    assert "Check your orders in StockIntel before trying again." in shown
    assert [f.WhichOneof("command") for f in seen] == ["cancel_order"]


def order(n, status=pb.ORDER_STATUS_FILLED, **fields):
    fields = {"fills": [pb.OrderFill(price=10.5, quantity=60), pb.OrderFill(price=10.5, quantity=40)], **fields}
    return pb.Order(symbol=f"S{n}", side=pb.ORDER_SIDE_BUY, type=pb.ORDER_TYPE_LIMIT, quantity=100, price=10.5,
                    status=status, **fields)


def test_ac16_list_fetches_every_page_and_gtc_orders_with_their_own_status():
    def respond(ws, frame):
        req = frame.list_orders
        if req.gtc:
            page = pb.ListOrdersResponse(total=1, orders=[
                order(99, pb.ORDER_STATUS_SCHEDULED, gtc_order_id="G1", fills=[])])
        else:
            n = min(25, 60 - req.offset)
            page = pb.ListOrdersResponse(offset=req.offset, count=n, total=60,
                                         orders=[order(req.offset + i) for i in range(n)])
        send(ws, frame.request_id, list_orders=page)

    orders, seen = run(respond, lambda c: c.list_orders())
    assert [(f.list_orders.offset, f.list_orders.gtc) for f in seen] == [(0, False), (25, False), (50, False), (0, True)]
    assert all(f.list_orders.count == 25 and f.list_orders.client_code == "C1001" for f in seen)
    assert len(orders) == 61
    first, gtc = orders[0], orders[-1]
    assert (first.symbol, first.side, first.quantity, first.price, first.filled, first.status) == (
        "S0", "buy", 100, 10.5, 100, "filled")
    assert (gtc.symbol, gtc.status, gtc.filled, gtc.gtc, gtc.gtc_order_id) == ("S99", "scheduled", 0, True, "G1")


RATE = pb.Error(code=pb.ERROR_CODE_RATE_LIMITED, reason="api_rate_exceeded", retry_info=pb.RetryInfo(retry_after_ms=50))


def test_d17_list_waits_out_the_request_limit_after_the_first_page_and_completes():
    def respond(ws, frame):
        req = frame.list_orders
        if req.offset == 25 and not respond.refused:
            respond.refused = time.monotonic()
            send(ws, frame.request_id, error=RATE)
            return
        if req.offset == 25:
            respond.waited = time.monotonic() - respond.refused
        n = 0 if req.gtc else min(25, 30 - req.offset)
        send(ws, frame.request_id, list_orders=pb.ListOrdersResponse(
            total=0 if req.gtc else 30, orders=[order(req.offset + i) for i in range(n)]))
    respond.refused = None

    orders, seen = run(respond, lambda c: c.list_orders())
    assert len(orders) == 30
    assert [(f.list_orders.offset, f.list_orders.gtc) for f in seen] == [(0, False), (25, False), (25, False), (0, True)]
    assert respond.waited >= 0.05


def test_d17_list_refused_on_the_first_page_raises_the_request_limit():
    def action(client):
        with pytest.raises(stockintel.LimitReached) as raised:
            client.list_orders()
        return str(raised.value)

    shown, seen = run(lambda ws, frame: send(ws, frame.request_id, error=RATE), action)
    assert shown == "Request limit reached: your plan allows 60 requests per minute. Try again in 0.05 seconds."
    assert len(seen) == 1


def test_ac17_account_shows_balance_buying_power_positions_and_last_updated():
    updated = Timestamp()
    updated.FromDatetime(datetime(2026, 12, 22, 10, 30, tzinfo=timezone.utc))

    def respond(ws, frame):
        send(ws, frame.request_id, get_account=pb.GetAccountResponse(
            balance=250000.0, buying_power=180000.0, last_updated=updated, positions=[
                pb.Position(symbol="OGDC", quantity=500, avg_price=110.25, market_value=57500.0, market_price=115.0)]))

    figures, seen = run(respond, lambda c: c.get_account())
    assert (figures.balance, figures.buying_power) == (250000.0, 180000.0)
    assert figures.positions == [stockintel.Position("OGDC", 500, 110.25, 57500.0)]
    assert figures.last_updated == datetime(2026, 12, 22, 10, 30, tzinfo=timezone.utc)
    assert (seen[0].get_account.broker_code, seen[0].get_account.client_code) == ("SB01", "C1001")


def test_ac18_order_placed_elsewhere_shows_updates_marked_outside_and_not_mixed_in():
    def respond(ws, frame):
        send(ws, frame.request_id, place_order=pb.PlaceOrderResponse())
        send(ws, "", execution_event=execution(pb.ORDER_STATUS_QUEUED, symbol="PPL", broker_order_id="APP1"))
        send(ws, frame.request_id, execution_event=execution(pb.ORDER_STATUS_FILLED, quantity_executed=50))

    def action(client):
        mine = [u.symbol for u in client.place_order("OGDC", "buy", 50, 100.0, "1234").updates()]
        return mine, next(client.outside_updates())

    (mine, outside), _ = run(respond, action)
    assert mine == ["OGDC"]
    assert (outside.symbol, outside.status, outside.broker_order_id, outside.outside) == ("PPL", "queued", "APP1", True)


def test_ac18_update_with_a_request_id_this_connection_never_sent_is_outside():
    # e.g. orders placed by an earlier connection before this one took over the key
    def respond(ws, frame):
        send(ws, "sent-by-another-connection", execution_event=execution(pb.ORDER_STATUS_FILLED, symbol="PPL"))
        send(ws, frame.request_id, get_account=pb.GetAccountResponse())

    def action(client):
        client.get_account()
        return next(client.outside_updates())

    outside, _ = run(respond, action)
    assert (outside.symbol, outside.status, outside.outside) == ("PPL", "filled", True)


def test_ac18_outside_updates_end_when_the_program_closes():
    handler = serving(lambda ws, frame: None)
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        client.close()
        assert list(client.outside_updates()) == []


@pytest.mark.parametrize("call", [
    lambda c: c.cancel_order(Listed(broker_order_id="B1"), "1234"),
    lambda c: c.list_orders(),
    lambda c: c.get_account(),
], ids=["cancel", "list", "account"])
def test_ac35_several_accounts_and_none_named_send_nothing(call):
    handler = serving(lambda ws, frame: None, accounts=[ACCOUNT, ACCOUNT_2])
    with fake_capri(handler) as url:
        client = stockintel.connect(LIVE_KEY, url=url, quiet=True)
        with pytest.raises(stockintel.ChooseAccount):
            call(client)
        client.close()
        handler.done.wait(5)
    assert handler.seen == []


def test_ac35_named_account_is_used_for_list_and_account():
    def respond(ws, frame):
        if frame.HasField("list_orders"):
            send(ws, frame.request_id, list_orders=pb.ListOrdersResponse())
        else:
            send(ws, frame.request_id, get_account=pb.GetAccountResponse())

    handler = serving(respond, accounts=[ACCOUNT, ACCOUNT_2])
    with fake_capri(handler) as url:
        client = stockintel.connect(LIVE_KEY, url=url, quiet=True, account="C2002")
        client.list_orders()
        assert client.get_account().last_updated is None
        client.close()
    assert [getattr(f, f.WhichOneof("command")).client_code for f in handler.seen] == ["C2002"] * 3
