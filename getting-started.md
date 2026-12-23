# Getting started

## Obtain a token

Open a brokerage account through StockIntel and maintain an active plan. Generate an API token in your [StockIntel account](https://stockintel.com). Sandbox access depends on the plan.

Sandbox tokens start with `si_sb_`; live tokens start with `si_lv_`. Store the token securely when it is first shown. You can hold one token per environment. Respect the expiry returned at issuance; the default lifetime is 90 days with a maximum of one year.

## Prepare a client

Compile [capri.proto](capri.proto) using the [protobuf guide](protobuf.md), or use the executable [reference client](https://github.com/capitalstake/stockintel-trading-client).

In Node.js, the `stockintel` package does all of this for you: see the [Node.js quickstart](quickstart-node.md).

Use a WebSocket library that supports custom upgrade headers and native control-frame keepalive. Browser WebSocket constructors cannot supply the required Authorization header.

```http
GET /ws/v1 HTTP/1.1
Host: trading.stockintel.com
Upgrade: websocket
Connection: Upgrade
Authorization: Bearer <token>
Sec-WebSocket-Protocol: capri.v1
```

All application messages are binary protobuf frames. Do not send the JSON representation of a protobuf message as a text frame.

## Establish the session

Read the initial `Welcome`. If `otp_required` is true, complete `SubmitOtp` before other commands. The code is emailed in both environments, and the email names the environment; the old fixed sandbox code `54321` is no longer accepted. Follow `otp_message`; if `has_email` is false, add an email address in your StockIntel settings and reconnect.

The unlocked `Welcome` or `SubmitOtpResponse` provides accounts and quotas. Quotas can change while you are connected; see [limits that change while connected](api-reference.md#limits-that-change-while-connected). Use those account identifiers for requests. Do not assume a fixed sandbox broker or client code. PINs are never returned to API clients; obtain your account PIN separately. The synthetic sandbox PIN is `1234`.

Give each command a fresh UUID `request_id`. Results carry that ID. Execution and session-status events arrive automatically; quotes and books require subscriptions. See [correlation](api-reference.md#request_id-rules), [OTP](api-reference.md#otp-gate), and [market data](api-reference.md#market-data) for details.

## Test and recover

Use [sandbox scenarios](api-reference.md#sandbox-testing) to exercise fills, rejections, and cancellations before trading live.

A successful order acknowledgement confirms submission, not a fill. Execution events may arrive before that acknowledgement. After a connection loss, reconnect with backoff, reconcile using `ListOrders`, and restore market-data subscriptions. Blindly retrying an ambiguous order can create a second order.

A newer connection with the same token supersedes the old one. If closed with `4002`, stop duplicate clients instead of creating a reconnect loop. Other close codes and recovery rules are in the [API reference](api-reference.md#websocket-close-codes).
