# Node.js quickstart

Place a sandbox order with the `stockintel` Node.js package and watch it fill. You need Node.js 22 or later and a sandbox Trading API key (it starts with `si_sb_`; see [getting started](getting-started.md#obtain-a-token)). Using the package is subject to the [StockIntel Trading API terms](https://app.stockintel.com/files/docs/StockIntel-API-License-Agreement.pdf).

1. Install the package:

   ```sh
   npm install stockintel
   ```

   While only the release candidate is out, use `npm install stockintel@next`.

2. Save this as `quickstart.mjs` (the same script is in [sdks/node/examples](sdks/node/examples/quickstart.mjs)):

   ```js
   import { connect } from "stockintel";

   const client = await connect(process.env.STOCKINTEL_API_KEY); // asks for the emailed code if needed
   // In the sandbox, a 1,000-share order is partly filled, then filled. 1234 is the sandbox PIN.
   const order = await client.placeOrder("OGDC", "buy", 1000, { price: 100.0, pin: "1234", type: "market" });
   for await (const update of order.updates()) {
     console.log(`${update.status}: ${update.filled} filled`);
   }
   client.close();
   ```

3. Set only your key and run it:

   ```sh
   export STOCKINTEL_API_KEY=si_sb_...
   node quickstart.mjs
   ```

4. If asked, enter the code emailed to you.

5. Watch the updates. The script prints where you are connected and your plan's order limits, then each update to the order: `partially filled`, then `filled: 1000 filled`.

The package connects to `wss://trading.stockintel.com/ws/v1`. To use another address, set `STOCKINTEL_URL`. Errors, cancelling, listing orders, account figures and updates for orders placed elsewhere are in the [package README](sdks/node/README.md).
