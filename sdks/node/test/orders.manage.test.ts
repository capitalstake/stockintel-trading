import assert from "node:assert/strict";
import { test } from "node:test";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import * as stockintel from "../dist/index.js";
import { ACCOUNT, error, fakeCapri, pb, Peer, QUOTAS, SANDBOX_KEY, welcome } from "./fakeCapri.ts";

const LIVE_KEY = "si_lv_" + SANDBOX_KEY.slice(6);
const ACCOUNT_2 = create(pb.AccountMetaSchema, { brokerCode: "SB02", clientCode: "C2002", status: pb.AccountStatus.ACTIVE });
const PIN = { pin: "1234" };
type Respond = (peer: Peer, frame: pb.ClientFrame) => void;

/** Answer every client frame with respond(peer, frame); every frame is kept in handler.seen. */
function serving(respond: Respond, accounts?: pb.AccountMeta[]) {
  const seen: pb.ClientFrame[] = [];
  const handler = async (peer: Peer) => {
    peer.send({ case: "welcome", value: accounts ? welcome({ environment: "live", accounts, quotas: QUOTAS }) : welcome() });
    for (;;) {
      const frame = await peer.receive();
      seen.push(frame);
      respond(peer, frame);
    }
  };
  return Object.assign(handler, { seen });
}

/** Connect to a fake server answering with respond; returns what action(client) gave and the client frames. */
async function run<T>(respond: Respond, action: (client: stockintel.Client) => Promise<T>, options: stockintel.ConnectOptions = {}) {
  const handler = serving(respond, options.account ? [ACCOUNT, ACCOUNT_2] : undefined);
  const server = await fakeCapri(handler);
  try {
    const client = await stockintel.connect(options.account ? LIVE_KEY : SANDBOX_KEY, { url: server.url, quiet: true, ...options });
    try {
      return { result: await action(client), seen: handler.seen };
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 50)); // let any frame sent after the answer arrive
      client.close();
    }
  } finally {
    server.close();
  }
}

function execution(status: pb.OrderStatus, fields: Partial<pb.OrderExecution> = {}) {
  return {
    case: "executionEvent" as const,
    value: { execution: { brokerCode: "SB01", clientCode: "C1001", symbol: "OGDC", quantity: 50, status, ...fields } },
  };
}

const CANCEL_ACK = { case: "cancelOrder" as const, value: {} };
const PLACE_ACK = { case: "placeOrder" as const, value: {} };

/** Ack a cancel, then send each [requestId, or null for the cancel's own; payload]. */
function cancelAnswers(...afterAck: [string | null, pb.ServerFrame["payload"]][]): Respond {
  return (peer, frame) => {
    if (frame.command.case !== "cancelOrder") return;
    peer.send(CANCEL_ACK, frame.requestId);
    for (const [rid, payload] of afterAck) peer.send(payload, rid ?? frame.requestId);
  };
}

/** Every outside update received so far: closes first, so a missing update fails instead of waiting forever. */
async function outsideSoFar(client: stockintel.Client) {
  await new Promise((resolve) => setTimeout(resolve, 50));
  client.close();
  return Array.fromAsync(client.outsideUpdates());
}

const commands = (seen: pb.ClientFrame[]) => seen.map((f) => f.command.case);
const listed = (fields: Partial<stockintel.OrderInfo> = {}) =>
  Object.assign(new stockintel.OrderInfo("OGDC", "buy", 50, 100, 0, "queued", "limit", false, "", "", ""), fields);

/** Place an order the server acks and queues as B1; returns the order after its first update. */
async function placeQueued(client: stockintel.Client) {
  const order = await client.placeOrder("OGDC", "buy", 50, { price: 100, ...PIN });
  const updates = order.updates();
  assert.equal((await updates.next()).value!.status, "queued");
  return { order, updates };
}

/** Place answers ack and queued as B1; any other frame goes to onCancel with the order's request id. */
function placeAndQueue(onCancel: (peer: Peer, frame: pb.ClientFrame, placeId: string) => void): Respond {
  let placeId = "";
  return (peer, frame) => {
    if (frame.command.case === "placeOrder") {
      placeId = frame.requestId;
      peer.send(PLACE_ACK, placeId);
      peer.send(execution(pb.OrderStatus.QUEUED, { brokerOrderId: "B1", quantityRemaining: 50 }), placeId);
    } else onCancel(peer, frame, placeId);
  };
}

test("ac14 open order placed here changes to cancelled on its updates", async () => {
  const respond = placeAndQueue((peer, frame, placeId) => {
    peer.send(CANCEL_ACK, frame.requestId);
    // the cancelled event follows the order it cancels, on the order's request id
    peer.send(execution(pb.OrderStatus.CANCELLED, { brokerOrderId: "B2", brokerOrigOrderId: "B1" }), placeId);
  });
  const { result, seen } = await run(respond, async (client) => {
    const { order, updates } = await placeQueued(client);
    const resolved = await client.cancelOrder(order, PIN);
    const rest = [];
    for await (const u of updates) rest.push([u.status, u.outside]);
    return { resolved, rest, status: order.status };
  });
  assert.equal(result.resolved, undefined);
  assert.deepEqual(result.rest, [["cancelled", false]]);
  assert.equal(result.status, "cancelled");
  const sent = seen[1].command.value as pb.CancelOrderRequest;
  assert.deepEqual([sent.brokerOrderId, sent.clientCode, sent.pin], ["B1", "C1001", "1234"]);
});

test("ac14 scheduled gtc order from the list changes to cancelled on outside updates", async () => {
  const respond = cancelAnswers(["", execution(pb.OrderStatus.CANCELLED, { gtcOrderId: "G7" })]);
  const gtc = listed({ status: "scheduled", gtc: true, gtcOrderId: "G7" });
  const { result, seen } = await run(respond, async (client) => {
    await client.cancelOrder(gtc, PIN);
    return (await outsideSoFar(client))[0];
  });
  assert.deepEqual([result.status, result.gtcOrderId, result.outside], ["cancelled", "G7", true]);
  const sent = seen[0].command.value as pb.CancelOrderRequest;
  assert.deepEqual([sent.gtcOrderId, sent.brokerOrderId], ["G7", ""]);
});

test("ac14 cancelled event on the cancel's own request id reaches the order placed here", async () => {
  const respond = placeAndQueue((peer, frame) => {
    peer.send(CANCEL_ACK, frame.requestId);
    peer.send(execution(pb.OrderStatus.CANCELLED, { brokerOrderId: "B1" }), frame.requestId);
    peer.ws.close(1000); // so a missing update fails instead of waiting forever
  });
  const { result } = await run(respond, async (client) => {
    const { order, updates } = await placeQueued(client);
    await client.cancelOrder(order, PIN);
    const next = (await updates.next()).value!;
    return [next.status, next.outside, order.status];
  });
  assert.deepEqual(result, ["cancelled", false, "cancelled"]);
});

test("ac14 cancelled event on the cancel's own request id goes to outside updates for a listed order", async () => {
  const respond = cancelAnswers([null, execution(pb.OrderStatus.CANCELLED, { brokerOrderId: "B1" })]);
  const { result } = await run(respond, async (client) => {
    await client.cancelOrder(listed({ brokerOrderId: "B1" }), PIN);
    return outsideSoFar(client);
  });
  assert.deepEqual(result.map((u) => [u.status, u.brokerOrderId, u.outside]), [["cancelled", "B1", true]]);
});

for (const [code, reason, message] of [
  [pb.ErrorCode.INVALID_REQUEST, "order_not_found",
    "The order was not cancelled because no open order with that id was found: it may have already finished."],
  [pb.ErrorCode.INVALID_REQUEST, "gtc_not_cancellable",
    "The order was not cancelled because this good-till-cancelled order has already ended."],
  [pb.ErrorCode.INVALID_REQUEST, "gtc_cancel_unavailable",
    "The order was not cancelled because this good-till-cancelled order is at the exchange and can't be " +
      "cancelled right now. Try again later."],
  [pb.ErrorCode.INTERNAL, "execution_error", "The order was not cancelled because the broker refused the cancel."],
] as const) {
  test(`ac15 late refusal (${reason}) shows on outside updates as not cancelled and why`, async () => {
    const { result, seen } = await run(cancelAnswers([null, error(code, reason)]), async (client) => {
      await client.cancelOrder(listed({ brokerOrderId: "B1", status: "scheduled" }), PIN);
      return (await outsideSoFar(client))[0];
    });
    assert.deepEqual([result.message, result.status, result.brokerOrderId, result.outside], [message, "scheduled", "B1", true]);
    assert.deepEqual(commands(seen), ["cancelOrder"]); // never resent
  });
}

test("ac15 late order_not_found on an order placed here shows on its updates and keeps its status", async () => {
  const respond = placeAndQueue((peer, frame) => {
    peer.send(CANCEL_ACK, frame.requestId);
    peer.send(error(pb.ErrorCode.INVALID_REQUEST, "order_not_found"), frame.requestId);
  });
  const { result } = await run(respond, async (client) => {
    const { order, updates } = await placeQueued(client);
    await client.cancelOrder(order, PIN);
    const next = (await updates.next()).value!;
    return { next, status: order.status };
  });
  assert.equal(result.next.message, "The order was not cancelled because no open order with that id was found: it may have already finished.");
  assert.deepEqual([result.next.status, result.next.remaining, result.next.outside, result.status], ["queued", 50, false, "queued"]);
});

test("ac15 order already filled shows not cancelled after its filled update", async () => {
  let placeId = "";
  const respond: Respond = (peer, frame) => {
    if (frame.command.case === "placeOrder") {
      placeId = frame.requestId;
      peer.send(PLACE_ACK, placeId);
      peer.send(execution(pb.OrderStatus.FILLED, { brokerOrderId: "B1", quantityExecuted: 50 }), placeId);
    } else {
      peer.send(CANCEL_ACK, frame.requestId);
      peer.send(error(pb.ErrorCode.INVALID_REQUEST, "order_not_found"), frame.requestId);
    }
  };
  const { result } = await run(respond, async (client) => {
    const order = await client.placeOrder("OGDC", "buy", 50, { price: 100, ...PIN });
    const seen = [];
    for await (const u of order.updates()) seen.push(u.status);
    await client.cancelOrder(order, PIN);
    await new Promise((resolve) => setTimeout(resolve, 50));
    for await (const u of order.updates()) seen.push(u.message);
    return { seen, status: order.status };
  });
  assert.deepEqual(result.seen, [
    "filled", "The order was not cancelled because no open order with that id was found: it may have already finished.",
  ]);
  assert.equal(result.status, "filled");
});

for (const [code, message] of [
  [pb.ErrorCode.INVALID_PIN, "The order was not cancelled because the trading PIN is wrong."],
  [pb.ErrorCode.PIN_NOT_SETUP, "The order was not cancelled because no trading PIN is set. Set one in StockIntel first."],
] as const) {
  test(`ac15 ${pb.ErrorCode[code]} before the ack is thrown as not cancelled`, async () => {
    const { result, seen } = await run(
      (peer, frame) => peer.send(error(code), frame.requestId),
      (client) => client.cancelOrder(listed({ exchangeOrderId: "E1" }), { pin: "0000" }).catch((e) => e),
    );
    assert.ok(result instanceof stockintel.ApiError);
    assert.equal(result.message, message);
    assert.deepEqual(commands(seen), ["cancelOrder"]);
  });
}

test("ac15 cancel without answer is not resent", async () => {
  const { result, seen } = await run(
    () => {},
    (client) => client.cancelOrder(listed({ brokerOrderId: "B1" }), PIN).catch((e) => e),
    { timeout: 0.3 },
  );
  assert.ok(result instanceof stockintel.OrderNotConfirmed);
  assert.equal(
    result.message,
    "Couldn't confirm the cancel: the Trading API didn't answer in time. The order may or may not have been cancelled, " +
      "and the cancel was not sent again. Check your orders in StockIntel before trying again.",
  );
  assert.deepEqual(commands(seen), ["cancelOrder"]);
});

test("ac15 order without an id yet is not sent", async () => {
  const { result, seen } = await run(() => {}, (client) => client.cancelOrder(listed(), PIN).catch((e) => e));
  assert.equal(result.message, "This order has no order id yet, so it can't be cancelled. Wait for its first update.");
  assert.deepEqual(seen, []);
});

function order(n: number, status: pb.OrderStatus = pb.OrderStatus.FILLED, fields: Record<string, unknown> = {}) {
  return create(pb.OrderSchema, {
    symbol: `S${n}`, side: pb.OrderSide.BUY, type: pb.OrderType.LIMIT, quantity: 100, price: 10.5, status,
    fills: [{ price: 10.5, quantity: 60 }, { price: 10.5, quantity: 40 }], ...fields,
  });
}

/** 60 regular orders in pages of 25, then one scheduled GTC order. refuse(n) may refuse the nth request instead. */
function listing(refuse: (n: number) => pb.ServerFrame["payload"] | undefined = () => undefined): Respond {
  let n = 0;
  return (peer, frame) => {
    const refusal = refuse(n++);
    if (refusal) return peer.send(refusal, frame.requestId);
    const req = frame.command.value as pb.ListOrdersRequest;
    const page = req.gtc
      ? { total: 1, orders: [order(99, pb.OrderStatus.SCHEDULED, { gtcOrderId: "G1", fills: [] })] }
      : { offset: req.offset, total: 60, orders: Array.from({ length: Math.min(25, 60 - req.offset) }, (_, i) => order(req.offset + i)) };
    peer.send({ case: "listOrders", value: create(pb.ListOrdersResponseSchema, page) }, frame.requestId);
  };
}

const pages = (seen: pb.ClientFrame[]) => seen.map((f) => [(f.command.value as pb.ListOrdersRequest).offset, (f.command.value as pb.ListOrdersRequest).gtc]);

test("ac16 list fetches every page and gtc orders with their own status", async () => {
  const { result: orders, seen } = await run(listing(), (client) => client.listOrders());
  assert.deepEqual(pages(seen), [[0, false], [25, false], [50, false], [0, true]]);
  assert.ok(seen.every((f) => (f.command.value as pb.ListOrdersRequest).count === 25 && (f.command.value as pb.ListOrdersRequest).clientCode === "C1001"));
  assert.equal(orders.length, 61);
  const [first, gtc] = [orders[0], orders.at(-1)!];
  assert.deepEqual([first.symbol, first.side, first.quantity, first.price, first.filled, first.status, first.type, first.gtc],
    ["S0", "buy", 100, 10.5, 100, "filled", "limit", false]);
  assert.deepEqual([gtc.symbol, gtc.status, gtc.filled, gtc.gtc, gtc.gtcOrderId], ["S99", "scheduled", 0, true, "G1"]);
});

test("ac16 a later page over the request limit waits and the list completes", async () => {
  const limited = error(pb.ErrorCode.RATE_LIMITED, "api_rate_exceeded", 50);
  const { result: orders, seen } = await run(listing((n) => (n === 1 ? limited : undefined)), (client) => client.listOrders());
  assert.equal(orders.length, 61);
  assert.deepEqual(pages(seen), [[0, false], [25, false], [25, false], [50, false], [0, true]]);
});

test("ac19 a refused first page shows the request limit", async () => {
  const limited = error(pb.ErrorCode.RATE_LIMITED, "api_rate_exceeded", 30000);
  const { result, seen } = await run(listing((n) => (n === 0 ? limited : undefined)), (client) => client.listOrders().catch((e) => e));
  assert.ok(result instanceof stockintel.LimitReached);
  assert.equal(result.message, "Request limit reached: your plan allows 60 requests per minute. Try again in 30 seconds.");
  assert.equal(seen.length, 1);
});

test("ac19 place and cancel over the order action limit are sent once and not retried", async () => {
  const { result, seen } = await run(
    (peer, frame) => peer.send(error(pb.ErrorCode.RATE_LIMITED, "order_rate_exceeded", 50), frame.requestId),
    async (client) => [
      await client.placeOrder("OGDC", "buy", 50, { price: 100, ...PIN }).catch((e) => e),
      await client.cancelOrder(listed({ brokerOrderId: "B1" }), PIN).catch((e) => e),
    ],
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  for (const raised of result) {
    assert.ok(raised instanceof stockintel.LimitReached);
    assert.equal(raised.message, "Order action limit reached: at most 5 order actions per second. Try again in 0.05 seconds.");
  }
  assert.deepEqual(commands(seen), ["placeOrder", "cancelOrder"]);
});

test("ac17 account shows balance, buying power, positions and last updated", async () => {
  const updated = new Date("2026-12-22T10:30:00Z");
  const { result: figures, seen } = await run(
    (peer, frame) => peer.send({
      case: "getAccount",
      value: create(pb.GetAccountResponseSchema, {
        balance: 250000, buyingPower: 180000, lastUpdated: timestampFromDate(updated),
        positions: [{ symbol: "OGDC", quantity: 500n, avgPrice: 110.25, marketValue: 57500, marketPrice: 115 }],
      }),
    }, frame.requestId),
    (client) => client.getAccount(),
  );
  assert.deepEqual([figures.balance, figures.buyingPower], [250000, 180000]);
  assert.deepEqual(figures.positions, [new stockintel.Position("OGDC", 500, 110.25, 57500)]);
  assert.deepEqual(figures.lastUpdated, updated);
  const sent = seen[0].command.value as pb.GetAccountRequest;
  assert.deepEqual([sent.brokerCode, sent.clientCode], ["SB01", "C1001"]);
});

for (const [why, rid] of [["no request id", ""], ["a request id this program never sent", "taken-over-1"]]) {
  test(`ac18 order placed elsewhere (${why}) shows updates marked outside and not mixed in`, async () => {
    const { result } = await run(
      (peer, frame) => {
        peer.send(PLACE_ACK, frame.requestId);
        peer.send(execution(pb.OrderStatus.QUEUED, { symbol: "PPL", brokerOrderId: "APP1" }), rid);
        peer.send(execution(pb.OrderStatus.FILLED, { quantityExecuted: 50 }), frame.requestId);
      },
      async (client) => {
        const mine = [];
        for await (const u of (await client.placeOrder("OGDC", "buy", 50, { price: 100, ...PIN })).updates()) mine.push([u.symbol, u.outside]);
        return { mine, outside: (await outsideSoFar(client))[0] };
      },
    );
    assert.deepEqual(result.mine, [["OGDC", false]]);
    const o = result.outside;
    assert.deepEqual([o.symbol, o.status, o.brokerOrderId, o.outside], ["PPL", "queued", "APP1", true]);
  });
}

test("ac18 outside updates end when the program closes", async () => {
  const server = await fakeCapri(serving(() => {}));
  try {
    const client = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
    const waiting = Array.fromAsync(client.outsideUpdates());
    client.close();
    assert.deepEqual(await waiting, []);
    assert.deepEqual(await Array.fromAsync(client.outsideUpdates()), []);
  } finally {
    server.close();
  }
});

test("ac18 outside updates throw connection lost when the connection drops", async () => {
  const server = await fakeCapri(serving(() => {}));
  const client = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
  const waiting = Array.fromAsync(client.outsideUpdates());
  server.close();
  await assert.rejects(waiting, stockintel.ConnectionLost);
});

for (const [name, call] of [
  ["cancel", (c: stockintel.Client) => c.cancelOrder(listed({ brokerOrderId: "B1" }), PIN)],
  ["list", (c: stockintel.Client) => c.listOrders()],
  ["account", (c: stockintel.Client) => c.getAccount()],
] as const) {
  test(`ac35 ${name} with several accounts and none named sends nothing`, async () => {
    const handler = serving(() => {}, [ACCOUNT, ACCOUNT_2]);
    const server = await fakeCapri(handler);
    try {
      const client = await stockintel.connect(LIVE_KEY, { url: server.url, quiet: true });
      await assert.rejects((call as (c: stockintel.Client) => Promise<unknown>)(client), stockintel.ChooseAccount);
      await new Promise((resolve) => setTimeout(resolve, 50));
      client.close();
      assert.deepEqual(handler.seen, []);
    } finally {
      server.close();
    }
  });
}

test("ac35 named account is used for cancel, list and account", async () => {
  const respond: Respond = (peer, frame) => {
    if (frame.command.case === "listOrders") peer.send({ case: "listOrders", value: create(pb.ListOrdersResponseSchema) }, frame.requestId);
    else if (frame.command.case === "getAccount") peer.send({ case: "getAccount", value: create(pb.GetAccountResponseSchema) }, frame.requestId);
    else peer.send(CANCEL_ACK, frame.requestId);
  };
  const { result: figures, seen } = await run(respond, async (client) => {
    await client.cancelOrder(listed({ brokerOrderId: "B1" }), PIN);
    await client.listOrders();
    return client.getAccount();
  }, { account: "C2002" });
  assert.equal(figures.lastUpdated, null);
  assert.deepEqual(seen.map((f) => (f.command.value as { clientCode: string }).clientCode), ["C2002", "C2002", "C2002", "C2002"]);
});
