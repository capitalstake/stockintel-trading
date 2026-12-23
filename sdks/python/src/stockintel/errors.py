"""Errors raised by the stockintel package, and the plain-words message for each refusal."""

from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from ._proto import capri_pb2 as pb

INVALID_CODE_MESSAGE = (
    "That code is wrong or has expired. If you've entered 5 wrong codes, "
    "wait 10 minutes, then try again."
)
CHECK_ORDERS = "Orders already placed are not cancelled; check them in StockIntel."
QUOTA_DAY = ZoneInfo("Asia/Karachi")  # the server's daily quotas turn over at midnight here


class StockIntelError(Exception):
    """Base class for every error this package raises."""


class ConnectTimeout(StockIntelError):
    """The Trading API did not answer in time."""


class CodeRequired(StockIntelError):
    """The key needs the emailed 5-digit code and no one is at the keyboard.

    Pass the code with ``err.client.submit_code("12345")``.
    """

    def __init__(self, message: str, client):
        super().__init__(message)
        self.client = client


class InvalidCode(StockIntelError):
    """The code was wrong or expired. The session is still waiting for a code."""


class ApiError(StockIntelError):
    """The Trading API refused a command."""

    def __init__(self, code: str, reason: str, message: str):
        super().__init__(message or reason or code)
        self.code = code
        self.reason = reason


class AccessDenied(ApiError):
    """The key may not be used: refused at connect, revoked, or the plan stopped. Don't retry."""


class LimitReached(ApiError):
    """A plan or rate limit was reached. retry_after: seconds to wait, or None when waiting won't help."""

    def __init__(self, code: str, reason: str, message: str, retry_after: float | None):
        super().__init__(code, reason, message)
        self.retry_after = retry_after


class OrderNotConfirmed(StockIntelError):
    """An order was sent but no definite answer came back. It may or may not have been placed."""


class ConnectionLost(StockIntelError):
    """The connection ended. The package never reconnects on its own. why: the cause in plain words."""

    def __init__(self, why: str):
        super().__init__(
            f"Connection lost: {why}. The package does not reconnect on its own. "
            "Check your orders in StockIntel before connecting again."
        )
        self.why = why


class ChooseAccount(StockIntelError):
    """The key has more than one active account and none was named with account=."""

    def __init__(self, accounts):
        lines = [f"  broker {a.broker_code}, client code {a.client_code}" for a in accounts]
        super().__init__(
            "This key has more than one active account. Name one with account=\"<client code>\":\n"
            + "\n".join(lines)
        )
        self.accounts = list(accounts)


# HTTP refusal of the WebSocket upgrade: 401 has a generic body, 403 names the verdict.
_HTTP = {
    "not_eligible": "This key can't trade: open a brokerage account through StockIntel first.",
    "invalid_plan": "This key can't trade: your Trading API plan is not active.",
    "ip_not_allowed": "This key can't be used from this computer: its IP address is not on the key's allowed list.",
}
KEY_REFUSED = "The key was refused: it is wrong, expired or revoked. Check your key in StockIntel."

_CLOSES = {
    4000: "the Trading API could not read a message from this program",
    4001: "the key was refused while the emailed code was being entered",
    4002: "this key connected from somewhere else",
    4004: "this program did not read updates fast enough",
    1011: "the server had an internal error",
}
_CLOSE_REASONS = {"PING_TIMEOUT": "the connection stopped responding", "GOING_AWAY": "the server is restarting"}

# Why a cancel was refused, by the server's reason or error code.
_NOT_CANCELLED = {
    "order_not_found": "no open order with that id was found: it may have already finished",
    "gtc_not_cancellable": "this good-till-cancelled order has already ended",
    "gtc_cancel_unavailable": (
        "this good-till-cancelled order is at the exchange and can't be cancelled right now. Try again later"
    ),
    "execution_error": "the broker refused the cancel",
    "INVALID_PIN": "the trading PIN is wrong",
    "PIN_NOT_SETUP": "no trading PIN is set. Set one in StockIntel first",
}

_REFUSED = {
    "insufficient_funds": "not enough funds",
    "market_closed": "the market is closed",
}


def refused_at_connect(status: int, body: bytes) -> StockIntelError:
    """The upgrade was refused. Never retried; each verdict is final."""
    if status == 401:
        return AccessDenied("HTTP_401", "unauthorized", KEY_REFUSED)
    reason = body.decode(errors="replace").strip()
    if status == 403 and reason in _HTTP:
        return AccessDenied("HTTP_403", reason, _HTTP[reason])
    if status >= 500:
        return StockIntelError(f"The Trading API is unavailable. Try again later. (HTTP {status})")
    return StockIntelError(f"The Trading API refused the connection (HTTP {status}).")


def connection_lost(close, closed_by_us: bool) -> ConnectionLost:
    """Why the socket ended, from the server's close frame (None when the network dropped)."""
    if closed_by_us:
        why = "this program closed the connection"
    elif close is None:
        why = "the network connection dropped"
    else:
        why = _CLOSE_REASONS.get(close.reason) or _CLOSES.get(close.code) or "the server closed the connection"
    return ConnectionLost(why)


def next_quota_day(now: datetime | None = None) -> datetime:
    """Midnight Pakistan time after now: when the daily order quotas turn over."""
    now = (now or datetime.now(QUOTA_DAY)).astimezone(QUOTA_DAY)
    return datetime.combine(now.date() + timedelta(days=1), datetime.min.time(), QUOTA_DAY)


def type_names(quotas) -> list[str]:
    names = [
        pb.OrderType.Name(t).removeprefix("ORDER_TYPE_").replace("_", " ").lower()
        for t in quotas.order_types
        if t in pb.OrderType.values()
    ]
    return names + (["GTC"] if quotas.good_till_cancelled else [])


def api_error(
    err: pb.Error, quotas=None, order_type: str = "", now: datetime | None = None, cancelling: bool = False
) -> ApiError:
    """The one map from a server Error to a plain-words error. cancelling: the Error answers a cancel."""
    code = pb.ErrorCode.Name(err.code).removeprefix("ERROR_CODE_") if err.code in pb.ErrorCode.values() else str(err.code)
    reason = err.reason
    wait = err.retry_info.retry_after_ms / 1000 if err.HasField("retry_info") else None

    def limited(message, retry_after=wait):
        return LimitReached(code, reason, message, retry_after)

    def n(field):
        value = getattr(quotas, field, 0) if quotas is not None else 0
        return "unlimited" if value == -1 else str(value)

    allowed = (", ".join(type_names(quotas)) or "none") if quotas is not None else "unknown"
    retry = f"Try again in {wait:g} seconds." if wait is not None else "Try again shortly."
    tomorrow = (
        f"The limit resets at midnight Pakistan time ({next_quota_day(now):%a %d %b %Y}), "
        "so orders can be placed again from the next trading day."
    )
    why = cancelling and (_NOT_CANCELLED.get(reason) or _NOT_CANCELLED.get(code))
    if why:
        return ApiError(code, reason, f"The order was not cancelled because {why}.")
    if code == "INVALID_PIN":
        return ApiError(code, reason, "Trading PIN is wrong. No order was placed.")
    if code == "PIN_NOT_SETUP":
        return ApiError(code, reason, "Set a trading PIN in StockIntel first. No order was placed.")
    if reason == "order_rate_exceeded":
        return limited(f"Order action limit reached: at most 5 order actions per second. {retry}")
    if reason == "api_rate_exceeded":
        return limited(f"Request limit reached: your plan allows {n('api_requests_per_minute')} requests per minute. {retry}")
    if reason == "daily_order_quota_exceeded":
        return limited(f"Daily order limit reached: your plan allows {n('orders_per_day')} orders a day. {tomorrow}")
    if reason == "daily_symbol_quota_exceeded":
        return limited(f"Daily limit of different stocks reached: your plan allows {n('distinct_symbols_per_day')} a day. {tomorrow}")
    if reason == "gtc_order_limit_reached":
        return limited(
            f"Limit of active good-till-cancelled orders reached ({n('gtc_active_orders')} per account). "
            "A place frees up when one of your good-till-cancelled orders ends.",
            retry_after=None,
        )
    if reason == "order_type_not_entitled":
        return ApiError(code, reason, f"Your plan doesn't include {order_type} orders. It allows: {allowed}.")
    if reason in ("time_in_force_not_entitled", "gtc_not_whitelisted"):
        who = "Your plan doesn't" if reason == "time_in_force_not_entitled" else "This account doesn't yet"
        return ApiError(code, reason, f"{who} include GTC (good-till-cancelled) orders. Allowed: {allowed}.")
    if reason == "invalid_token" or code == "UNAUTHENTICATED":
        return AccessDenied(code, reason, f"This key was revoked or has expired. No order was placed. {CHECK_ORDERS}")
    if reason in ("invalid_plan", "not_eligible"):
        return AccessDenied(code, reason, f"Your Trading API plan has stopped. No order was placed. {CHECK_ORDERS}")
    if reason in _REFUSED:
        return ApiError(code, reason, f"The order was refused: {_REFUSED[reason]}.")
    if code == "UPSTREAM_UNAVAILABLE":
        return ApiError(code, reason, "StockIntel's trading service is unavailable. Try again later.")
    return ApiError(code, reason, err.message or reason.replace("_", " ") or code)
