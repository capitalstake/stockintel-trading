# StockIntel Trading API

The StockIntel Trading API lets programmatic clients place and cancel orders (including good-till-cancelled orders), query accounts, receive execution updates, subscribe to quotes and order books, and request historical candles.

| Item | Contract |
|---|---|
| Endpoint | `wss://trading.stockintel.com/ws/v1` |
| Transport | Binary WebSocket messages containing Protocol Buffers |
| Authentication | Bearer token in the upgrade request; OTP when required |
| Environments | Sandbox and live, using separate tokens |

## Documentation

- [Getting started](getting-started.md): obtain a token and establish a session.
- [Python quickstart](quickstart-python.md): place a sandbox order with the `stockintel` package.
- [API reference](api-reference.md): commands, delivery behavior, quotas, and errors.
- [Protobuf guide](protobuf.md): compile the downloadable [schema](capri.proto).
- [Reference client](https://github.com/capitalstake/stockintel-trading-client): executable Python terminal client for exploring the API.

Start in sandbox. Read account identifiers and entitlements from the authenticated session, and reconcile orders after reconnecting. A command acknowledgement is not a trade execution result.
