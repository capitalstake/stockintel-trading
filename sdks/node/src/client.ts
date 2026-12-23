// Connection to the StockIntel Trading API.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import WebSocket from "ws";
import * as pb from "./gen/capri_pb.js";
import {
  apiError, ChooseAccount, CodeRequired, connectionLost, ConnectionLost, ConnectTimeout, INVALID_CODE_MESSAGE,
  InvalidCode, LimitReached, refusedAtConnect, StockIntelError, typeNames,
} from "./errors.js";
import {
  AccountFigures, cancelNotConfirmed, cancelRefused, notConfirmed, Order, OrderInfo, refusedUpdate, toUpdate, Update,
  type OrderIds,
} from "./orders.js";

export const DEFAULT_URL = "wss://trading.stockintel.com/ws/v1";
export const DEFAULT_TIMEOUT = 15; // seconds
export const NO_ANSWER = "The Trading API didn't answer. Try again later.";
export const NO_EMAIL = "Add an email address in your StockIntel settings, then connect again.";
export const IN_BROWSER = "The stockintel package runs in Node.js, not in a web browser.";
export const PAGE = 25; // the server's largest ListOrders page
/** @internal How long past the server's ping interval to wait before calling the connection dead. An object so tests can shorten it. */
export const HEARTBEAT = { defaultMs: 30_000, graceMs: 10_000 };
const ENVIRONMENTS: Record<string, string> = { si_sb_: "sandbox", si_lv_: "live" };
const CONNECTED: Record<string, string> = {
  sandbox: "Connected to the StockIntel sandbox.",
  live: "Connected to StockIntel live trading.",
};

type Target = (frame: pb.ServerFrame | ConnectionLost) => void;

export interface ConnectOptions {
  /** The Trading API address. Defaults to the STOCKINTEL_URL environment variable, else the production address. */
  url?: string;
  /** Seconds to wait for the Trading API to answer. Default 15. */
  timeout?: number;
  /** The client code to trade on, needed only when the key has more than one active account. */
  account?: string;
  /** Ask for the code at the keyboard. Defaults to whether stdin is a terminal; when false and a code is needed, throws CodeRequired. */
  interactive?: boolean;
  /** Don't print the connection summary. */
  quiet?: boolean;
}

export interface PlaceOrderOptions {
  price: number;
  pin: string;
  /** "limit" (default), "market", "market to limit" or "stop loss". */
  type?: string;
  market?: string;
  /** Good till cancelled (limit and stop loss orders only). */
  gtc?: boolean;
}

// Browsers can't send the key header, so refuse before touching anything Node-only.
function assertNode(): void {
  const g = globalThis as any;
  if (typeof g.window?.document !== "undefined" || !g.process?.versions?.node) throw new StockIntelError(IN_BROWSER);
}

function enumValue(e: Record<string, string | number>, name: string): number {
  const value = e[name.toUpperCase().replace(/ /g, "_")];
  if (typeof value !== "number") throw new TypeError(`Unknown value: ${JSON.stringify(name)}`);
  return value;
}

/** Connect, ask for the emailed code if the key needs one, and return a ready client. */
export async function connect(
  apiKey: string,
  { url, timeout = DEFAULT_TIMEOUT, account, interactive, quiet = false }: ConnectOptions = {},
): Promise<Client> {
  assertNode();
  const client = new Client(apiKey, { url: url || process.env.STOCKINTEL_URL || DEFAULT_URL, timeout, account, quiet });
  await client._open(interactive ?? Boolean(process.stdin.isTTY));
  return client;
}

/** One connection to the Trading API. Create it with `connect`. */
export class Client {
  readonly environment: string;
  /** The plan's limits, once the session is unlocked. */
  quotas: pb.Quotas | null = null;
  #accounts: pb.AccountMeta[] | null = null; // active accounts, once the session is unlocked
  #key: string;
  #masked: string;
  #url: string;
  #timeout: number;
  #accountName?: string;
  #quiet: boolean;
  #pending = new Map<string, Target>(); // request id -> whoever waits for its frames
  #sent = new Set<string>(); // every request id sent here; an ExecutionEvent with any other id is from outside
  // shortcut: unbounded; events pile up if outsideUpdates() is never read. Cap it if that bites.
  #outside: (Update | ConnectionLost)[] = []; // updates for orders placed elsewhere
  #outsideWake: (() => void)[] = [];
  #ws: WebSocket | null = null;
  #lost: ConnectionLost | null = null; // once the socket has ended
  #closing = false;

  constructor(
    apiKey: string,
    { url = DEFAULT_URL, timeout = DEFAULT_TIMEOUT, account, quiet = false }: Omit<ConnectOptions, "interactive"> = {},
  ) {
    assertNode();
    const prefix = String(apiKey).slice(0, 6);
    if (!Object.hasOwn(ENVIRONMENTS, prefix)) throw new StockIntelError("A Trading API key starts with si_sb_ or si_lv_.");
    this.environment = ENVIRONMENTS[prefix];
    this.#key = apiKey;
    this.#masked = prefix + "…";
    this.#url = url;
    this.#timeout = timeout * 1000;
    this.#accountName = account;
    this.#quiet = quiet;
  }

  toString(): string {
    return `<stockintel.Client ${this.environment} key=${this.#masked}>`;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  toJSON(): object {
    return { environment: this.environment, key: this.#masked };
  }

  /** @internal */
  async _open(interactive: boolean): Promise<void> {
    const welcome = await new Promise<pb.Welcome>((resolve, reject) => {
      const ws = (this.#ws = new WebSocket(this.#url, ["capri.v1"], {
        headers: { Authorization: `Bearer ${this.#key}` },
        perMessageDeflate: false,
      }));
      let welcomed = false;
      let silent: NodeJS.Timeout | undefined; // runs out when the server's pings stop: a network gone without closing
      const fail = (error: Error) => {
        clearTimeout(timer);
        ws.terminate();
        reject(error);
      };
      const timer = setTimeout(() => fail(new ConnectTimeout(NO_ANSWER)), this.#timeout); // single attempt
      ws.on("error", fail); // after the Welcome, "close" follows and tells everyone waiting
      ws.on("unexpected-response", (_req, res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (chunk) => (body += chunk)).on("end", () => fail(refusedAtConnect(res.statusCode ?? 0, body)));
      });
      ws.on("ping", () => silent?.refresh());
      ws.on("message", (data: Buffer, isBinary) => {
        silent?.refresh();
        let frame: pb.ServerFrame | undefined;
        try {
          frame = isBinary ? fromBinary(pb.ServerFrameSchema, data) : undefined;
        } catch {}
        if (welcomed) return frame && this.#route(frame);
        welcomed = true;
        clearTimeout(timer);
        if (frame?.payload.case !== "welcome") return fail(new StockIntelError("The Trading API sent an unexpected first message."));
        const interval = frame.payload.value.heartbeatIntervalMs || HEARTBEAT.defaultMs;
        silent = setTimeout(() => ws.terminate(), interval + HEARTBEAT.graceMs); // "close" follows and reports it
        resolve(frame.payload.value);
      });
      ws.on("close", (code, reason) => {
        clearTimeout(silent);
        // Never reconnect: tell everyone waiting, and every later call, why it ended.
        this.#lost = connectionLost(code, reason.toString(), this.#closing);
        for (const target of [...this.#pending.values()]) target(this.#lost);
        this.#pushOutside(this.#lost);
        if (!welcomed) fail(this.#lost);
      });
    });
    if (welcome.otpRequired && !welcome.hasEmail) {
      this.close();
      throw new StockIntelError(NO_EMAIL);
    }
    if (!welcome.otpRequired) return this.#unlock(welcome);
    if (!interactive) throw new CodeRequired(welcome.otpMessage, this);
    console.log(welcome.otpMessage);
    const { createInterface } = await import("node:readline");
    const rl = createInterface({ input: process.stdin });
    const lines = rl[Symbol.asyncIterator](); // buffers lines typed ahead of the prompt
    try {
      for (;;) {
        process.stdout.write("Enter the 5-digit code: ");
        const line = await lines.next();
        if (line.done) throw new CodeRequired(welcome.otpMessage, this);
        try {
          return await this.submitCode(line.value);
        } catch (e) {
          if (!(e instanceof InvalidCode)) throw e;
          console.log(e.message);
        }
      }
    } finally {
      rl.close();
    }
  }

  #route(frame: pb.ServerFrame): void {
    this.#pending.get(frame.requestId)?.(frame);
    // Empty, or not sent here (e.g. orders inherited after a takeover): placed outside this program.
    if (frame.payload.case === "executionEvent" && !this.#sent.has(frame.requestId)) {
      this.#pushOutside(toUpdate(frame.payload.value.execution ?? ({} as pb.OrderExecution), true));
    }
  }

  #pushOutside(item: Update | ConnectionLost): void {
    this.#outside.push(item);
    for (const wake of this.#outsideWake.splice(0)) wake();
  }

  #send(target: Target, command: pb.ClientFrame["command"], requestId: string = crypto.randomUUID()): string {
    if (this.#lost || this.#ws?.readyState !== WebSocket.OPEN) {
      throw this.#lost ?? connectionLost(1006, "", this.#closing);
    }
    this.#pending.set(requestId, target);
    this.#sent.add(requestId);
    this.#ws.send(toBinary(pb.ClientFrameSchema, create(pb.ClientFrameSchema, { requestId, command })));
    return requestId;
  }

  /** Send one command and return its answer; throws the plain-words error if refused. */
  async #ask(command: pb.ClientFrame["command"]): Promise<pb.ServerFrame> {
    const { promise, resolve } = Promise.withResolvers<pb.ServerFrame | Error>();
    const requestId = this.#send(resolve, command);
    const timer = setTimeout(() => resolve(new ConnectTimeout(NO_ANSWER)), this.#timeout);
    const frame = await promise;
    clearTimeout(timer);
    this.#pending.delete(requestId);
    if (frame instanceof Error) throw frame;
    if (frame.payload.case === "error") {
      if (frame.payload.value.code === pb.ErrorCode.INVALID_OTP) throw new InvalidCode(INVALID_CODE_MESSAGE);
      throw apiError(frame.payload.value, this.quotas);
    }
    return frame;
  }

  /** Send the emailed 5-digit code. Throws InvalidCode if it is wrong or expired. */
  async submitCode(code: string): Promise<void> {
    const frame = await this.#ask({ case: "submitOtp", value: create(pb.SubmitOtpRequestSchema, { code: code.trim() }) });
    this.#unlock(frame.payload.value as pb.SubmitOtpResponse);
  }

  /** Take accounts and quotas from a Welcome or SubmitOtpResponse. */
  #unlock(unlocked: { accounts: pb.AccountMeta[]; quotas?: pb.Quotas }): void {
    this.quotas = unlocked.quotas ?? create(pb.QuotasSchema);
    const active = unlocked.accounts.filter(
      (a) => a.status === pb.AccountStatus.ACTIVE && (!this.#accountName || a.clientCode === this.#accountName),
    );
    if (!active.length) {
      this.close();
      throw new StockIntelError("No active trading account found for this key.");
    }
    this.#accounts = active;
    if (!this.#quiet) console.log(this.summary());
  }

  /** The account orders go to; null until the emailed code is entered.
   * Throws ChooseAccount when the key has several active accounts and none was named. */
  get account(): pb.AccountMeta | null {
    if (this.#accounts && this.#accounts.length > 1) throw new ChooseAccount(this.#accounts);
    return this.#accounts?.[0] ?? null;
  }

  /** Where the client is connected and the plan's order limits. */
  summary(): string {
    const q = this.quotas ?? create(pb.QuotasSchema);
    const n = (value: number) => (value === -1 ? "unlimited" : String(value));
    return [
      CONNECTED[this.environment],
      `Orders per day: ${n(q.ordersPerDay)}`,
      `Requests per minute: ${n(q.apiRequestsPerMinute)}`,
      `Different stocks per day: ${n(q.distinctSymbolsPerDay)}`,
      `Order types: ${typeNames(q).join(", ") || "none"}`,
      `Active GTC orders: ${n(q.gtcActiveOrders)}`,
    ].join("\n");
  }

  /** Place an order and wait for the Trading API to accept it. Never sent twice.
   * side: "buy", "sell", "borrow" or "short sell". Quantity and price must be positive. */
  async placeOrder(
    symbol: string,
    side: string,
    quantity: number,
    { price, pin, type = "limit", market = "REG", gtc = false }: PlaceOrderOptions,
  ): Promise<Order> {
    const account = this.#tradingAccount();
    const order = new Order(crypto.randomUUID(), this.quotas, type);
    this.#send((frame) => order._put(frame), {
      case: "placeOrder",
      value: create(pb.PlaceOrderRequestSchema, {
        brokerCode: account.brokerCode,
        clientCode: account.clientCode,
        market: enumValue(pb.Market, market),
        symbol,
        type: enumValue(pb.OrderType, type),
        side: enumValue(pb.OrderSide, side),
        quantity,
        price,
        pin,
        timeInForce: gtc ? pb.TimeInForce.GTC : pb.TimeInForce.UNSPECIFIED,
      }),
    }, order.requestId);
    let timer: NodeJS.Timeout | undefined;
    const answered = await Promise.race([
      order._acked.then(() => true),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), this.#timeout))),
    ]);
    clearTimeout(timer);
    if (!answered) throw notConfirmed("the Trading API didn't answer in time");
    if (order._error) throw order._error;
    return order;
  }

  #tradingAccount(): pb.AccountMeta {
    const account = this.account;
    if (!account) throw new StockIntelError("Enter the emailed code before trading.");
    return account;
  }

  /** Ask for an order to be cancelled; resolves once the Trading API accepts the cancel. Never sent twice.
   * order: an Order placed here, an OrderInfo from listOrders(), or an Update from outsideUpdates().
   * The outcome arrives as an update: on the order's updates() if it was placed on this connection,
   * else on outsideUpdates(). A refusal after acceptance arrives there too, saying why it was not cancelled. */
  async cancelOrder(order: OrderIds, { pin }: { pin: string }): Promise<void> {
    const account = this.#tradingAccount();
    const ids = [order.brokerOrderId ?? "", order.exchangeOrderId ?? "", order.gtcOrderId ?? ""];
    if (!ids.some(Boolean)) {
      throw new StockIntelError("This order has no order id yet, so it can't be cancelled. Wait for its first update.");
    }
    const mine = order instanceof Order && this.#sent.has(order.requestId) ? order : null;
    const { promise, resolve } = Promise.withResolvers<Error | null>();
    let acked = false;
    this.#send((frame) => {
      if (frame instanceof Error) return resolve(cancelNotConfirmed(frame.why)); // ignored once settled
      if (frame.payload.case === "cancelOrder") {
        acked = true;
        return resolve(null);
      }
      if (frame.payload.case === "executionEvent") { // the outcome, sent on the cancel's own request id
        if (mine) mine._put(frame);
        else this.#pushOutside(toUpdate(frame.payload.value.execution ?? ({} as pb.OrderExecution), true));
        return;
      }
      if (frame.payload.case !== "error") return;
      const refused = cancelRefused(frame.payload.value);
      if (!acked) return resolve(refused);
      if (mine) mine._cancelRefused(refused.message);
      else this.#pushOutside(refusedUpdate(order, refused.message));
    }, {
      case: "cancelOrder",
      value: create(pb.CancelOrderRequestSchema, {
        brokerCode: account.brokerCode, clientCode: account.clientCode, pin,
        brokerOrderId: ids[0], exchangeOrderId: ids[1], gtcOrderId: ids[2],
      }),
    });
    let timer: NodeJS.Timeout | undefined;
    const failed = await Promise.race([
      promise,
      new Promise<Error>((res) => (timer = setTimeout(() => res(cancelNotConfirmed("the Trading API didn't answer in time")), this.#timeout))),
    ]);
    clearTimeout(timer);
    if (failed) throw failed;
  }

  /** Every order on the account, fetching every page: orders sent to the exchange, then
   * good-till-cancelled orders (gtc true, with their own statuses such as "scheduled"). */
  async listOrders(): Promise<OrderInfo[]> {
    const account = this.#tradingAccount();
    const orders: OrderInfo[] = [];
    let first = true;
    for (const gtc of [false, true]) {
      for (let offset = 0; ;) {
        let page: pb.ListOrdersResponse;
        try {
          page = (await this.#ask({
            case: "listOrders",
            value: create(pb.ListOrdersRequestSchema, {
              brokerCode: account.brokerCode, clientCode: account.clientCode, offset, count: PAGE, gtc,
            }),
          })).payload.value as pb.ListOrdersResponse;
        } catch (e) {
          // Each page counts against requests per minute: later pages wait so a long list completes.
          if (first || !(e instanceof LimitReached) || e.reason !== "api_rate_exceeded") throw e;
          await new Promise((res) => setTimeout(res, (e.retryAfter ?? 1) * 1000)); // no wait given: 1 s, as in Python
          continue;
        }
        first = false;
        orders.push(...page.orders.map((o) => OrderInfo.fromPb(o, gtc)));
        offset += page.orders.length;
        if (!page.orders.length || offset >= page.total) break;
      }
    }
    return orders;
  }

  /** Balance, buying power, positions and when the figures were last updated. */
  async getAccount(): Promise<AccountFigures> {
    const account = this.#tradingAccount();
    const frame = await this.#ask({
      case: "getAccount",
      value: create(pb.GetAccountRequestSchema, { brokerCode: account.brokerCode, clientCode: account.clientCode }),
    });
    return AccountFigures.fromPb(frame.payload.value as pb.GetAccountResponse);
  }

  /** Updates for orders placed outside this program (e.g. in the StockIntel app), each with outside
   * true, in arrival order. Ends when this program closes the connection; throws ConnectionLost if it drops. */
  async *outsideUpdates(): AsyncGenerator<Update> {
    for (;;) {
      while (!this.#outside.length) await new Promise<void>((res) => this.#outsideWake.push(res));
      const item = this.#outside[0];
      if (item instanceof Error) {
        if (this.#closing) return; // left queued so later calls end the same way
        throw item;
      }
      yield this.#outside.shift() as Update;
    }
  }

  close(): void {
    this.#closing = true;
    this.#ws?.close();
  }
}
