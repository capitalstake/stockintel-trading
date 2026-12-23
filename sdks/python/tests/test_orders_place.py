import threading

import stockintel
from stockintel._proto import capri_pb2 as pb

from fake_capri import SANDBOX_KEY, drain, fake_capri, receive, send, welcome


def execution(status, executed, remaining):
    return pb.ExecutionEvent(execution=pb.OrderExecution(
        broker_code="SB01", client_code="C1001", symbol="OGDC", market=pb.MARKET_REG,
        status=status, quantity=1000, quantity_executed=executed, quantity_remaining=remaining))


def order_handler(events_before_ack, events_after_ack, seen):
    def handler(ws):
        send(ws, welcome=welcome())
        frame = receive(ws)
        seen.append(frame)
        rid = frame.request_id
        for event in events_before_ack:
            send(ws, rid, execution_event=event)
        send(ws, rid, place_order=pb.PlaceOrderResponse())
        for event in events_after_ack:
            send(ws, rid, execution_event=event)
    return handler


def test_ac09_sandbox_order_shows_each_update_in_arrival_order_ending_filled():
    seen = []
    handler = order_handler(
        [execution(pb.ORDER_STATUS_RECEIVED, 0, 0)],  # before the ack; remaining 0 on purpose
        [execution(pb.ORDER_STATUS_QUEUED, 0, 1000),
         execution(pb.ORDER_STATUS_PARTIAL, 400, 600),
         execution(pb.ORDER_STATUS_FILLED, 1000, 0)],
        seen,
    )
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        order = client.place_order("OGDC", "buy", 1000, 100.0, "1234")
        updates = [(u.status, u.filled) for u in order.updates()]
        client.close()

    assert updates == [("submitted", 0), ("queued", 0), ("partially filled", 400), ("filled", 1000)]
    assert order.status == "filled" and order.filled == 1000
    sent = seen[0].place_order
    assert (sent.broker_code, sent.client_code, sent.symbol, sent.quantity, sent.pin) == ("SB01", "C1001", "OGDC", 1000, "1234")
    assert (sent.side, sent.type, sent.market) == (pb.ORDER_SIDE_BUY, pb.ORDER_TYPE_LIMIT, pb.MARKET_REG)


def test_ac11_received_with_no_fill_shows_submitted_never_filled():
    handler = order_handler([], [execution(pb.ORDER_STATUS_RECEIVED, 0, 0)], [])
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        order = client.place_order("OGDC", "buy", 1000, 100.0, "1234")
        assert order.status == "submitted"  # before any update arrives
        first = next(order.updates())
        client.close()
    assert first.status == "submitted" and first.filled == 0
    assert order.status == "submitted"


def test_status_names_for_other_and_unknown_values():
    from stockintel.orders import status_name
    assert status_name(pb.ORDER_STATUS_CANCELLED) == "cancelled"
    assert status_name(pb.ORDER_STATUS_REJECTED) == "rejected"
    assert status_name(pb.ORDER_STATUS_ERROR) == "error"
    assert status_name(pb.ORDER_STATUS_SCHEDULED) == "scheduled"
    assert status_name(99) == "unknown"


def answer_handler(*answers, after=None):
    """Receive one PlaceOrder, send each answer as (payload name, value), then call after(ws).

    Every client frame is kept in handler.seen; handler.done is set once the client closes."""
    def handler(ws):
        send(ws, welcome=welcome())
        frame = receive(ws)
        handler.seen.append(frame)
        for name, value in answers:
            send(ws, frame.request_id, **{name: value})
        if after:
            after(ws)
        drain(ws, handler.seen, handler.done)
    handler.seen, handler.done = [], threading.Event()
    return handler


ACK = ("place_order", pb.PlaceOrderResponse())


def error(code, reason="", ms=None):
    retry = pb.RetryInfo(retry_after_ms=ms) if ms is not None else None
    return ("error", pb.Error(code=code, reason=reason, retry_info=retry))


def place(handler, **kwargs):
    """Connect, place one order with the given handler, and return (raised error, order, client frames)."""
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        try:
            return None, client.place_order("OGDC", "buy", kwargs.pop("quantity", 1000), 100.0, "1234", **kwargs), handler.seen
        except stockintel.StockIntelError as e:
            return e, None, handler.seen
        finally:
            client.close()
            handler.done.wait(5)


def test_ac10_wrong_pin_says_trading_pin_is_wrong_and_places_nothing():
    raised, order, seen = place(answer_handler(error(pb.ERROR_CODE_INVALID_PIN)))
    assert str(raised) == "Trading PIN is wrong. No order was placed."
    assert order is None and len(seen) == 1


def test_ac10_no_pin_set_says_set_a_trading_pin_first():
    raised, _, _ = place(answer_handler(error(pb.ERROR_CODE_PIN_NOT_SETUP)))
    assert str(raised) == "Set a trading PIN in StockIntel first. No order was placed."


def test_ac12_error_after_ack_shows_order_refused_with_reason():
    handler = answer_handler(ACK, error(pb.ERROR_CODE_INVALID_REQUEST, "insufficient_funds"))
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        order = client.place_order("OGDC", "buy", 1000, 100.0, "1234")
        updates = list(order.updates())
        client.close()
    assert [(u.status, u.message) for u in updates] == [("rejected", "The order was refused: not enough funds.")]
    assert order.status == "rejected"


def test_ac12_sandbox_one_share_rejected_shows_reason():
    rejected = pb.ExecutionEvent(execution=pb.OrderExecution(
        symbol="OGDC", status=pb.ORDER_STATUS_REJECTED, quantity=1, message="PARTICIPANT_BUSINESS_FORBIDDEN"))
    handler = answer_handler(ACK, ("execution_event", rejected))
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        updates = list(client.place_order("OGDC", "buy", 1, 100.0, "1234").updates())
        client.close()
    assert [(u.status, u.message) for u in updates] == [("rejected", "The order was refused by the broker: participant business forbidden.")]


def test_ac13_upstream_unavailable_after_send_never_resends():
    raised, _, seen = place(answer_handler(error(pb.ERROR_CODE_UPSTREAM_UNAVAILABLE, "no_connectivity")))
    assert isinstance(raised, stockintel.OrderNotConfirmed)
    assert str(raised).startswith("Couldn't confirm the order")
    assert "Check your orders in StockIntel before trying again." in str(raised)
    assert [f.WhichOneof("command") for f in seen] == ["place_order"]


def test_ac13_socket_closed_after_send_never_resends():
    raised, _, seen = place(answer_handler(after=lambda ws: ws.close(1011, "INTERNAL")))
    assert isinstance(raised, stockintel.OrderNotConfirmed)
    assert "the server had an internal error" in str(raised)
    assert [f.WhichOneof("command") for f in seen] == ["place_order"]


def test_ac32_unknown_status_mid_stream_shows_unknown_and_keeps_running():
    handler = order_handler([], [execution(99, 0, 1000), execution(pb.ORDER_STATUS_FILLED, 1000, 0)], [])
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        updates = [u.status for u in client.place_order("OGDC", "buy", 1000, 100.0, "1234").updates()]
        client.close()
    assert updates == ["unknown", "filled"]
