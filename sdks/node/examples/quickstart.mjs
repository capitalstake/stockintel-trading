// Connect with a sandbox key, show the plan's limits and follow a 1,000-share buy.
//
//     STOCKINTEL_API_KEY=si_sb_... node examples/quickstart.mjs
import { connect } from "stockintel";

const client = await connect(process.env.STOCKINTEL_API_KEY); // asks for the emailed code if needed
// In the sandbox, a 1,000-share order is partly filled, then filled. 1234 is the sandbox PIN.
const order = await client.placeOrder("OGDC", "buy", 1000, { price: 100.0, pin: "1234", type: "market" });
for await (const update of order.updates()) {
  console.log(`${update.status}: ${update.filled} filled`);
}
client.close();
