// A local stand-in for the Trading API: a ws server speaking binary capri.v1 frames.
// Each test passes a handler(peer) that scripts the conversation with peer.send() and peer.receive().
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { WebSocketServer, type WebSocket } from "ws";
import * as pb from "../dist/gen/capri_pb.js";
import * as stockintel from "../dist/index.js";

export { pb };
export const SANDBOX_KEY = "si_sb_TESTKEY0000secret0000secret00";
export const ACCOUNT = create(pb.AccountMetaSchema, { brokerCode: "SB01", clientCode: "C1001", status: pb.AccountStatus.ACTIVE });
export const QUOTAS = create(pb.QuotasSchema, {
  ordersPerDay: 100,
  apiRequestsPerMinute: 60,
  distinctSymbolsPerDay: -1,
  orderTypes: [pb.OrderType.MARKET, pb.OrderType.LIMIT],
  goodTillCancelled: true,
  gtcActiveOrders: 10,
});

export function welcome(fields: Record<string, unknown> = {}) {
  if (fields.otpRequired) return create(pb.WelcomeSchema, { environment: "sandbox", hasEmail: true, ...fields });
  return create(pb.WelcomeSchema, { environment: "sandbox", accounts: [ACCOUNT], quotas: QUOTAS, ...fields });
}

/** The server side of one connection. */
export class Peer {
  ws: WebSocket;
  #frames: pb.ClientFrame[] = [];
  #waiting: ((frame: pb.ClientFrame) => void)[] = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data: Buffer) => {
      const frame = fromBinary(pb.ClientFrameSchema, data);
      const waiter = this.#waiting.shift();
      if (waiter) waiter(frame);
      else this.#frames.push(frame);
    });
  }

  send(payload: pb.ServerFrame["payload"], requestId = ""): void {
    this.ws.send(toBinary(pb.ServerFrameSchema, create(pb.ServerFrameSchema, { requestId, payload })));
  }

  receive(): Promise<pb.ClientFrame> {
    const frame = this.#frames.shift();
    return frame ? Promise.resolve(frame) : new Promise((resolve) => this.#waiting.push(resolve));
  }
}

export async function fakeCapri(handler: (peer: Peer) => unknown) {
  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has("capri.v1") ? "capri.v1" : false),
  });
  await once(wss, "listening");
  const server = {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/ws/v1`,
    headers: {} as IncomingHttpHeaders,
    connections: 0,
    close() {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
  wss.on("connection", (ws, req) => {
    server.headers = req.headers;
    server.connections++;
    handler(new Peer(ws));
  });
  return server;
}

export const ACK = { case: "placeOrder" as const, value: {} };

/** An Error payload; ms sets RetryInfo. */
export function error(code: pb.ErrorCode, reason = "", ms?: number) {
  return { case: "error" as const, value: { code, reason, ...(ms === undefined ? {} : { retryInfo: { retryAfterMs: ms } }) } };
}

/** Receive one PlaceOrder, send each answer with its request id, then call after(peer).
 * Every client frame, that one and any later, lands in handler.seen. */
export function answerHandler(answers: pb.ServerFrame["payload"][], after?: (peer: Peer) => void) {
  const seen: pb.ClientFrame[] = [];
  const handler = async (peer: Peer) => {
    peer.send({ case: "welcome", value: welcome() });
    const frame = await peer.receive();
    seen.push(frame);
    for (const answer of answers) peer.send(answer, frame.requestId);
    after?.(peer);
    for (;;) seen.push(await peer.receive());
  };
  return Object.assign(handler, { seen });
}

/** Connect, place one order against handler, and return what was thrown or the order. */
export async function place(handler: (peer: Peer) => unknown, options: Partial<stockintel.PlaceOrderOptions> = {}) {
  const server = await fakeCapri(handler);
  try {
    const client = await stockintel.connect(SANDBOX_KEY, { url: server.url, quiet: true });
    try {
      return { order: await client.placeOrder("OGDC", "buy", 1000, { price: 100, pin: "1234", ...options }) };
    } catch (raised) {
      return { raised: raised as stockintel.StockIntelError };
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 50)); // let any frame sent after the answer arrive
      client.close();
    }
  } finally {
    server.close();
  }
}

/** Run an ES module script in a child Node with this stdin; returns its output and exit code. */
export async function runChild(script: string, input: string, env: Record<string, string> = {}, cwd: string | URL = new URL("..", import.meta.url)) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd,
    env: { ...process.env, ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  child.stdin.end(input);
  const [code] = await once(child, "close");
  return { stdout, stderr, code };
}

export const DIST = new URL("../dist/index.js", import.meta.url).href;
