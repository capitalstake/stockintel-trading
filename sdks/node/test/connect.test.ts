import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { inspect } from "node:util";
import { test } from "node:test";
import * as stockintel from "../dist/index.js";
import { DEFAULT_TIMEOUT } from "../dist/client.js";
import { KEY_REFUSED } from "../dist/errors.js";
import { ACCOUNT, DIST, fakeCapri, pb, Peer, QUOTAS, runChild, SANDBOX_KEY, welcome } from "./fakeCapri.ts";

const INVALID_CODE_MESSAGE =
  "That code is wrong or has expired. If you've entered 5 wrong codes, wait 10 minutes, then try again.";
const SUMMARY =
  "Connected to the StockIntel sandbox.\n" +
  "Orders per day: 100\n" +
  "Requests per minute: 60\n" +
  "Different stocks per day: unlimited\n" +
  "Order types: market, limit, GTC\n" +
  "Active GTC orders: 10";

const welcomed = (peer: Peer) => peer.send({ case: "welcome", value: welcome() });

/** Gated Welcome, then answer each SubmitOtp with the next answer: "ok" or an ErrorCode. */
function otpHandler(answers: ("ok" | pb.ErrorCode)[]) {
  return async (peer: Peer) => {
    peer.send({ case: "welcome", value: welcome({ otpRequired: true, otpMessage: "We emailed a code to a***@example.com." }) });
    for (const answer of answers) {
      const frame = await peer.receive();
      assert.equal(frame.command.case, "submitOtp");
      peer.send(
        answer === "ok"
          ? { case: "submitOtp", value: { environment: "sandbox", accounts: [ACCOUNT], quotas: QUOTAS } }
          : { case: "error", value: { code: answer } },
        frame.requestId,
      );
    }
  };
}

/** Connect interactively in a child process with this keyboard input. */
function connectAtKeyboard(url: string, input: string) {
  const script = `import { connect } from ${JSON.stringify(DIST)};
    const client = await connect(${JSON.stringify(SANDBOX_KEY)}, { url: ${JSON.stringify(url)}, interactive: true });
    client.close();`;
  return runChild(script, input);
}

test("ac02 connected shows environment and order limits", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = await fakeCapri(welcomed);
  try {
    const client = await stockintel.connect(SANDBOX_KEY, { url: server.url });
    client.close();
    assert.equal(server.headers.authorization, `Bearer ${SANDBOX_KEY}`);
    assert.equal(server.headers["sec-websocket-protocol"], "capri.v1");
    assert.equal(client.account?.clientCode, "C1001");
    assert.deepEqual(log.mock.calls.map((c) => c.arguments.join(" ")), [SUMMARY]);
  } finally {
    server.close();
  }
});

test("url comes from STOCKINTEL_URL when not passed", async () => {
  const server = await fakeCapri(welcomed);
  process.env.STOCKINTEL_URL = server.url;
  try {
    (await stockintel.connect(SANDBOX_KEY, { quiet: true })).close();
    assert.equal(server.connections, 1);
  } finally {
    delete process.env.STOCKINTEL_URL;
    server.close();
  }
});

test("ac02 live key says live", async () => {
  const server = await fakeCapri(welcomed);
  try {
    const client = await stockintel.connect("si_lv_" + SANDBOX_KEY.slice(6), { url: server.url, quiet: true });
    client.close();
    assert.ok(client.summary().startsWith("Connected to StockIntel live trading.\n"));
  } finally {
    server.close();
  }
});

test("ac03 code asked at keyboard then connected", async () => {
  const server = await fakeCapri(otpHandler(["ok"]));
  try {
    const { stdout, stderr, code } = await connectAtKeyboard(server.url, "12345\n");
    assert.equal(code, 0, stderr);
    assert.equal(stdout, "We emailed a code to a***@example.com.\nEnter the 5-digit code: " + SUMMARY + "\n");
  } finally {
    server.close();
  }
});

test("ac04 no code asked when not required", async () => {
  const server = await fakeCapri(welcomed);
  try {
    const { stdout, stderr, code } = await connectAtKeyboard(server.url, "");
    assert.equal(code, 0, stderr);
    assert.equal(stdout, SUMMARY + "\n");
  } finally {
    server.close();
  }
});

test("ac05 no keyboard throws CodeRequired, then one call passes the code", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = await fakeCapri(otpHandler(["ok"]));
  try {
    const error = await stockintel.connect(SANDBOX_KEY, { url: server.url, interactive: false }).catch((e) => e);
    assert.ok(error instanceof stockintel.CodeRequired);
    assert.equal(error.message, "We emailed a code to a***@example.com.");
    await error.client.submitCode("12345");
    error.client.close();
    assert.equal(error.client.account?.clientCode, "C1001");
    assert.deepEqual(log.mock.calls.map((c) => c.arguments.join(" ")), [SUMMARY]);
  } finally {
    server.close();
  }
});

test("ac06 wrong code shows the message and asks again", async () => {
  const server = await fakeCapri(otpHandler([pb.ErrorCode.INVALID_OTP, "ok"]));
  try {
    const { stdout, stderr, code } = await connectAtKeyboard(server.url, "11111\n12345\n");
    assert.equal(code, 0, stderr);
    const prompt = "Enter the 5-digit code: ";
    assert.equal(stdout, `We emailed a code to a***@example.com.\n${prompt}${INVALID_CODE_MESSAGE}\n${prompt}${SUMMARY}\n`);
  } finally {
    server.close();
  }
});

test("ac06 wrong code without keyboard throws InvalidCode and the session still waits", async () => {
  const server = await fakeCapri(otpHandler([pb.ErrorCode.INVALID_OTP, "ok"]));
  try {
    const { client } = await stockintel.connect(SANDBOX_KEY, { url: server.url, interactive: false, quiet: true }).catch((e) => e);
    await assert.rejects(client.submitCode("11111"), { name: "InvalidCode", message: INVALID_CODE_MESSAGE });
    await client.submitCode("12345");
    client.close();
    assert.ok(client.account);
  } finally {
    server.close();
  }
});

test("ac07 no email on file stops with the settings message", async () => {
  const server = await fakeCapri((peer) => peer.send({ case: "welcome", value: { otpRequired: true, hasEmail: false } }));
  try {
    await assert.rejects(stockintel.connect(SANDBOX_KEY, { url: server.url, interactive: true }), {
      name: "StockIntelError",
      message: "Add an email address in your StockIntel settings, then connect again.",
    });
  } finally {
    server.close();
  }
});

test("ac33 a server that never answers times out without retry", async () => {
  const sockets: Socket[] = [];
  const server = createServer((socket) => sockets.push(socket)); // accepts TCP, never answers the upgrade
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  try {
    const started = Date.now();
    await assert.rejects(stockintel.connect(SANDBOX_KEY, { url: `ws://127.0.0.1:${port}/ws/v1`, timeout: 1 }), {
      name: "ConnectTimeout",
      message: "The Trading API didn't answer. Try again later.",
    });
    assert.ok(Date.now() - started >= 950);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(sockets.length, 1);
  } finally {
    sockets.forEach((s) => s.destroy());
    server.close();
  }
});

test("ac33 default connect timeout is 15 seconds", () => {
  assert.equal(DEFAULT_TIMEOUT, 15);
  assert.match(stockintel.connect.toString(), /timeout = DEFAULT_TIMEOUT/);
});

test("key never appears in inspect, strings, JSON or errors", async () => {
  const secret = SANDBOX_KEY.slice(6);
  const server = await fakeCapri(otpHandler(["ok"]));
  try {
    const error = await stockintel.connect(SANDBOX_KEY, { url: server.url, interactive: false, quiet: true }).catch((e) => e);
    const client = error.client;
    for (const shown of [inspect(client), String(client), JSON.stringify(client), inspect(error), String(error)]) {
      assert.ok(!shown.includes(secret), shown);
    }
    assert.equal(inspect(client), "<stockintel.Client sandbox key=si_sb_…>");
    client.close();
  } finally {
    server.close();
  }

  const refusing = createServer((socket) =>
    socket.once("data", () => socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 13\r\nConnection: close\r\n\r\nUnauthorized\n")),
  );
  refusing.listen(0, "127.0.0.1");
  await once(refusing, "listening");
  try {
    const url = `ws://127.0.0.1:${(refusing.address() as { port: number }).port}/ws/v1`;
    const refused = await stockintel.connect(SANDBOX_KEY, { url }).catch((e) => e);
    assert.ok(refused instanceof stockintel.AccessDenied);
    assert.equal(refused.message, KEY_REFUSED);
    assert.ok(!inspect(refused).includes(secret) && !refused.stack.includes(secret));
  } finally {
    refusing.close();
  }
});
