# API Reference

Reference for the StockIntel Trading API WebSocket protocol. Message fields and enum values are defined in [capri.proto](capri.proto); this page explains command usage and observable behavior.

---

## Connection

```
wss://trading.stockintel.com/ws/v1
```

- **TLS required** — plaintext connections are refused.
- **Subprotocol** — send `Sec-WebSocket-Protocol: capri.v1`. The server echoes it on success.
- **All frames are binary** (opcode 0x2). Text frames are rejected with close code `4000`.
- **One frame = one message** — each binary frame is exactly one serialized `ClientFrame` (client→server) or `ServerFrame` (server→client).
- **Compression** — `permessage-deflate` is disabled. Protobuf frames are already compact.

---

## Authentication

Authenticate at the WebSocket upgrade by including your API token in the `Authorization` header:

```
GET /ws/v1 HTTP/1.1
Host: trading.stockintel.com
Upgrade: websocket
Connection: Upgrade
Authorization: Bearer si_lv_YourLiveTokenHere...
Sec-WebSocket-Protocol: capri.v1
```

| Scenario | HTTP Response |
|---|---|
| Valid token, token service reachable | `101 Switching Protocols` |
| Missing, malformed, unknown, or expired token | `401 Unauthorized` (generic; socket never opens) |
| Not entitled to the API | `403 Forbidden`, body is the reason: `not_eligible`, `invalid_plan`, or `ip_not_allowed` |
| Token service unreachable | `503 Service Unavailable` |

A `403` will not clear by retrying:

| Body | Meaning | What to do |
|---|---|---|
| `not_eligible` | No brokerage account opened through StockIntel | Open one, then reconnect |
| `invalid_plan` | Your subscription is not active | Renew it, then reconnect |
| `ip_not_allowed` | Your IP is outside the token's allow-list | Connect from an allowed address, or change the token's restrictions |

- The token prefix determines the environment: `si_sb_` → sandbox, `si_lv_` → live.
- The token is verified on every connect, so a revoked token is refused at the upgrade. While the connection is open it is re-checked at least every 30 seconds — see [Limits that change while connected](#limits-that-change-while-connected).
- The server may require a one-time code before trading — in **both** environments. See the [OTP Gate](#otp-gate) below.
- Your plan's limits arrive in the unlocked `Welcome.quotas` or `SubmitOtpResponse.quotas`. See [Plan Quotas](#plan-quotas).
- The token is **not** re-sent on individual frames.
- Tokens are only issued to users who have opened a brokerage account with one of the available brokers through StockIntel. See [Getting Started](./getting-started.md#obtain-a-token) for how to obtain one.

---

## Envelope Protocol

Every frame is one of two top-level envelopes defined in [`capri.proto`](./capri.proto):

- **`ClientFrame`** — sent by you. Contains a `request_id` and exactly one `command` (via `oneof`).
- **`ServerFrame`** — sent by the server. Contains a `request_id` (mirrors the command's, or empty for pushes) and exactly one `payload` (via `oneof`).

### `request_id` Rules

- Every command must carry a non-empty `request_id` — a **UUID string** (UUIDv4 recommended).
- The server echoes `request_id` on the matching result or error.
- For `PlaceOrder`, the `request_id` becomes the order's lifecycle handle — it is echoed on **every** `ExecutionEvent` for that order.
- `request_id` must **never be reused** on a connection. Reuse closes the socket with `4000` (`PROTOCOL_ERROR`).
- Server pushes (`Welcome`, `ExecutionEvent` for external orders, `TradingSessionStatus`) carry an empty `request_id` (`""`).

---

## Operations

### Command/Response Operations

These follow a strict request→single-response pattern. You send a `ClientFrame`, the server replies with one `ServerFrame` carrying the same `request_id`.

### Server Push Operations

These are unsolicited server→client frames. `Welcome` arrives on connect; execution and session-status updates arrive automatically for entitled accounts after any required OTP — no subscribe step.

`QuoteUpdate` and `OrderBookUpdate` are the exception: they are per-symbol and high-volume, so you name the symbols you want first. See [Market Data](#market-data).

---

## OTP Gate

The server requires a one-time verification code before trading commands are allowed, whenever your token has not been OTP-verified within the past 7 days. **Both environments are gated the same way**, so a client drives one flow for sandbox and live alike.

**When OTP is required**, the `Welcome` frame carries:

| Field | Value |
|---|---|
| `otp_required` | `true` |
| `has_email` | `true` if a code was emailed; `false` if no email is on file and no code can be delivered |
| `otp_message` | Human-readable instruction to display to the user |
| `quotas` | Absent — your entitlements are published with your accounts |

- The 5-digit code is **emailed to the token owner in both environments**, and the email names the environment. A sandbox code never unlocks a live token.
- If `has_email` is `false`, add an email address in your **StockIntel settings** and reconnect.
- The fixed sandbox code `54321` from earlier versions of this API is **no longer accepted**; it is refused with `ERROR_CODE_INVALID_OTP`.

Until OTP succeeds, **all trading and account commands return `ERROR_CODE_OTP_REQUIRED`**.

### `SubmitOtp`

Submit the 5-digit code for a session whose `Welcome` carried `otp_required: true`.

**Request: `SubmitOtpRequest`**

| Field | Type | Required | Notes |
|---|---|---|---|
| `code` | string | Yes | 5-digit code from your email |

**Response: `SubmitOtpResponse`**

| Field | Type | Notes |
|---|---|---|
| `environment` | string | `"sandbox"` or `"live"` |
| `accounts` | repeated `AccountMeta` | Your now-unlocked trading accounts |
| `quotas` | `Quotas` | The limits now in force — see [Plan Quotas](#plan-quotas) |

After a successful `SubmitOtp`, trading and account commands are allowed, and the token needs no code on reconnects within the 7-day window. Creating a new token starts without that verification.

**Error cases:**

| Error | Meaning |
|---|---|
| `ERROR_CODE_INVALID_OTP` | Wrong, expired, or rate-limited code (5 attempts per 10 min). Session stays gated. |
| `ERROR_CODE_INVALID_REQUEST` (`reason: "otp_not_required"`) | Sent `SubmitOtp` when no OTP was required. |

---

## Plan Quotas

Your StockIntel plan sets what the API lets you do. The limits arrive with your session in `Welcome.quotas` (or in `SubmitOtpResponse.quotas` if your session was OTP-gated), so you can read them at connect rather than discover them by being refused.

**`-1` means unlimited** on every numeric field and **`0` means none**. The cooling periods are the exception: there, `0` means no cooling period.

| Field | Type | Meaning |
|---|---|---|
| `orders_per_day` | int32 | Orders you may place per trading day |
| `distinct_symbols_per_day` | int32 | Different symbols you may place orders in per trading day, counted by market and symbol |
| `api_requests_per_minute` | int32 | Commands per minute. **`PlaceOrder`, `CancelOrder` and `SubmitOtp` do not count** against it |
| `order_types` | repeated `OrderType` | The order types you may place |
| `good_till_cancelled` | bool | Whether you may set `time_in_force = TIME_IN_FORCE_GTC` — see [GTC orders](#gtc-orders) |
| `gtc_active_orders` | int32 | Most GTC orders one trading account may hold active at once. The same for every account, not set by your plan |
| `quote_subscriptions` | int32 | Quote subscriptions held at once on a connection — see [Market Data](#market-data) |
| `orderbook_subscriptions` | int32 | Order-book subscriptions held at once on a connection |
| `quote_symbols_30d` | int32 | Different symbols you may subscribe quotes for over a rolling 30 days |
| `orderbook_symbols_30d` | int32 | As `quote_symbols_30d`, for order books |
| `quote_cooling_period_minutes` | int32 | Minutes a quote subscription must stay subscribed before you can unsubscribe it — see [Cooling period](#cooling-period) |
| `orderbook_cooling_period_minutes` | int32 | As `quote_cooling_period_minutes`, for order books |
| `historical_data` | repeated `HistoricalDataLimit` | One row `{interval, days}` per candle interval you may request from [`GetHistorical`](#gethistorical). `days` is how far back that interval reaches, in **trading days**. An interval with no row is not granted |
| `historical_data_days` | int32 | Derived from `historical_data`: the `1d` row's `days`. Read `historical_data` instead |
| `historical_data_intervals` | repeated string | Derived from `historical_data`: the intervals it grants. Read `historical_data` instead |

### What happens when you hit one

| Quota | Error |
|---|---|
| `orders_per_day` | `ERROR_CODE_QUOTA_EXCEEDED`, `reason: "daily_order_quota_exceeded"`, with `retry_after_ms` counting down to the next trading day |
| `distinct_symbols_per_day` | An order in a symbol you have not ordered today, once the cap is spent: `ERROR_CODE_QUOTA_EXCEEDED`, `reason: "daily_symbol_quota_exceeded"`, with `retry_after_ms` to the next trading day. Symbols you already ordered today stay open |
| `api_requests_per_minute` | `ERROR_CODE_RATE_LIMITED`, `reason: "api_rate_exceeded"`, with `retry_after_ms`. At `0`, every counted command is refused with `ERROR_CODE_PERMISSION_DENIED`, `reason: "api_requests_not_entitled"` |
| `order_types` | `ERROR_CODE_PERMISSION_DENIED`, `reason: "order_type_not_entitled"` |
| `good_till_cancelled` | `ERROR_CODE_PERMISSION_DENIED`, `reason: "time_in_force_not_entitled"` |
| `gtc_active_orders` | `ERROR_CODE_QUOTA_EXCEEDED`, `reason: "gtc_order_limit_reached"`, **without** `retry_after_ms`. Not time-based: a place frees only when one of the account's GTC orders ends (filled, cancelled, terminated or expired) |
| `quote_subscriptions` / `orderbook_subscriptions` | Not an error. The symbols past the cap come back in `SubscriptionResponse.rejected` with `SUBSCRIPTION_REJECT_REASON_QUOTA_EXCEEDED` while the rest take effect |
| `quote_symbols_30d` / `orderbook_symbols_30d` | Not an error. A symbol not already in your 30-day window, once the cap is spent, comes back in `SubscriptionResponse.rejected` with `SUBSCRIPTION_REJECT_REASON_QUOTA_EXCEEDED` |
| `quote_cooling_period_minutes` / `orderbook_cooling_period_minutes` | Not an error. A symbol still cooling comes back from an unsubscribe in `SubscriptionResponse.rejected` with `SUBSCRIPTION_REJECT_REASON_COOLING_PERIOD` and keeps streaming |
| `historical_data`: no row for the interval | `ERROR_CODE_PERMISSION_DENIED`, `reason: "historical_interval_not_entitled"` |
| `historical_data`: the interval's `days` is `0` | `ERROR_CODE_PERMISSION_DENIED`, `reason: "historical_data_not_entitled"` |
| `historical_data`: the interval's `days` exceeded | Not an error. The range is **trimmed** to what the plan covers and served — see [`GetHistorical`](#gethistorical) |

### Rules worth knowing

- **A day is a trading day in market time (`Asia/Karachi`)**, not a UTC day — your allowance turns over between sessions, not mid-session.
- **Only accepted orders count.** An order rejected by validation or by a limit costs nothing. An order the broker later rejects is *not* refunded — the cap is on order flow you push at the market. The same applies to `distinct_symbols_per_day`.
- **GTC releases are free.** Only the original `PlaceOrder` of a GTC order counts toward `orders_per_day`; its daily release to the exchange does not. A GTC order refused for the active-order cap or because the account is not enabled for GTC is not charged.
- **Reconnecting does not reset anything.** Counters and 30-day windows follow your user and environment, not your connection or your token, so a fresh socket or a new token starts where the old one left off. Sandbox and live count separately. Counters also survive server restarts.
- **Sandbox runs on the sandbox plan**, the same for every user, whatever your live plan grants.
- **At-once subscription caps are concurrency, not consumption.** They limit how many symbols you may hold at once, and free up when you unsubscribe or the connection ends — apart from symbols still in their [cooling period](#cooling-period).
- **The 30-day symbol windows are consumption.** Unsubscribing does not free a place; a symbol leaves the window 30 days after you last subscribed to it or last held it on an open connection.
- **Market data is entitled by plan alone.** Any symbol the exchange publishes is readable by any entitled session — unlike trading, which is scoped to the accounts on your token.
- The `5 orders/sec` burst limit applies on top of these quotas, and is not part of your plan.

### Limits that change while connected

The server re-checks every open connection's token at least every 30 seconds, so a change to your plan or token reaches a connection already open within 60 seconds, without the connection being closed.

- **Plan limits changed:** the new limits apply from your next command. `Welcome.quotas` is not re-sent; `SubscriptionResponse.limit` and quota errors report the limit in force.
- **A cap lowered below what you hold:** nothing already subscribed is dropped. New subscriptions on that stream are refused until you are back under the cap.
- **Token revoked** (deleted, expired, or the user disabled): every command, including `SubmitOtp`, is refused with `ERROR_CODE_UNAUTHENTICATED`, `reason: "invalid_token"`. Market-data subscriptions are dropped and no further pushes are sent. The server does not close the connection itself; close it and stop using the token. A connection still waiting for OTP is the exception: its `SubmitOtp` is refused with `ERROR_CODE_UNAUTHENTICATED` and the socket is closed with `4001`.
- **Trading no longer allowed** (subscription lapsed or brokerage account no longer eligible): the same, with `ERROR_CODE_PERMISSION_DENIED`, `reason: "invalid_plan"` or `"not_eligible"`. If the user becomes eligible again, the connection recovers within 60 seconds; subscribe again, since dropped subscriptions are not restored.

### Cooling period

Each market-data stream has its own cooling period: `quote_cooling_period_minutes` for quotes and `orderbook_cooling_period_minutes` for order books. When a stream's period is above `0`, a symbol subscribed on that stream must stay subscribed for that many minutes before it can be unsubscribed. A symbol subscribed on both streams cools on each separately.

- Unsubscribing a symbol that is still cooling leaves it subscribed and streaming; it comes back in `SubscriptionResponse.rejected` with `SUBSCRIPTION_REJECT_REASON_COOLING_PERIOD`. The rest of the request still applies. An empty `symbols` list unsubscribes every symbol past its cooling period and reports the rest the same way.
- Re-subscribing a symbol you already hold does not restart its cooling period.
- A symbol whose connection ends while it is still cooling keeps counting against the at-once cap (`quote_subscriptions` or `orderbook_subscriptions`) until its cooling period ends — on any connection of the same user and environment, including one made with a new token.

---

## Commands

### `PlaceOrder`

Place a new order. Returns an **immediate empty acknowledgement** — the order's lifecycle (submitted → queued → partial → filled → cancelled) arrives on the automatic `ExecutionEvent` stream, correlated by the same `request_id`.

**Request: `PlaceOrderRequest`**

| Field | Type | Required | Notes |
|---|---|---|---|
| `broker_code` | string | Yes | Broker identifier (from Welcome.accounts) |
| `client_code` | string | Yes | Account client code (from Welcome.accounts) |
| `market` | `Market` enum | Yes | Trading markets depend on deployment; `MARKET_REG` is enabled by default |
| `symbol` | string | Yes | Trading symbol, e.g. `"AAPL"` |
| `type` | `OrderType` enum | Yes | `MARKET`, `LIMIT`, `MARKET_TO_LIMIT`, `STOP_LOSS` |
| `side` | `OrderSide` enum | Yes | `BUY`, `SELL`, `BORROW`, `SHORT_SELL` |
| `quantity` | double | Yes | Must be > 0 |
| `price` | double | Yes | Positive for every type, including `MARKET` |
| `stop_price` | double | STOP_LOSS only | Stop trigger price |
| `time_in_force` | `TimeInForce` enum | No | Defaults to `DAY`. `GTC` is allowed only on `LIMIT` and `STOP_LOSS` — see [GTC orders](#gtc-orders) |
| `pin` | string | Yes | Account PIN (set in StockIntel Settings); verified server-side, never forwarded to broker |

**Response: `PlaceOrderResponse`** — empty message (acknowledgement only).

**Key behavior:**
- The response is an **acceptance ack** — not an execution result.
- Order progress (fills, broker rejections, cancellations) arrives on the `ExecutionEvent` stream.
- If the trading system refuses the order after the ack — for example `insufficient_funds`, `market_closed` or `invalid_data` — an `Error` follows on the **same `request_id`**, with the refusal as `reason`. A `request_id` can therefore receive the ack and then an `Error`.
- An `ExecutionEvent` for the order **may arrive before** the `PlaceOrderResponse` ack. Always correlate by `request_id`.
- Track the order's lifecycle on the stream; once `broker_order_id` / `exchange_order_id` are assigned, they become the durable handles.
- The client-supplied `pin` is verified against the account's reference PIN. If the account has no PIN configured → `PIN_NOT_SETUP`. If missing or mismatched → `INVALID_PIN`.

---

### `CancelOrder`

Cancel an open order. Returns an **immediate empty acknowledgement** — the definitive outcome (cancelled or rejection) arrives on the `ExecutionEvent` stream.

**Request: `CancelOrderRequest`**

| Field | Type | Required | Notes |
|---|---|---|---|
| `broker_code` | string | Yes | Account broker |
| `client_code` | string | Yes | Account client code |
| `broker_order_id` | string | At least one | Broker-assigned order ID (FIX tag 11) |
| `exchange_order_id` | string | At least one | Exchange-assigned order ID (FIX tag 37) |
| `gtc_order_id` | string | At least one | GTC order ID. Required to cancel a GTC order that is not at the exchange today (`SCHEDULED` or `SKIPPED`) — see [GTC orders](#gtc-orders) |
| `pin` | string | Yes | Account PIN |

**Response: `CancelOrderResponse`** — empty message (acknowledgement only).

**Key behavior:**
- At least one of `broker_order_id`, `exchange_order_id` or `gtc_order_id` is required.
- If the trading system refuses the cancel after the ack — for example `order_not_found` — an `Error` follows on the cancel's `request_id`, with the refusal as `reason`.
- Like `PlaceOrder`, the response is an ack only. The definitive outcome arrives as an `ExecutionEvent` on the stream.
- A successful cancel produces `ORDER_STATUS_CANCELLED` with `broker_orig_order_id` referencing the original order.
- A broker rejection of the cancel surfaces as an `ExecutionEvent` (e.g., `ORDER_STATUS_REJECTED`).

---

### `ListOrders`

Retrieve paginated order history and status.

**Request: `ListOrdersRequest`**

| Field | Type | Required | Notes |
|---|---|---|---|
| `broker_code` | string | Yes | |
| `client_code` | string | Yes | |
| `status` | `OrderStatus` enum | No | Filter by status; `UNSPECIFIED` = all |
| `symbol` | string | No | Filter by symbol |
| `market` | `Market` enum | No | Filter by market |
| `side` | `OrderSide` enum | No | Filter by side |
| `type` | `OrderType` enum | No | Filter by type |
| `date_from` | string | No | `YYYY-MM-DD` |
| `date_to` | string | No | `YYYY-MM-DD` |
| `offset` | int32 | No | Pagination offset; negative values become `0` |
| `count` | int32 | No | Page size. `0` or negative means 25; values above 25 are capped |
| `gtc` | bool | No | `true` lists GTC orders, one row per GTC order with its GTC status, instead of orders sent to the exchange |

**Response: `ListOrdersResponse`**

| Field | Type | Notes |
|---|---|---|
| `offset` | int32 | Current offset |
| `count` | int32 | Number of orders in this page |
| `total` | int32 | Total matching orders |
| `orders` | repeated `Order` | Order list |

**`Order`**

| Field | Type | Notes |
|---|---|---|
| `id` | string | Order record ID (assigned once persisted) |
| `broker_code` | string | |
| `client_code` | string | |
| `market` | `Market` enum | |
| `symbol` | string | |
| `type` | `OrderType` enum | |
| `side` | `OrderSide` enum | |
| `status` | `OrderStatus` enum | Current status |
| `price` | double | |
| `stop_price` | double | |
| `quantity` | double | Original order quantity |
| `time_in_force` | `TimeInForce` enum | |
| `broker_order_id` | string | Broker order ID (FIX tag 11) |
| `exchange_order_id` | string | Exchange order ID (FIX tag 37) |
| `fills` | repeated `OrderFill` | Individual fills |
| `created_at` | `google.protobuf.Timestamp` | |
| `updated_at` | `google.protobuf.Timestamp` | |
| `gtc_order_id` | string | Set on every order that belongs to a GTC order, including its daily releases to the exchange |

**`OrderFill`**

| Field | Type | Notes |
|---|---|---|
| `price` | double | Fill price |
| `quantity` | double | Fill quantity |

---

### GTC orders

A Good Till Cancelled order (`time_in_force = TIME_IN_FORCE_GTC`) stays active across trading sessions until it fills, is cancelled, or expires. Before each session opens it is checked again and, if every check passes, released to the exchange as a day order. Editing a GTC order is not available on the API.

**Placing a GTC order**

- Allowed only on `LIMIT` and `STOP_LOSS` orders. Any other type is refused with `ERROR_CODE_INVALID_REQUEST`, `reason: "gtc_invalid_order_type"`.
- Your plan must grant it (`Quotas.good_till_cancelled`), or the order is refused with `ERROR_CODE_PERMISSION_DENIED`, `reason: "time_in_force_not_entitled"`.
- The trading account must be enabled for GTC, or the order is refused with `ERROR_CODE_PERMISSION_DENIED`, `reason: "gtc_not_whitelisted"`.
- The account must hold fewer than `Quotas.gtc_active_orders` active GTC orders, or the order is refused with `ERROR_CODE_QUOTA_EXCEEDED`, `reason: "gtc_order_limit_reached"`. `0` allows no GTC orders.
- Some checks run after the `PlaceOrderResponse` ack. A refusal then arrives as an `Error` on the same `request_id`: `gtc_not_whitelisted` (`PERMISSION_DENIED`), `gtc_order_limit_reached` (`QUOTA_EXCEEDED`), or `INVALID_REQUEST` with `gtc_wash_trade`, `gtc_invalid_order_type`, `invalid_price`, `invalid_stop_price` or `invalid_quantity`.
- The first `ExecutionEvent` for the order, on the same `request_id`, carries its new `gtc_order_id` and its GTC status: `SCHEDULED` (waiting for the next session), `RECEIVED` (sent to the exchange), or `SKIPPED` / `TERMINATED` (failed a check, not sent).
- Only the original `PlaceOrder` counts toward `orders_per_day`; the daily releases do not.

**Cancelling a GTC order**

- Send `CancelOrder` with `gtc_order_id`. It is required when the order is not at the exchange today (`SCHEDULED` or `SKIPPED`), since there is no broker or exchange order ID yet.
- Cancelling a GTC order's live exchange order by `broker_order_id` / `exchange_order_id` cancels the GTC order too.
- A refusal arrives after the ack as an `Error` on the cancel's `request_id`: `ERROR_CODE_INVALID_REQUEST` with `order_not_found`, `gtc_not_cancellable` (the GTC order has ended) or `gtc_cancel_unavailable` (it is live at the exchange but cannot be cancelled right now).

**Listing GTC orders**

`ListOrders` with `gtc: true` returns one row per GTC order, with its GTC status. Without it you get the orders sent to the exchange, as before. Every `Order` and `OrderExecution` that belongs to a GTC order carries `gtc_order_id`.

**GTC statuses**

| Status | Meaning |
|---|---|
| `ORDER_STATUS_SCHEDULED` | Waiting for the next session's pre-open check |
| `ORDER_STATUS_SKIPPED` | Failed a check for today's session and was not sent to the exchange; the GTC order stays active |
| `ORDER_STATUS_TERMINATED` | Failed a check that ends it — terminal |
| `ORDER_STATUS_EXPIRED` | Reached the end of its life without filling — terminal |

These values appear only on GTC orders. A GTC order sent to the exchange for the day also moves through the usual statuses (`RECEIVED`, `QUEUED`, `PARTIAL`, `FILLED`, ...).

---

### `ListAccounts`

Returns trading accounts linked to your token — directly from the verified session, no upstream round-trip. (The same data is delivered unsolicited in the `Welcome` frame at connect time.)

**Request: `ListAccountsRequest`** — empty.

**Response: `ListAccountsResponse`**

| Field | Type | Notes |
|---|---|---|
| `environment` | string | `"sandbox"` or `"live"` |
| `accounts` | repeated `AccountMeta` | |

**`AccountMeta`**

| Field | Type | Notes |
|---|---|---|
| `broker_code` | string | Broker identifier |
| `client_code` | string | Account client code |
| `status` | `AccountStatus` enum | `ACTIVE` (1) or `INACTIVE` (0) |

---

### `GetAccount`

Fetch the account snapshot: value, balance, buying power, and positions. Served from a cache that refreshes automatically in the background when data is older than 5 minutes. Use `created_at` and `last_updated` to determine data age.

**Request: `GetAccountRequest`**

| Field | Type | Required |
|---|---|---|
| `broker_code` | string | Yes |
| `client_code` | string | Yes |

**Response: `GetAccountResponse`**

| Field | Type | Notes |
|---|---|---|
| `broker_code` | string | |
| `client_code` | string | |
| `value` | double | Total account value |
| `market_value` | double | Market value of holdings |
| `balance` | double | Cash balance |
| `buying_power` | double | Available buying power |
| `positions` | repeated `Position` | Current holdings |
| `created_at` | `google.protobuf.Timestamp` | Snapshot creation time |
| `last_updated` | `google.protobuf.Timestamp` | Snapshot last-update time |

**`Position`**

| Field | Type |
|---|---|
| `symbol` | string |
| `market` | `Market` enum |
| `quantity` | int64 |
| `market_price` | double |
| `market_value` | double |
| `avg_price` | double |
| `avg_value` | double |
| `haircut` | double |
| `haircut_value` | double |

---

### `GetSessionStatus`

Current trading session status for a broker + market — a point-in-time query. Ongoing changes arrive automatically via `TradingSessionStatus` pushes; use this for the current value on demand.

**Request: `GetSessionStatusRequest`**

| Field | Type | Required |
|---|---|---|
| `broker_code` | string | Yes |
| `market` | `Market` enum | Yes |

**Response: `GetSessionStatusResponse`**

| Field | Type |
|---|---|
| `status` | `TradingSessionStatus` |

**`TradingSessionStatus`**

| Field | Type |
|---|---|
| `broker_code` | string |
| `market` | `Market` enum |
| `status` | `SessionStatus` enum |
| `timestamp` | `google.protobuf.Timestamp` |

---

## Market Data

Quotes and order books are **not** pushed from connect. They are per-symbol and high-volume, unlike the entitlement-scoped execution and session-status streams, so you name the symbols you want.

Four commands — subscribe and unsubscribe, quotes and order book — all answer with the same `SubscriptionResponse`. Updates then arrive as `QuoteUpdate` and `OrderBookUpdate` pushes.

Both streams are **snapshot-based**: every message carries a symbol's full state rather than a delta against the last one. Three things follow from that, and they are the whole design:

- **A slow client loses frames, not its connection.** Each connection has a second, separate queue for market data, so a burst of quotes can never cost you an execution report. When it overflows, market-data frames are dropped; the socket stays open. (The trading queue still closes the socket with `4004` / `SLOW_CONSUMER` — that data is not replaceable.)
- **Subscribing replays the last known snapshot immediately**, so you see data without waiting for the market to move — or, outside session hours, at all.
- **There is no sequence number and no gap recovery**, because a missed frame costs nothing the next frame will not carry. Do not build resync logic for this stream.

If the server has no market-data feed configured, every subscribe is refused with `ERROR_CODE_UPSTREAM_UNAVAILABLE` (`reason: "market_data_disabled"`). Trading is unaffected — a feed outage does not gate the API.

### `SubscribeQuotes` / `SubscribeOrderBook`

**Request: `SubscribeQuotesRequest` / `SubscribeOrderBookRequest`**

| Field | Type | Required | Notes |
|---|---|---|---|
| `symbols` | repeated `SymbolRef` | Yes | At most **500** per request |

`SymbolRef` is `{ market: Market, symbol: string }` — the same shape in both directions.

Symbols are **resolved individually, never all-or-nothing.** Malformed symbols and those past your plan's cap come back in `rejected` while the rest take effect. Only a request that is wrong as a whole — market data not configured, or more than 500 symbols — is answered with an `Error` instead of a `SubscriptionResponse`.

Subscribing to a symbol you already hold is accepted and consumes no further allowance. Duplicates within one request collapse to one.

Symbols are **not** checked against a universe of known instruments: the feed is the only authority on what exists. A well-formed subscription to a symbol that never trades is accepted and simply stays silent.

### `UnsubscribeQuotes` / `UnsubscribeOrderBook`

**Request: `UnsubscribeQuotesRequest` / `UnsubscribeOrderBookRequest`**

| Field | Type | Required | Notes |
|---|---|---|---|
| `symbols` | repeated `SymbolRef` | No | **Empty drops every subscription** on that stream that is past its cooling period |

Unsubscribing a symbol you never held is not an error — it is simply absent from `accepted`.

Like a subscribe, an unsubscribe is resolved per symbol. A symbol still in its [cooling period](#cooling-period) stays subscribed and comes back in `rejected` with `SUBSCRIPTION_REJECT_REASON_COOLING_PERIOD`; the rest are removed.

### `SubscriptionResponse`

Answers all four commands. Which oneof slot it arrives in tells you which command it answers.

| Field | Type | Notes |
|---|---|---|
| `accepted` | repeated `SymbolRef` | Now subscribed. On unsubscribe, the ones removed |
| `rejected` | repeated `SubscriptionRejection` | Per-symbol refusals, with a reason each |
| `active` | int32 | Your subscription count for this stream **after** the change |
| `limit` | int32 | Your plan's cap on it (`-1` unlimited) |

`active` is authoritative — track it rather than counting your own subscribes.

### `SubscriptionRejectReason`

| Value | Meaning |
|---|---|
| `SUBSCRIPTION_REJECT_REASON_QUOTA_EXCEEDED` (1) | Your plan's at-once subscription cap is already spent, or the symbol is new to a full 30-day window (`quote_symbols_30d` / `orderbook_symbols_30d`) |
| `SUBSCRIPTION_REJECT_REASON_INVALID_SYMBOL` (2) | `market` is `UNSPECIFIED`, or `symbol` is empty or over 32 characters |
| `SUBSCRIPTION_REJECT_REASON_UNSUPPORTED_MARKET` (3) | That market publishes nothing on this stream — indices have no order book |
| `SUBSCRIPTION_REJECT_REASON_COOLING_PERIOD` (4) | Unsubscribe only: the symbol is still in its [cooling period](#cooling-period) and stays subscribed |

### `QuoteUpdate`

A full quote snapshot for one symbol.

| Field | Type | Notes |
|---|---|---|
| `market` / `symbol` | `Market` / string | Which instrument |
| `state` | `SessionStatus` | The market's session state at this snapshot |
| `timestamp` | Timestamp | When the feed published it |
| `open` / `high` / `low` / `close` | double | The day's prices. `close` is the last traded price, not a settled close |
| `volume` | int64 | Shares traded today |
| `last_day_close` | double | Yesterday's close (LDCP), the reference `change` is measured from |
| `change` / `change_percent` | double | Against `last_day_close` |
| `bid_price` / `bid_quantity` | double / int64 | Best bid |
| `ask_price` / `ask_quantity` | double / int64 | Best ask |
| `value` | double | Traded value for the day, in currency rather than shares |
| `trades` | int64 | Trade count for the day |
| `last_trade` | `LastTrade` | Absent when the symbol has not traded yet |

`LastTrade` is `{ timestamp, price, quantity }`.

### `OrderBookUpdate`

A full order-book snapshot for one symbol.

| Field | Type | Notes |
|---|---|---|
| `market` / `symbol` | `Market` / string | Which instrument |
| `timestamp` | Timestamp | When the feed published it |
| `buy` / `sell` | `OrderBookSide` | The two sides |

`OrderBookSide` carries `weighted_avg_price` and `total_quantity` for the **whole** side — including levels beyond those listed — plus `levels`, best price first. The exchange publishes up to 10.

Each `OrderBookLevel` is `{ level, price, quantity, order_count }`, where `order_count` is how many separate orders rest at that price.

Indices (`MARKET_IDX`) are rejected on this stream: they are computed from the market rather than traded, so they have no resting orders.

---

## Historical Data

### `GetHistorical`

One symbol's history over a time range. Unlike quotes and the order book this is a plain request/response — history does not change, so there is nothing to stream and nothing to hold open.

**Request: `GetHistoricalRequest`**

| Field | Type | Required | Notes |
|---|---|---|---|
| `market` | `Market` | Yes | Required though history is keyed by symbol alone today, so an instrument is named the same way here as in a subscription |
| `symbol` | string | Yes | Up to 32 characters |
| `interval` | string | Yes | One of the intervals in `Quotas.historical_data`. Case-insensitive |
| `time_from` | Timestamp | Yes | Start of the range |
| `time_to` | Timestamp | Yes | End of the range. Must be after `time_from` |

**Both bounds are required.** An open-ended range would have to be closed with a server-side default, and a client that meant something else would never find out.

**Each interval caps how wide one request may be.** A range costs what it resolves into, and a year of daily candles is a very different answer from a year of minute ones. This cap is the same for every plan:

| `interval` | Max range per request |
|---|---|
| `1m` | 24 hours |
| `5m` | 42 hours |
| `10m` | 2 days |
| `15m` | 4 days |
| `30m` | 1 week |
| `1h` | 15 days |
| `4h` | 30 days |
| `1d` | 90 days |

A wider range is refused with `ERROR_CODE_INVALID_REQUEST` (`reason: "range_too_large"`) — page through longer histories by asking again with an earlier range. An interval outside this table is `ERROR_CODE_INVALID_REQUEST` (`reason: "invalid_interval"`); one in the table that your plan has no `historical_data` row for is `ERROR_CODE_PERMISSION_DENIED` (`reason: "historical_interval_not_entitled"`). Read `historical_data` at connect rather than assuming the set.

**Response: `GetHistoricalResponse`**

| Field | Type | Notes |
|---|---|---|
| `market` / `symbol` / `interval` | | Echo the request, so a client holding several charts can route a result without tracking `request_id`s itself |
| `data` | repeated `HistoricalData` | Ordered **oldest first** |
| `time_from` / `time_to` | Timestamp | The range **actually served** — see below |

`HistoricalData` is one interval of trading, as a candle: `{ timestamp, open, high, low, close, volume }`.

`timestamp` is where the interval **closes** — the last trade counted into it — so a daily point is stamped at the session's close rather than its open.

### Reaching further back than your plan covers

This is **not** an error. Each `historical_data` row has its own depth: the range is trimmed to the last `days` sessions of the interval's row and served, and the response's `time_from` reports what it was trimmed to. Compare it against what you asked for to know it happened; a client charting further back pages by asking again with an earlier range.

Two cases are still refused outright:

| Case | Error |
|---|---|
| The interval's row has `days` = `0` | `ERROR_CODE_PERMISSION_DENIED`, `reason: "historical_data_not_entitled"` |
| The range lies **entirely** outside the interval's window | `ERROR_CODE_PERMISSION_DENIED`, `reason: "historical_window_not_entitled"` |

The second is refused rather than trimmed because there is nothing to trim it to, and an empty result would be indistinguishable from a symbol that did not trade.

**Days are counted in trading days**, so a seven-day row reaches seven *sessions* back however many weekends and market holidays lie between them. `days = -1` is unlimited.

A range the symbol never traded in comes back **empty rather than as an error**.

If the server has no market-data feed configured, the request is refused with `ERROR_CODE_UPSTREAM_UNAVAILABLE` (`reason: "historical_data_disabled"`).

---

## Server Pushes

### `Welcome`

Pushed **once**, immediately after a successful WebSocket upgrade. Carries your environment, accounts, keepalive cadence, and server version — no separate `ListAccounts` call needed.

| Field | Type | Notes |
|---|---|---|
| `environment` | string | `"sandbox"` or `"live"` |
| `accounts` | repeated `AccountMeta` | Every account linked to your token. Empty when `otp_required` is `true`. |
| `heartbeat_interval_ms` | uint32 | Server ping cadence (for info; library handles pong) |
| `server_version` | string | Server version string |
| `otp_required` | bool | `true` when the token needs OTP verification. Applies to both environments. |
| `has_email` | bool | `true` if an OTP code was emailed. When `false`, no code can be delivered — add an email address and reconnect. |
| `otp_message` | string | Human-readable instruction (non-empty only when `otp_required` is `true`). Display this to the user. |
| `quotas` | `Quotas` | What your plan entitles you to. Absent while `otp_required` is `true`. See [Plan Quotas](#plan-quotas). |

---

### `ExecutionEvent`

Pushed **automatically** for every order execution update your accounts are entitled to. No subscription needed.

| Field | Type | Notes |
|---|---|---|
| `execution` | `OrderExecution` | |

**`OrderExecution`**

| Field | Type | Notes |
|---|---|---|
| `broker_code` | string | |
| `client_code` | string | |
| `status` | `OrderStatus` enum | Current order status |
| `symbol` | string | |
| `market` | `Market` enum | |
| `type` | `OrderType` enum | |
| `side` | `OrderSide` enum | |
| `time_in_force` | `TimeInForce` enum | |
| `broker_order_id` | string | Broker order ID (FIX tag 11) |
| `exchange_order_id` | string | Exchange order ID (FIX tag 37) |
| `broker_orig_order_id` | string | Set only on cancellation executions; references the cancelled order's `broker_order_id` (FIX tag 41) |
| `price` | double | Order limit price |
| `quantity` | double | Original order quantity |
| `last_price` | double | Last fill price |
| `last_quantity` | double | Last fill quantity |
| `quantity_remaining` | double | Unfilled quantity |
| `quantity_executed` | double | Cumulative filled quantity |
| `message` | string | Human-readable status message |
| `timestamp` | `google.protobuf.Timestamp` | Event timestamp |
| `gtc_order_id` | string | Set on every execution that belongs to a GTC order |

**Correlation rules:**
- Orders **you placed** on this connection: `request_id` in the `ServerFrame` echoes your `PlaceOrder`'s `request_id`.
- Orders placed **outside** this connection (broker app, terminal, another channel): `request_id` is empty (`""`). Correlate by `broker_order_id` / `exchange_order_id`.

---

### `TradingSessionStatus`

Pushed **automatically** when a market's trading session status changes. You only receive status for brokers/markets your accounts belong to.

| Field | Type | Notes |
|---|---|---|
| `broker_code` | string | |
| `market` | `Market` enum | |
| `status` | `SessionStatus` enum | |
| `timestamp` | `google.protobuf.Timestamp` | |

---

## Enums

Use [capri.proto](capri.proto) for enum names and numeric values. `UNSPECIFIED` is not a valid required trading field. Trading markets are deployment-dependent, with `REG` enabled by default; indices are quote-only. Plan entitlements determine permitted order types and GTC time-in-force.

`SUBMITTED` means accepted for submission, not filled. `FILLED`, `ERROR`, `CANCELLED`, and `REJECTED` are terminal states, and on GTC orders also `TERMINATED` and `EXPIRED`. `SCHEDULED`, `SKIPPED`, `TERMINATED` and `EXPIRED` appear only on [GTC orders](#gtc-orders). `SESSION_STATUS_NA` means the broker has no known session state. Inactive accounts remain visible but cannot trade.

## `Error` Model

Errors arrive as a `ServerFrame` with the `error` payload, carrying the command's `request_id`.

| Field | Type | Notes |
|---|---|---|
| `code` | `ErrorCode` enum | |
| `message` | string | Safe, human-readable summary |
| `reason` | string | Machine-readable upstream/internal reason |
| `retry_info` | `RetryInfo` | Present on `RATE_LIMITED` and `QUOTA_EXCEEDED` |

### `ErrorCode`

| Code | Value | Meaning | Retryable |
|---|---|---|---|
| `ERROR_CODE_INVALID_REQUEST` | 1 | Malformed fields, validation failure, or upstream rejection | No (fix request) |
| `ERROR_CODE_UNAUTHENTICATED` | 2 | Token verification failed during OTP completion, or the token was revoked while connected (`reason: "invalid_token"`) | No (close the connection; use a valid token) |
| `ERROR_CODE_PERMISSION_DENIED` | 3 | Account not owned, inactive for trading, environment mismatch, something your plan does not include, the account is not enabled for GTC, or the user may no longer trade (`reason: "invalid_plan"` / `"not_eligible"`) | No |
| `ERROR_CODE_RATE_LIMITED` | 6 | Order rate (5/sec) exceeded, duplicate read in-flight, or your plan's per-minute request quota exhausted | Yes (honor `retry_after_ms`) |
| `ERROR_CODE_UPSTREAM_UNAVAILABLE` | 7 | Trading system down or read request timed out | Yes (backoff) |
| `ERROR_CODE_INTERNAL` | 9 | Unexpected server error | No |
| `ERROR_CODE_PIN_NOT_SETUP` | 10 | Account has no PIN configured; cannot place/cancel orders | No (set up PIN) |
| `ERROR_CODE_INVALID_PIN` | 11 | Supplied PIN missing or doesn't match account PIN | No (supply correct PIN) |
| `ERROR_CODE_OTP_REQUIRED` | 12 | Trading/account command sent before OTP is satisfied | No (send `SubmitOtp` first) |
| `ERROR_CODE_INVALID_OTP` | 13 | Wrong, expired, or rate-limited OTP code | No (wait for retry window or reconnect to get a new code) |
| `ERROR_CODE_QUOTA_EXCEEDED` | 14 | Your plan's daily order or daily symbol quota is spent, or the account holds the maximum of active GTC orders | Daily quotas: yes, but not today — `retry_after_ms` is the wait until the next trading day. GTC cap: only once one of the account's GTC orders ends |

> **Note:** `UPSTREAM_UNAVAILABLE` is only returned for read commands (`ListOrders`, `GetAccount`, `GetSessionStatus`, `GetHistorical`) and for market-data subscribes when no feed is configured. `PlaceOrder` and `CancelOrder` do not time out server-side — the server holds them open until the broker responds. Design your client-side timeout logic accordingly: it is not safe to blindly retry an order command without first checking whether the original was accepted.

### `RetryInfo`

| Field | Type | Notes |
|---|---|---|
| `retry_after_ms` | uint32 | Minimum milliseconds to wait before retrying |

---

## WebSocket Close Codes

Application close codes (4000–4999) and standard codes tell you why the socket closed.

| Code | Reason | Meaning |
|---|---|---|
| `1000` | `NORMAL` | Clean close |
| `1001` | `GOING_AWAY` | Server draining for maintenance — reconnect |
| `1001` | `PING_TIMEOUT` | Client did not answer the server's pings in time — reconnect |
| `1011` | `INTERNAL` | Unexpected server error — reconnect with backoff |
| `4000` | `PROTOCOL_ERROR` | Text frame or reused `request_id` |
| `4001` | `UNAUTHENTICATED` | Verification failed during OTP completion |
| `4002` | `SESSION_SUPERSEDED` | Another connection took over with the same token — **do not auto-reconnect**; investigate the duplicate |
| `4004` | `SLOW_CONSUMER` | Client couldn't keep up — outbound buffer overflowed; reconnect and resync |

---

## Rate Limits

These apply to every connection regardless of plan:

| Limit | Scope |
|---|---|
| **5 orders/sec** (`PlaceOrder` + `CancelOrder`) | Per connection |
| **Duplicate read rejection** | An identical read command still awaiting its result is rejected with `RATE_LIMITED` (`reason = "duplicate_in_flight"`). Applies to `GetHistorical` too — repeating a query while the first is in flight asks the upstream twice for the same answer |
| **500 symbols per subscribe** | One subscribe or unsubscribe may name at most 500 symbols (`reason = "too_many_symbols"`) |

Your plan adds a per-minute request cap and a daily order cap on top — see [Plan Quotas](#plan-quotas). Market-data snapshots may be dropped for slow consumers; trading-buffer overflow closes the connection.

---

## Validation Rules

The server validates all commands before forwarding upstream. Failures return `ERROR_CODE_INVALID_REQUEST` unless noted:

1. `broker_code` and `client_code` must belong to the session.
2. Trading operations (`PlaceOrder`, `CancelOrder`) require `ACCOUNT_STATUS_ACTIVE` and a valid PIN.
3. `symbol` must be non-empty (normalized to uppercase).
4. `quantity > 0` and `price > 0` for every order type; `stop_price > 0` for `STOP_LOSS`.
5. Enums must not be `*_UNSPECIFIED` where required (`market`, `type`, `side`).
6. `CancelOrder` requires at least one of `broker_order_id`, `exchange_order_id` or `gtc_order_id`.
7. `TIME_IN_FORCE_GTC` is allowed only on `LIMIT` and `STOP_LOSS` (`reason: "gtc_invalid_order_type"`).
8. `date_from` / `date_to` must be `YYYY-MM-DD` and `date_from ≤ date_to`.
9. Nonpositive `count` defaults to 25; values above 25 are capped. Negative offsets become zero.

**Envelope failures:** Text frames and reusing a `request_id` close the socket with `4000`. Binary frames that fail to decode, omit `request_id`, or omit the command receive `INVALID_REQUEST` with an empty response `request_id`.

---

## Correlation Model Summary

| Identifier | Source | Purpose |
|---|---|---|
| `request_id` | You (UUID) | Correlates command→response; also the lifecycle handle for orders you place |
| `id` | Server (order record ID) | Persistent order identifier in `ListOrders` |
| `broker_order_id` | Broker (FIX 11) | Broker-assigned order ID |
| `exchange_order_id` | Exchange (FIX 37) | Exchange-assigned order ID |
| `broker_orig_order_id` | Broker (FIX 41) | Original order ID on cancellations |
| `gtc_order_id` | Server | GTC order ID, kept across every daily release of the order |

---

## Client Guidelines

1. **Use sandbox first** — test every flow against the sandbox before going live.
2. **One connection per token** — hold at most one. You can have one token per environment, so coordinate bot instances that share it.
3. **Fresh UUID per command** — and never reuse one on a connection.
4. **Tolerate early executions** — an `ExecutionEvent` tagged with your `request_id` may arrive before the `PlaceOrderResponse` ack.
5. **Track order lifecycle on the stream** — don't rely on command responses for order outcomes.
6. **Correlate external executions** — executions for orders placed outside your connection carry empty `request_id`; use `broker_order_id` / `exchange_order_id`.
7. **Reconnect with backoff** — on socket drop, reconnect with exponential backoff and resync via `ListOrders`. Execution events restart after reconnect but events missed during the gap are not replayed; reconcile open orders by diffing `ListOrders` against your locally tracked state.
8. **Do not auto-reconnect on `4002`** — `SESSION_SUPERSEDED` means another connection took over. Fix the duplicate.
9. **Honor `retry_after_ms`** — on `RATE_LIMITED` and `QUOTA_EXCEEDED`, wait before retrying. On a daily quota that wait runs to the next trading day; stop placing orders rather than spinning. `gtc_order_limit_reached` has no `retry_after_ms`: waiting will not clear it.
10. **Read your quotas at connect** — `Welcome.quotas` tells you your order types and caps. Check `order_types` before offering an order type to a user, rather than discovering it with a rejection. Limits can change while you are connected and `Welcome` is not re-sent; trust `SubscriptionResponse.limit` and quota errors for the current value.
11. **Expect a follow-up `Error` after an order ack** — `PlaceOrder` and `CancelOrder` can be refused after their ack, on the same `request_id`. Keep listening on that `request_id` after the ack.
12. **Read `SubscriptionResponse.rejected`** — a subscribe or unsubscribe that succeeds partially still succeeds. Check which symbols were refused rather than assuming you hold everything you asked for, and track `active` rather than counting your own subscribes.
13. **Do not build gap recovery for market data** — both streams are snapshots, so a dropped frame is superseded by the next one. Re-subscribing after a reconnect is all the resync there is.
14. **Compare `GetHistoricalResponse.time_from` against what you asked for** — a range reaching past your plan's window is trimmed and served, not refused. Without the comparison, a short answer looks like missing data.

---

## Versioning

This API is `v1`. Backward compatibility is maintained within v1 via additive-only changes:

- New **fields** may be added to any message. Ignore unknown fields rather than treating them as errors.
- New **enum values** may be added. Treat unknown enum values as `0` / `*_UNSPECIFIED` rather than failing.
- Existing field numbers and enum values are never removed or renumbered within v1.
- **Breaking changes** (removed fields, type changes, semantic changes) require a new major version (`v2`) introduced side-by-side.


## Sandbox testing

Use account identifiers from `Welcome.accounts` or `SubmitOtpResponse.accounts`, rather than hard-coded broker/client codes. The synthetic sandbox account's PIN is `1234`. The sandbox OTP code is emailed, as on live — see [OTP Gate](#otp-gate).

| Order quantity | Scenario |
|---|---|
| `5000` | Error |
| `1000` | Partial, then filled |
| `10` | Cancelled |
| `1` | Rejected |
| `50` | Queued until cancelled |

These cases exercise execution handling; use the actual account and plan entitlements returned for the session.
