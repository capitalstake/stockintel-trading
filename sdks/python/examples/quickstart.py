"""Connect with a sandbox key, show the plan's limits and follow a 1,000-share buy.

    STOCKINTEL_API_KEY=si_sb_... python examples/quickstart.py
"""

import os

import stockintel

client = stockintel.connect(os.environ["STOCKINTEL_API_KEY"])  # asks for the emailed code if needed
# In the sandbox, a 1,000-share order is partly filled, then filled. 1234 is the sandbox PIN.
order = client.place_order("OGDC", "buy", 1000, price=100.0, pin="1234", type="market")
for update in order.updates():
    print(f"{update.status}: {update.filled:g} filled")
client.close()
