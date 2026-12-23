# stockintel

Node.js package for the [StockIntel Trading API](https://github.com/capitalstake/stockintel-trading). Node.js 22 or later.

Using this package needs a StockIntel Trading API key and is subject to the
[StockIntel Trading API terms](https://app.stockintel.com/files/docs/StockIntel-API-License-Agreement.pdf).

## Install

```sh
npm install stockintel
```

While only the release candidate is out, use `npm install stockintel@next`.

## Quickstart

Save this as `quickstart.mjs`:

```js
import { connect } from "stockintel";

const client = await connect(process.env.STOCKINTEL_API_KEY); // asks for the emailed code if needed
const order = await client.placeOrder("OGDC", "buy", 1000, { price: 100.0, pin: "1234", type: "market" });
for await (const update of order.updates()) {
  console.log(`${update.status}: ${update.filled} filled`);
}
client.close();
```

Set only your sandbox key and run it:

```sh
export STOCKINTEL_API_KEY=si_sb_...
node quickstart.mjs
```

Enter the emailed code if asked. It places a 1,000-share sandbox buy and prints each update
until `filled`. Step by step: [Node.js quickstart](https://github.com/capitalstake/stockintel-trading/blob/main/quickstart-node.md).

To connect somewhere other than the production address (for example a test server), set
`STOCKINTEL_URL=wss://…/ws/v1` or pass `{ url }` to `connect`. `timeout` is in seconds (default 15).

`connect` prints where you are connected (sandbox or live) and your plan's order limits.
With no one at the keyboard it throws `CodeRequired`; pass the emailed code
with `await err.client.submitCode("12345")`.

The package runs in Node.js only, not in a web browser.

## Errors

Every error is a `StockIntelError`, with a message you can show as it is.

| Error | When |
|---|---|
| `ConnectTimeout` | The Trading API did not answer in time |
| `CodeRequired` | The key needs the emailed code and no one is at the keyboard |
| `InvalidCode` | The code was wrong or expired; the session still waits for a code |
| `ApiError` | The Trading API refused a command (`code`, `reason`) |
| `AccessDenied` | The key may not be used (refused, revoked, plan stopped); don't retry |
| `LimitReached` | A plan or rate limit was reached (`retryAfter` seconds, or `null`) |
| `OrderNotConfirmed` | An order or cancel got no definite answer; it was not sent again |
| `ConnectionLost` | The connection ended (`why`); the package never reconnects on its own |
| `ChooseAccount` | The key has several active accounts; pass `{ account }` to `connect` |

## Cancel, list orders, account

```js
const order = await client.placeOrder("OGDC", "buy", 50, { price: 100.0, pin: "1234" });
let cancelling = false;
for await (const update of order.updates()) {
  console.log(update.status, update.message); // ends with "cancelled", or says why it was not cancelled
  if (!cancelling && update.status === "queued") { // "submitted" is too early to cancel
    cancelling = true;
    await client.cancelOrder(order, { pin: "1234" }); // resolves once the Trading API has the cancel
  }
}

for (const o of await client.listOrders()) { // every page; good-till-cancelled orders last, gtc true
  console.log(o.symbol, o.side, o.quantity, o.price, o.filled, o.status); // e.g. "scheduled"
}

const figures = await client.getAccount();
console.log(figures.balance, figures.buyingPower, figures.lastUpdated);
for (const p of figures.positions) console.log(p.symbol, p.quantity, p.averagePrice, p.marketValue);
```

Wait until an order is `"queued"` before cancelling it: while it is only `"submitted"`, the cancel is refused.
`cancelOrder` takes an order placed here, one from `listOrders()` or an update from
`outsideUpdates()`, and resolves once the Trading API acknowledges the cancel. The outcome
comes later as an update: on `order.updates()` for an order placed by this program, otherwise
on `client.outsideUpdates()`. It is either `"cancelled"` or, if the cancel was refused, the
order's current status with a message saying why.
A refusal that comes straight back, such as a wrong PIN or a rate limit, is thrown as an
`ApiError`. A cancel is never sent twice: if it isn't acknowledged in time, `cancelOrder` throws
`OrderNotConfirmed`; check your orders before trying again.

If you disconnect after placing an order and cancel it from a later connection, the cancel
works but its `"cancelled"` update may not arrive. Check `listOrders()` for the order's status
instead of waiting for the update.

`listOrders` fetches 25 orders per request, and each request counts towards your plan's
requests per minute. If the limit is reached partway through, it waits as long as the
Trading API says and carries on, so the list is always complete. If the very first request
is refused, it throws `LimitReached`. Nothing else waits or retries on its own.

`client.account` is the account orders go to; `getAccount()` returns its figures.

## Orders placed elsewhere

Updates for orders placed in the StockIntel app (or anywhere else) on the same account come
through `client.outsideUpdates()`, each with `outside` true. So do updates for orders an
earlier connection placed (for example before this one took over the key), and the outcome of
cancelling an order from `listOrders()`. They never appear in an order placed by this program.

```js
for await (const update of client.outsideUpdates()) { // ends when you close the client
  console.log(update.symbol, update.status, update.brokerOrderId);
}
```

If the network goes quiet without closing, the package notices within about a minute and
throws `ConnectionLost`.

A sandbox key and a live key can be connected at once from one program; each order goes to
the connection it was placed on.

## Licence

MIT. See [LICENSE](https://github.com/capitalstake/stockintel-trading/blob/main/sdks/node/LICENSE).
