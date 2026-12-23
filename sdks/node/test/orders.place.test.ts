import assert from "node:assert/strict";
import { test } from "node:test";
import * as stockintel from "../dist/index.js";
import { statusName } from "../dist/orders.js";
import { ACK, answerHandler, error, fakeCapri, pb, Peer, place, SANDBOX_KEY, welcome } from "./fakeCapri.ts";

function execution(status: number, executed: number, remaining: number) {
  return {
    case: "executionEvent" as const,
    value: {
      execution: {
        brokerCode: "SB01", clientCode: "C1001", symbol: "OGDC", market: pb.Market.REG,
        status, quantity: 1000, quantityExecuted: executed, quantityRemaining: remaining,
      },
    },
  };
}

function orderHandler(beforeAck: ReturnType<typeof execution>[], afterAck: ReturnType<typeof execution>[], seen: pb.ClientFrame[]) {
  return async (peer: Peer) => {
    peer.send({ case: "welcome", value: welcome() });
    const frame = await peer.receive();
    seen.push(frame);
    for (const event of beforeAck) peer.send(event, frame.requestId);
    peer.send({ case: "placeOrder", value: {} }, frame.requestId);
    for (const event of afterAck) peer.send(event, frame.requestId);
  };
}

test("ac09 sandbox order shows each update in arrival order ending filled", async () => {
  const seen: pb.ClientFrame[] = [];
  const server = await fakeCapri(orderHandler(
    [execution(pb.OrderStatus.RECEIVED, 0, 0)], // before the ack; remaining 0 on purpose
    [execution(pb.OrderStatus.QUEUED, 0, 1000), execution(pb.OrderStatus.PARTIAL, 400, 600), execution(pb.OrderStatus.FILLED, 1000, 0)],
    seen,
  ));
  try {
    const client = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
    const order = await client.placeOrder("OGDC", "buy", 1000, { price: 100, pin: "1234" });
    const updates = [];
    for await (const update of order.updates()) updates.push([update.status, update.filled]);
    client.close();

    assert.deepEqual(updates, [["submitted", 0], ["queued", 0], ["partially filled", 400], ["filled", 1000]]);
    assert.equal(order.status, "filled");
    assert.equal(order.filled, 1000);
    const command = seen[0].command;
    assert.equal(command.case, "placeOrder");
    const sent = command.value as pb.PlaceOrderRequest;
    assert.deepEqual(
      [sent.brokerCode, sent.clientCode, sent.symbol, sent.quantity, sent.price, sent.pin, sent.side, sent.type, sent.market, sent.timeInForce],
      ["SB01", "C1001", "OGDC", 1000, 100, "1234", pb.OrderSide.BUY, pb.OrderType.LIMIT, pb.Market.REG, pb.TimeInForce.UNSPECIFIED],
    );
    assert.match(seen[0].requestId, /^[0-9a-f-]{36}$/);
  } finally {
    server.close();
  }
});

test("ac11 received with no fill shows submitted, never filled", async () => {
  const server = await fakeCapri(orderHandler([], [execution(pb.OrderStatus.RECEIVED, 0, 0)], []));
  try {
    const client = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
    const order = await client.placeOrder("OGDC", "buy", 1000, { price: 100, pin: "1234" });
    const first = (await order.updates().next()).value!;
    client.close();
    assert.equal(first.status, "submitted");
    assert.equal(first.filled, 0);
    assert.equal(order.status, "submitted");
  } finally {
    server.close();
  }
});

test("ac11 an order shows submitted before any update arrives", () => {
  assert.equal(new stockintel.Order("request").status, "submitted");
});

test("status names for other and unknown values", () => {
  assert.equal(statusName(pb.OrderStatus.CANCELLED), "cancelled");
  assert.equal(statusName(pb.OrderStatus.REJECTED), "rejected");
  assert.equal(statusName(pb.OrderStatus.ERROR), "error");
  assert.equal(statusName(pb.OrderStatus.SCHEDULED), "scheduled");
  assert.equal(statusName(99), "unknown");
});

test("ac10 wrong PIN says trading PIN is wrong and places nothing", async () => {
  const handler = answerHandler([error(pb.ErrorCode.INVALID_PIN)]);
  const { raised, order } = await place(handler);
  assert.equal(raised?.message, "Trading PIN is wrong. No order was placed.");
  assert.equal(order, undefined);
  assert.equal(handler.seen.length, 1);
});

test("ac10 no PIN set says set a trading PIN first", async () => {
  const { raised } = await place(answerHandler([error(pb.ErrorCode.PIN_NOT_SETUP)]));
  assert.equal(raised?.message, "Set a trading PIN in StockIntel first. No order was placed.");
});

test("ac12 error after ack shows the order refused with the reason", async () => {
  const { order } = await place(answerHandler([ACK, error(pb.ErrorCode.INVALID_REQUEST, "insufficient_funds")]));
  const updates = [];
  for await (const u of order!.updates()) updates.push([u.status, u.message]);
  assert.deepEqual(updates, [["rejected", "The order was refused: not enough funds."]]);
  assert.equal(order!.status, "rejected");
});

test("ac12 sandbox one share rejected shows the broker reason in words", async () => {
  const rejected = {
    case: "executionEvent" as const,
    value: { execution: { symbol: "OGDC", status: pb.OrderStatus.REJECTED, quantity: 1, message: "PARTICIPANT_BUSINESS_FORBIDDEN" } },
  };
  const { order } = await place(answerHandler([ACK, rejected]));
  const updates = [];
  for await (const u of order!.updates()) updates.push([u.status, u.message]);
  assert.deepEqual(updates, [["rejected", "The order was refused by the broker: participant business forbidden."]]);
});

test("ac13 upstream unavailable after send never resends", async () => {
  const handler = answerHandler([error(pb.ErrorCode.UPSTREAM_UNAVAILABLE, "no_connectivity")]);
  const { raised } = await place(handler);
  assert.ok(raised instanceof stockintel.OrderNotConfirmed);
  assert.equal(
    raised.message,
    "Couldn't confirm the order: the trading service did not answer. It may or may not have been placed, " +
      "and it was not sent again. Check your orders in StockIntel before trying again.",
  );
  assert.deepEqual(handler.seen.map((f) => f.command.case), ["placeOrder"]);
});

test("ac13 socket closed after send never resends", async () => {
  const handler = answerHandler([], (peer) => peer.ws.close(1011, "INTERNAL"));
  const { raised } = await place(handler);
  assert.ok(raised instanceof stockintel.OrderNotConfirmed);
  assert.match(raised.message, /^Couldn't confirm the order: the server had an internal error\./);
  assert.deepEqual(handler.seen.map((f) => f.command.case), ["placeOrder"]);
});

test("ac32 unknown status mid-stream shows unknown and keeps running", async () => {
  const server = await fakeCapri(orderHandler([], [execution(99, 0, 1000), execution(pb.OrderStatus.FILLED, 1000, 0)], []));
  try {
    const client = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
    const order = await client.placeOrder("OGDC", "buy", 1000, { price: 100, pin: "1234" });
    const statuses = [];
    for await (const u of order.updates()) statuses.push(u.status);
    client.close();
    assert.deepEqual(statuses, ["unknown", "filled"]);
  } finally {
    server.close();
  }
});
