import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { create } from "@bufbuild/protobuf";
import * as stockintel from "../dist/index.js";
import { HEARTBEAT } from "../dist/client.js";
import { KEY_REFUSED } from "../dist/errors.js";
import {
  ACCOUNT, ACK, answerHandler, DIST, error, fakeCapri, pb, Peer, place, QUOTAS, runChild, SANDBOX_KEY, welcome,
} from "./fakeCapri.ts";

const LIVE_KEY = "si_lv_" + SANDBOX_KEY.slice(6);
const ACCOUNT_2 = create(pb.AccountMetaSchema, { brokerCode: "SB02", clientCode: "C2002", status: pb.AccountStatus.ACTIVE });
const CLOSED_ACCOUNT = create(pb.AccountMetaSchema, { brokerCode: "SB03", clientCode: "C3003", status: pb.AccountStatus.UNSPECIFIED });
const PIN = { price: 100, pin: "1234" };

/** A server that refuses every WebSocket upgrade with this status and body; counts attempts. */
async function refusing(status: number, body: string, run: (url: string) => Promise<void>): Promise<number> {
  let attempts = 0;
  const server = createServer((socket) =>
    socket.once("data", () => {
      attempts++;
      socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run(`ws://127.0.0.1:${(server.address() as { port: number }).port}/ws/v1`);
    await new Promise((resolve) => setTimeout(resolve, 100)); // room for a retry, if there were one
    return attempts;
  } finally {
    server.close();
  }
}

for (const [status, body, message] of [
  [401, "unauthorized\n", KEY_REFUSED],
  [403, "not_eligible\n", "This key can't trade: open a brokerage account through StockIntel first."],
  [403, "invalid_plan\n", "This key can't trade: your Trading API plan is not active."],
  [403, "ip_not_allowed\n", "This key can't be used from this computer: its IP address is not on the key's allowed list."],
] as const) {
  test(`ac08 refused key (${status} ${body.trim()}) names the reason and does not retry`, async () => {
    const attempts = await refusing(status, body, async (url) => {
      await assert.rejects(stockintel.connect(SANDBOX_KEY, { url, quiet: true }), (e: any) => {
        assert.ok(e instanceof stockintel.AccessDenied);
        assert.equal(e.message, message);
        return true;
      });
    });
    assert.equal(attempts, 1);
  });
}

test("ac08 server-side failure at connect says unavailable and does not retry", async () => {
  const attempts = await refusing(502, "bad gateway\n", async (url) => {
    await assert.rejects(stockintel.connect(SANDBOX_KEY, { url, quiet: true }), {
      name: "StockIntelError",
      message: "The Trading API is unavailable. Try again later. (HTTP 502)",
    });
  });
  assert.equal(attempts, 1);
});

/** Place an order, let the server drop the connection, and return the message from updates(); checks the next call. */
async function lostWhileFollowing(after: (peer: Peer) => void): Promise<string> {
  const handler = answerHandler([ACK], after);
  const server = await fakeCapri(handler);
  try {
    const client = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
    const order = await client.placeOrder("OGDC", "buy", 1000, PIN);
    const during = await (async () => {
      for await (const _ of order.updates());
    })().catch((e) => e);
    assert.ok(during instanceof stockintel.ConnectionLost, String(during));
    const next = await client.placeOrder("OGDC", "buy", 1000, PIN).catch((e) => e);
    assert.ok(next instanceof stockintel.ConnectionLost);
    assert.equal(next.message, during.message);
    await new Promise((resolve) => setTimeout(resolve, 100)); // room for a reconnect, if there were one
    assert.equal(server.connections, 1); // never reconnected
    assert.deepEqual(handler.seen.map((f) => f.command.case), ["placeOrder"]); // the second order was not sent
    return during.message;
  } finally {
    server.close();
  }
}

test("ac24 missed heartbeat says the connection stopped responding", async () => {
  assert.equal(
    await lostWhileFollowing((peer) => peer.ws.close(1001, "PING_TIMEOUT")),
    "Connection lost: the connection stopped responding. The package does not reconnect on its own. " +
      "Check your orders in StockIntel before connecting again.",
  );
});

test("ac24 server restart says the server is restarting", async () => {
  assert.ok((await lostWhileFollowing((peer) => peer.ws.close(1001, "GOING_AWAY"))).startsWith("Connection lost: the server is restarting."));
});

test("ac24 network drop says the network connection dropped", async () => {
  assert.ok((await lostWhileFollowing((peer) => peer.ws.terminate())).startsWith("Connection lost: the network connection dropped."));
});

for (const [code, why] of [
  [4000, "the Trading API could not read a message from this program"],
  [4001, "the key was refused while the emailed code was being entered"],
  [4004, "this program did not read updates fast enough"],
  [1011, "the server had an internal error"],
] as const) {
  test(`ac24 close code ${code} says why`, async () => {
    assert.ok((await lostWhileFollowing((peer) => peer.ws.close(code, ""))).startsWith(`Connection lost: ${why}.`));
  });
}

test("ac24 server gone silent without closing is reported, and pings keep a quiet connection open", async (t) => {
  const grace = HEARTBEAT.graceMs;
  HEARTBEAT.graceMs = 200;
  t.after(() => (HEARTBEAT.graceMs = grace));
  let pings: NodeJS.Timeout | undefined;
  const server = await fakeCapri((peer) => {
    peer.send({ case: "welcome", value: welcome({ heartbeatIntervalMs: 100 }) });
    pings = setInterval(() => peer.ws.ping(), 100);
  });
  try {
    const client = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
    let lost: any;
    const following = client.outsideUpdates().next().catch((e) => (lost = e));
    await new Promise((resolve) => setTimeout(resolve, 900)); // three times the 300 ms limit
    assert.equal(lost, undefined); // pinged: still connected
    clearInterval(pings);
    await following;
    assert.ok(lost instanceof stockintel.ConnectionLost, String(lost));
    assert.ok(lost.message.startsWith("Connection lost: the network connection dropped."));
    assert.equal(server.connections, 1); // never reconnected
  } finally {
    clearInterval(pings);
    server.close();
  }
});

test("ac23 same key elsewhere stops the first copy and the second keeps working", async () => {
  const peers: Peer[] = [];
  const placed: pb.ClientFrame[] = [];
  const server = await fakeCapri(async (peer) => {
    peers.at(-1)?.ws.close(4002, "SESSION_SUPERSEDED"); // newest wins
    peers.push(peer);
    peer.send({ case: "welcome", value: welcome() });
    const frame = await peer.receive();
    placed.push(frame);
    peer.send(ACK, frame.requestId);
  });
  try {
    const a = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
    const orderA = await a.placeOrder("OGDC", "buy", 1000, PIN);
    const b = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
    await assert.rejects(
      (async () => {
        for await (const _ of orderA.updates());
      })(),
      { name: "ConnectionLost", message: /^Connection lost: this key connected from somewhere else\./ },
    );
    await b.placeOrder("PPL", "buy", 10, PIN);
    await assert.rejects(a.placeOrder("OGDC", "buy", 1000, PIN), { name: "ConnectionLost" });
    b.close();
    assert.equal(server.connections, 2);
    assert.deepEqual(placed.map((f) => (f.command.value as pb.PlaceOrderRequest).symbol), ["OGDC", "PPL"]);
  } finally {
    server.close();
  }
});

for (const [code, reason, start] of [
  [pb.ErrorCode.UNAUTHENTICATED, "invalid_token", "This key was revoked or has expired."],
  [pb.ErrorCode.PERMISSION_DENIED, "invalid_plan", "Your Trading API plan has stopped."],
  [pb.ErrorCode.PERMISSION_DENIED, "not_eligible", "Your Trading API plan has stopped."],
] as const) {
  test(`ac25 ${reason} while connected fails the next order and says to check orders`, async () => {
    const { raised, order } = await place(answerHandler([error(code, reason)]));
    assert.ok(raised instanceof stockintel.AccessDenied);
    assert.equal(order, undefined);
    assert.equal(raised.message, `${start} No order was placed. Orders already placed are not cancelled; check them in StockIntel.`);
  });
}

function accountsHandler(...accounts: pb.AccountMeta[]) {
  const seen: pb.ClientFrame[] = [];
  const handler = async (peer: Peer) => {
    peer.send({ case: "welcome", value: { environment: "live", accounts, quotas: QUOTAS } });
    const frame = await peer.receive();
    seen.push(frame);
    peer.send(ACK, frame.requestId);
  };
  return Object.assign(handler, { seen });
}

test("ac35 one active account is used without asking", async () => {
  const handler = accountsHandler(ACCOUNT, CLOSED_ACCOUNT);
  const server = await fakeCapri(handler);
  try {
    const client = await stockintel.connect(LIVE_KEY, { url: server.url, quiet: true });
    await client.placeOrder("OGDC", "buy", 10, PIN);
    client.close();
    assert.equal(client.account?.clientCode, "C1001");
    assert.equal((handler.seen[0].command.value as pb.PlaceOrderRequest).clientCode, "C1001");
  } finally {
    server.close();
  }
});

test("ac35 several active accounts send nothing and list them", async () => {
  const handler = accountsHandler(ACCOUNT, ACCOUNT_2);
  const server = await fakeCapri(handler);
  try {
    const client = await stockintel.connect(LIVE_KEY, { url: server.url, quiet: true }); // connecting is fine
    const raised = await client.placeOrder("OGDC", "buy", 10, PIN).catch((e) => e);
    assert.throws(() => client.account, stockintel.ChooseAccount);
    await new Promise((resolve) => setTimeout(resolve, 50));
    client.close();
    assert.deepEqual(handler.seen, []);
    assert.ok(raised instanceof stockintel.ChooseAccount);
    assert.equal(
      raised.message,
      'This key has more than one active account. Name one with account="<client code>":\n' +
        "  broker SB01, client code C1001\n" +
        "  broker SB02, client code C2002",
    );
    assert.deepEqual(raised.accounts.map((a: pb.AccountMeta) => a.clientCode), ["C1001", "C2002"]);
  } finally {
    server.close();
  }
});

test("ac35 naming an account by client code uses it", async () => {
  const handler = accountsHandler(ACCOUNT, ACCOUNT_2);
  const server = await fakeCapri(handler);
  try {
    const client = await stockintel.connect(LIVE_KEY, { url: server.url, quiet: true, account: "C2002" });
    await client.placeOrder("OGDC", "buy", 10, PIN);
    client.close();
    assert.equal((handler.seen[0].command.value as pb.PlaceOrderRequest).clientCode, "C2002");
  } finally {
    server.close();
  }
});

test("ac27 key and PIN never shown or logged, and no files written", async () => {
  const pin = "97531";
  const seen: pb.ClientFrame[] = [];
  const server = await fakeCapri(async (peer) => {
    peer.send({ case: "welcome", value: welcome() });
    const first = await peer.receive();
    seen.push(first);
    peer.send(ACK, first.requestId);
    peer.send({ case: "executionEvent", value: { execution: { symbol: "OGDC", status: pb.OrderStatus.REJECTED, message: "NOT_ENOUGH_FUNDS" } } }, first.requestId);
    const second = await peer.receive();
    seen.push(second);
    peer.send(error(pb.ErrorCode.INVALID_PIN), second.requestId);
  });
  const cwd = mkdtempSync(join(tmpdir(), "stockintel-"));
  try {
    const script = `import { inspect } from "node:util";
      import { connect } from ${JSON.stringify(DIST)};
      const client = await connect(${JSON.stringify(SANDBOX_KEY)}, { url: ${JSON.stringify(server.url)} });
      const order = await client.placeOrder("OGDC", "buy", 10, { price: 100, pin: ${JSON.stringify(pin)} });
      for await (const u of order.updates()) console.log(inspect(u), JSON.stringify(u));
      const err = await client.placeOrder("OGDC", "buy", 10, { price: 100, pin: ${JSON.stringify(pin)} }).catch((e) => e);
      console.log(String(err), inspect(err), err.stack, JSON.stringify(err));
      console.log(inspect(order), JSON.stringify(order), inspect(client), String(client), JSON.stringify(client));
      console.error(err);
      client.close();`;
    const { stdout, stderr, code } = await runChild(script, "", {}, cwd);
    assert.equal(code, 0, stderr);
    assert.ok(stdout.includes("Trading PIN is wrong. No order was placed."), stdout);
    const shown = stdout + stderr;
    assert.ok(!shown.includes(pin), shown);
    assert.ok(!shown.includes(SANDBOX_KEY.slice(6)), shown);
    assert.deepEqual(seen.map((f) => (f.command.value as pb.PlaceOrderRequest).pin), [pin, pin]); // sent, never shown
    assert.deepEqual(readdirSync(cwd), []);
  } finally {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("ac26 sandbox and live clients in one program each send to their own connection", async () => {
  const server = (environment: string) => {
    const seen: pb.ClientFrame[] = [];
    const handler = async (peer: Peer) => {
      peer.send({ case: "welcome", value: welcome({ environment }) });
      const frame = await peer.receive();
      seen.push(frame);
      peer.send(ACK, frame.requestId);
      const symbol = (frame.command.value as pb.PlaceOrderRequest).symbol;
      peer.send({ case: "executionEvent", value: { execution: { symbol, status: pb.OrderStatus.FILLED, quantityExecuted: 10 } } }, frame.requestId);
    };
    return Object.assign(handler, { seen });
  };
  const [sandbox, live] = [server("sandbox"), server("live")];
  const [sandboxServer, liveServer] = [await fakeCapri(sandbox), await fakeCapri(live)];
  try {
    const a = await stockintel.connect(SANDBOX_KEY, { url: sandboxServer.url, quiet: true });
    const b = await stockintel.connect(LIVE_KEY, { url: liveServer.url, quiet: true });
    const orderB = await b.placeOrder("PPL", "buy", 10, PIN);
    const orderA = await a.placeOrder("OGDC", "buy", 10, PIN);
    const updates = [];
    for (const o of [orderA, orderB]) updates.push((await Array.fromAsync(o.updates())).map((u) => [u.symbol, u.status]));
    a.close();
    b.close();
    assert.deepEqual([a.environment, b.environment], ["sandbox", "live"]);
    assert.deepEqual(sandbox.seen.map((f) => (f.command.value as pb.PlaceOrderRequest).symbol), ["OGDC"]);
    assert.deepEqual(live.seen.map((f) => (f.command.value as pb.PlaceOrderRequest).symbol), ["PPL"]);
    assert.deepEqual(updates, [[["OGDC", "filled"]], [["PPL", "filled"]]]);
  } finally {
    sandboxServer.close();
    liveServer.close();
  }
});
