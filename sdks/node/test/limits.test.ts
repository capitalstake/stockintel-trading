import assert from "node:assert/strict";
import { test } from "node:test";
import { create } from "@bufbuild/protobuf";
import * as stockintel from "../dist/index.js";
import { apiError, nextQuotaDay } from "../dist/errors.js";
import { ACK, answerHandler, error, fakeCapri, pb, place, QUOTAS, SANDBOX_KEY, welcome } from "./fakeCapri.ts";

const serverError = (code: pb.ErrorCode, reason: string, ms?: number) => create(pb.ErrorSchema, error(code, reason, ms).value);

test("ac19 order rate limit names the limit and when to retry", async () => {
  const { raised } = await place(answerHandler([error(pb.ErrorCode.RATE_LIMITED, "order_rate_exceeded", 1200)]));
  assert.ok(raised instanceof stockintel.LimitReached);
  assert.equal(raised.retryAfter, 1.2);
  assert.equal(raised.message, "Order action limit reached: at most 5 order actions per second. Try again in 1.2 seconds.");
});

test("ac19 request limit names the plan limit and when to retry", () => {
  const err = apiError(serverError(pb.ErrorCode.RATE_LIMITED, "api_rate_exceeded", 30000), QUOTAS);
  assert.ok(err instanceof stockintel.LimitReached);
  assert.equal(err.retryAfter, 30);
  assert.equal(err.message, "Request limit reached: your plan allows 60 requests per minute. Try again in 30 seconds.");
});

test("ac19 no retry time says try again shortly", () => {
  const err = apiError(serverError(pb.ErrorCode.RATE_LIMITED, "order_rate_exceeded"));
  assert.equal(err.message, "Order action limit reached: at most 5 order actions per second. Try again shortly.");
  assert.equal((err as stockintel.LimitReached).retryAfter, null);
});

test("ac20 next trading day is midnight Karachi on a fixed clock", () => {
  // 19:00 UTC is already 00:00 the next day in Karachi (UTC+5).
  assert.equal(nextQuotaDay(new Date("2026-12-21T18:59:00Z")).toISOString(), "2026-12-21T19:00:00.000Z");
  assert.equal(nextQuotaDay(new Date("2026-12-21T20:00:00Z")).toISOString(), "2026-12-22T19:00:00.000Z");
});

test("ac20 daily order limit says orders resume the next trading day", () => {
  const now = new Date("2026-12-21T23:30:00+05:00");
  const err = apiError(serverError(pb.ErrorCode.QUOTA_EXCEEDED, "daily_order_quota_exceeded", 1_800_000), QUOTAS, "", now);
  assert.ok(err instanceof stockintel.LimitReached);
  assert.equal(err.retryAfter, 1800);
  assert.equal(
    err.message,
    "Daily order limit reached: your plan allows 100 orders a day. The limit resets at midnight " +
      "Pakistan time (Tue 22 Dec 2026), so orders can be placed again from the next trading day.",
  );
});

test("ac20 daily symbol limit names the limit", () => {
  const err = apiError(serverError(pb.ErrorCode.QUOTA_EXCEEDED, "daily_symbol_quota_exceeded"), QUOTAS, "", new Date("2026-09-01T10:00:00Z"));
  assert.ok(err.message.startsWith("Daily limit of different stocks reached: your plan allows unlimited a day."));
  assert.ok(err.message.includes("(Wed 02 Sep 2026)"), err.message);
  assert.ok(err.message.includes("orders can be placed again from the next trading day"));
});

test("ac20 every later order that day is refused the same way", async () => {
  const quota = error(pb.ErrorCode.QUOTA_EXCEEDED, "daily_order_quota_exceeded");
  const server = await fakeCapri(async (peer) => {
    peer.send({ case: "welcome", value: welcome() });
    for (let i = 0; i < 2; i++) peer.send(quota, (await peer.receive()).requestId);
  });
  try {
    const client = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
    const messages = [];
    for (const symbol of ["OGDC", "PPL"]) {
      const raised = await client.placeOrder(symbol, "buy", 10, { price: 100, pin: "1234" }).catch((e) => e);
      assert.ok(raised instanceof stockintel.LimitReached);
      messages.push(raised.message);
    }
    client.close();
    assert.equal(messages[0], messages[1]);
    assert.ok(messages[0].startsWith("Daily order limit reached"));
  } finally {
    server.close();
  }
});

test("ac21 GTC limit says a place frees up, with no retry time", async () => {
  const handler = answerHandler([error(pb.ErrorCode.QUOTA_EXCEEDED, "gtc_order_limit_reached", 5000)]);
  const { raised } = await place(handler, { gtc: true });
  assert.equal((handler.seen[0].command.value as pb.PlaceOrderRequest).timeInForce, pb.TimeInForce.GTC);
  assert.ok(raised instanceof stockintel.LimitReached);
  assert.equal(raised.retryAfter, null);
  assert.equal(
    raised.message,
    "Limit of active good-till-cancelled orders reached (10 per account). " +
      "A place frees up when one of your good-till-cancelled orders ends.",
  );
});

test("ac21 GTC limit after ack ends the order with the same message", async () => {
  const { order } = await place(answerHandler([ACK, error(pb.ErrorCode.QUOTA_EXCEEDED, "gtc_order_limit_reached")]), { gtc: true });
  const updates = [];
  for await (const u of order!.updates()) updates.push(u);
  assert.equal(updates.at(-1)!.status, "rejected");
  assert.ok(updates.at(-1)!.message.startsWith("Limit of active good-till-cancelled orders reached"));
});

test("ac22 order type not in plan names the type and lists allowed types", async () => {
  const { raised } = await place(answerHandler([error(pb.ErrorCode.PERMISSION_DENIED, "order_type_not_entitled")]), { type: "stop loss" });
  assert.equal(raised?.message, "Your plan doesn't include stop loss orders. It allows: market, limit, GTC.");
});

test("ac22 GTC not in plan lists allowed types", () => {
  const noGtc = create(pb.QuotasSchema, { orderTypes: [pb.OrderType.LIMIT] });
  const err = apiError(serverError(pb.ErrorCode.PERMISSION_DENIED, "time_in_force_not_entitled"), noGtc);
  assert.equal(err.message, "Your plan doesn't include GTC (good-till-cancelled) orders. Allowed: limit.");
  const notYet = apiError(serverError(pb.ErrorCode.PERMISSION_DENIED, "gtc_not_whitelisted"), noGtc);
  assert.equal(notYet.message, "This account doesn't yet include GTC (good-till-cancelled) orders. Allowed: limit.");
});
