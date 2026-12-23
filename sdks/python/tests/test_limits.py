from datetime import datetime, timezone

import stockintel
from stockintel._proto import capri_pb2 as pb
from stockintel.errors import QUOTA_DAY, api_error, next_quota_day

from fake_capri import QUOTAS, SANDBOX_KEY, fake_capri, receive, send, welcome
from test_orders_place import ACK, answer_handler, error, place


def test_ac19_order_rate_limit_names_limit_and_when_to_retry():
    raised, _, seen = place(answer_handler(error(pb.ERROR_CODE_RATE_LIMITED, "order_rate_exceeded", 1200)))
    assert isinstance(raised, stockintel.LimitReached) and raised.retry_after == 1.2
    assert [f.WhichOneof("command") for f in seen] == ["place_order"]  # never waited out or resent
    assert str(raised) == "Order action limit reached: at most 5 order actions per second. Try again in 1.2 seconds."


def test_ac19_request_limit_names_plan_limit_and_when_to_retry():
    err = api_error(pb.Error(code=pb.ERROR_CODE_RATE_LIMITED, reason="api_rate_exceeded",
                             retry_info=pb.RetryInfo(retry_after_ms=30000)), QUOTAS)
    assert isinstance(err, stockintel.LimitReached) and err.retry_after == 30
    assert str(err) == "Request limit reached: your plan allows 60 requests per minute. Try again in 30 seconds."


def test_ac20_next_trading_day_is_midnight_karachi_on_a_fixed_clock():
    # 20:00 UTC is already 01:00 the next day in Karachi (UTC+5).
    assert next_quota_day(datetime(2026, 12, 21, 18, 59, tzinfo=timezone.utc)) == datetime(2026, 12, 22, tzinfo=QUOTA_DAY)
    assert next_quota_day(datetime(2026, 12, 21, 20, 0, tzinfo=timezone.utc)) == datetime(2026, 12, 23, tzinfo=QUOTA_DAY)


def test_ac20_daily_order_limit_says_orders_resume_next_trading_day():
    now = datetime(2026, 12, 21, 23, 30, tzinfo=QUOTA_DAY)
    err = api_error(pb.Error(code=pb.ERROR_CODE_QUOTA_EXCEEDED, reason="daily_order_quota_exceeded",
                             retry_info=pb.RetryInfo(retry_after_ms=1_800_000)), QUOTAS, now=now)
    assert isinstance(err, stockintel.LimitReached) and err.retry_after == 1800
    assert str(err) == (
        "Daily order limit reached: your plan allows 100 orders a day. The limit resets at midnight "
        "Pakistan time (Tue 22 Dec 2026), so orders can be placed again from the next trading day."
    )


def test_ac20_daily_symbol_limit_names_the_limit():
    err = api_error(pb.Error(code=pb.ERROR_CODE_QUOTA_EXCEEDED, reason="daily_symbol_quota_exceeded"), QUOTAS)
    assert str(err).startswith("Daily limit of different stocks reached: your plan allows unlimited a day.")
    assert "orders can be placed again from the next trading day" in str(err)


def test_ac20_every_later_order_that_day_is_refused_the_same_way():
    quota = pb.Error(code=pb.ERROR_CODE_QUOTA_EXCEEDED, reason="daily_order_quota_exceeded")

    def handler(ws):
        send(ws, welcome=welcome())
        for _ in range(2):
            send(ws, receive(ws).request_id, error=quota)

    messages = []
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        for symbol in ("OGDC", "PPL"):
            try:
                client.place_order(symbol, "buy", 10, 100.0, "1234")
            except stockintel.LimitReached as e:
                messages.append(str(e))
        client.close()
    assert len(messages) == 2 and messages[0] == messages[1]
    assert messages[0].startswith("Daily order limit reached")


def test_ac21_gtc_limit_says_a_place_frees_up_with_no_retry_time():
    handler = answer_handler(error(pb.ERROR_CODE_QUOTA_EXCEEDED, "gtc_order_limit_reached"))
    raised, _, seen = place(handler, gtc=True)
    assert seen[0].place_order.time_in_force == pb.TIME_IN_FORCE_GTC
    assert isinstance(raised, stockintel.LimitReached) and raised.retry_after is None
    assert str(raised) == (
        "Limit of active good-till-cancelled orders reached (10 per account). "
        "A place frees up when one of your good-till-cancelled orders ends."
    )


def test_ac21_gtc_limit_after_ack_ends_the_order_with_the_same_message():
    handler = answer_handler(ACK, error(pb.ERROR_CODE_QUOTA_EXCEEDED, "gtc_order_limit_reached"))
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        updates = list(client.place_order("OGDC", "buy", 10, 100.0, "1234", gtc=True).updates())
        client.close()
    assert updates[-1].status == "rejected"
    assert updates[-1].message.startswith("Limit of active good-till-cancelled orders reached")


def test_ac22_order_type_not_in_plan_names_type_and_lists_allowed_types():
    handler = answer_handler(error(pb.ERROR_CODE_PERMISSION_DENIED, "order_type_not_entitled"))
    raised, _, _ = place(handler, type="stop loss")
    assert str(raised) == "Your plan doesn't include stop loss orders. It allows: market, limit, GTC."


def test_ac22_gtc_not_in_plan_lists_allowed_types():
    no_gtc = pb.Quotas(order_types=[pb.ORDER_TYPE_LIMIT])
    err = api_error(pb.Error(code=pb.ERROR_CODE_PERMISSION_DENIED, reason="time_in_force_not_entitled"), no_gtc)
    assert str(err) == "Your plan doesn't include GTC (good-till-cancelled) orders. Allowed: limit."
