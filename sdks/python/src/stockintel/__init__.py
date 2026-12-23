"""Python package for the StockIntel Trading API."""

from .client import Client, connect
from .errors import (
    AccessDenied, ApiError, ChooseAccount, CodeRequired, ConnectionLost, ConnectTimeout,
    InvalidCode, LimitReached, OrderNotConfirmed, StockIntelError,
)
from .orders import AccountFigures, Order, OrderInfo, Position, Update

__version__ = "0.1.0rc1"
__all__ = [
    "connect", "Client", "Order", "Update", "OrderInfo", "AccountFigures", "Position",
    "StockIntelError", "ConnectTimeout", "CodeRequired", "InvalidCode", "ApiError",
    "AccessDenied", "LimitReached", "OrderNotConfirmed", "ConnectionLost", "ChooseAccount",
]
