# Python quickstart

Place a sandbox order with the `stockintel` Python package and watch it fill. You need Python 3.11 or later and a sandbox Trading API key (it starts with `si_sb_`; see [getting started](getting-started.md#obtain-a-token)). Using the package is subject to the [StockIntel Trading API terms](https://app.stockintel.com/files/docs/StockIntel-API-License-Agreement.pdf).

1. Install the package:

   ```sh
   pip install stockintel
   ```

   While only the release candidate is out, add `--pre` (or ask for `stockintel==0.1.0rc1`).

2. Save this as `quickstart.py` (the same script is in [sdks/python/examples](sdks/python/examples/quickstart.py)):

   ```python
   import os

   import stockintel

   client = stockintel.connect(os.environ["STOCKINTEL_API_KEY"])  # asks for the emailed code if needed
   # In the sandbox, a 1,000-share order is partly filled, then filled. 1234 is the sandbox PIN.
   order = client.place_order("OGDC", "buy", 1000, price=100.0, pin="1234", type="market")
   for update in order.updates():
       print(f"{update.status}: {update.filled:g} filled")
   client.close()
   ```

3. Set only your key and run it:

   ```sh
   export STOCKINTEL_API_KEY=si_sb_...
   python quickstart.py
   ```

4. If asked, enter the code emailed to you.

5. Watch the updates. The script prints where you are connected and your plan's order limits, then each update to the order: `partially filled`, then `filled: 1000 filled`.

The package connects to `wss://trading.stockintel.com/ws/v1`. To use another address, set `STOCKINTEL_URL`. Errors, cancelling, listing orders, account figures and updates for orders placed elsewhere are in the [package README](sdks/python/README.md).
