# stockintel

Python package for the [StockIntel Trading API](https://github.com/capitalstake/stockintel-trading). Python 3.11 or later.

Using this package needs a StockIntel Trading API key and is subject to the
[StockIntel Trading API terms](https://app.stockintel.com/files/docs/StockIntel-API-License-Agreement.pdf).

## Install

```sh
pip install stockintel
```

While only the release candidate is out, add `--pre` (or ask for `stockintel==0.1.0rc1`).

## Quickstart

Save this as `quickstart.py`:

```python
import os
import stockintel

client = stockintel.connect(os.environ["STOCKINTEL_API_KEY"])  # asks for the emailed code if needed
order = client.place_order("OGDC", "buy", 1000, price=100.0, pin="1234", type="market")
for update in order.updates():
    print(f"{update.status}: {update.filled:g} filled")
client.close()
```

Set only your sandbox key and run it:

```sh
export STOCKINTEL_API_KEY=si_sb_...
python quickstart.py
```

Enter the emailed code if asked. It places a 1,000-share sandbox buy and prints each update
until `filled`. Step by step: [Python quickstart](https://github.com/capitalstake/stockintel-trading/blob/main/quickstart-python.md).

To connect somewhere other than the production address (for example a test server), set
`STOCKINTEL_URL=wss://…/ws/v1` or pass `url=` to `connect`.

`connect` prints where you are connected (sandbox or live) and your plan's order limits.
With no one at the keyboard it raises `stockintel.CodeRequired`; pass the emailed code
with `err.client.submit_code("12345")`.

## Errors

Every error is a `stockintel.StockIntelError`, with a message you can show as it is.

| Error | When |
|---|---|
| `ConnectTimeout` | The Trading API did not answer in time |
| `CodeRequired` | The key needs the emailed code and no one is at the keyboard |
| `InvalidCode` | The code was wrong or expired; the session still waits for a code |
| `ApiError` | The Trading API refused a command (`code`, `reason`) |
| `AccessDenied` | The key may not be used (refused, revoked, plan stopped); don't retry |
| `LimitReached` | A plan or rate limit was reached (`retry_after` seconds, or `None`) |
| `OrderNotConfirmed` | An order or cancel got no definite answer; it was not sent again |
| `ConnectionLost` | The connection ended (`why`); the package never reconnects on its own |
| `ChooseAccount` | The key has several active accounts; pass `account=` to `connect` |

## Cancel, list orders, account

```python
order = client.place_order("OGDC", "buy", 50, price=100.0, pin="1234")
cancelling = False
for update in order.updates():
    print(update.status, update.message)  # ends with "cancelled", or says why it was not cancelled
    if not cancelling and update.status == "queued":  # "submitted" is too early to cancel
        cancelling = True
        client.cancel_order(order, pin="1234")  # returns once the Trading API has the cancel

for o in client.list_orders():  # every page; good-till-cancelled orders last, gtc=True
    print(o.symbol, o.side, o.quantity, o.price, o.filled, o.status)  # e.g. "scheduled"

figures = client.get_account()
print(figures.balance, figures.buying_power, figures.last_updated)
for p in figures.positions:
    print(p.symbol, p.quantity, p.average_price, p.market_value)
```

Wait until an order is `"queued"` before cancelling it: while it is only `"submitted"`, the cancel is refused.
`cancel_order` takes an order placed here, one from `list_orders()` or an update from
`outside_updates()`, and returns once the Trading API acknowledges the cancel. The outcome
comes later as an update: on `order.updates()` for an order placed by this program, otherwise
on `client.outside_updates()`. It is either `"cancelled"` or, if the cancel was refused, the
order's current status with a message saying why (for example "The order was not cancelled
because no open order with that id was found: it may have already finished.").
A refusal that comes straight back, such as a wrong PIN or a rate limit, is raised as
`stockintel.ApiError` ("The order was not cancelled because the trading PIN is wrong.").
A cancel is never sent twice: if it isn't acknowledged in time, it raises `OrderNotConfirmed`;
check your orders before trying again.

If you disconnect after placing an order and cancel it from a later connection, the cancel
works but its `"cancelled"` update may not arrive. Check `list_orders()` for the order's status
instead of waiting for the update.

`list_orders` fetches 25 orders per request, and each request counts towards your plan's
requests per minute. If the limit is reached partway through, it waits as long as the
Trading API says and carries on, so the list is always complete. If the very first request
is refused, it raises `LimitReached`. Nothing else waits or retries on its own.

`client.account` is still the account orders go to; `get_account()` returns its figures.

## Orders placed elsewhere

Updates for orders placed in the StockIntel app (or anywhere else) on the same account come
through `client.outside_updates()`, each with `outside=True`. So do updates for orders an
earlier connection placed (for example before this one took over the key), and the outcome of
cancelling an order from `list_orders()`. They never appear in an order placed by this program.

```python
for update in client.outside_updates():  # blocks; ends when you close the client
    print(update.symbol, update.status, update.broker_order_id)
```

The package reads every message as it arrives, so the connection stays healthy even when
your program is busy and doesn't read updates for a while. If the network goes quiet without
closing, it notices within about a minute and raises `ConnectionLost`.

A sandbox key and a live key can be connected at once from one program; each order goes to
the connection it was placed on.

## Licence

MIT. See [LICENSE](https://github.com/capitalstake/stockintel-trading/blob/main/sdks/python/LICENSE).
