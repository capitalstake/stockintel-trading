// Orders and their updates.
import { timestampDate } from "@bufbuild/protobuf/wkt";
import * as pb from "./gen/capri_pb.js";
import { apiError, OrderNotConfirmed } from "./errors.js";

// The server never sends SUBMITTED; RECEIVED means it has the order, nothing filled yet.
const NAMES: Partial<Record<pb.OrderStatus, string>> = {
  [pb.OrderStatus.SUBMITTED]: "submitted",
  [pb.OrderStatus.RECEIVED]: "submitted",
  [pb.OrderStatus.PARTIAL]: "partially filled",
  [pb.OrderStatus.UNSPECIFIED]: "unknown",
};
const FINAL = new Set(["filled", "cancelled", "rejected", "error", "terminated", "expired"]);

export function statusName(value: number): string {
  return NAMES[value as pb.OrderStatus] ?? pb.OrderStatus[value]?.toLowerCase() ?? "unknown";
}

/** @internal Never resent: an order with no definite answer may still have been placed. */
export function notConfirmed(why: string): OrderNotConfirmed {
  return new OrderNotConfirmed(
    `Couldn't confirm the order: ${why}. It may or may not have been placed, and it was not ` +
      "sent again. Check your orders in StockIntel before trying again.",
  );
}

/** @internal Never resent, like an order: the first cancel may still go through. */
export function cancelNotConfirmed(why: string): OrderNotConfirmed {
  return new OrderNotConfirmed(
    `Couldn't confirm the cancel: ${why}. The order may or may not have been cancelled, and the cancel ` +
      "was not sent again. Check your orders in StockIntel before trying again.",
  );
}

// "SHORT_SELL" -> "short sell"
function enumName(e: Record<number, string>, value: number): string {
  return e[value]?.replace(/_/g, " ").toLowerCase() ?? "unknown";
}

/** One change to an order. outside: the order was placed outside this program. */
export class Update {
  constructor(
    readonly status: string,
    readonly filled: number,
    readonly remaining: number,
    readonly message: string,
    readonly symbol = "",
    readonly brokerOrderId = "",
    readonly exchangeOrderId = "",
    readonly gtcOrderId = "",
    readonly outside = false,
  ) {}
}

/** The broker's reject text as a sentence; codes like NOT_ENOUGH_FUNDS become words. */
export function refusal(text: string): string {
  if ((text !== text.toLowerCase() && text === text.toUpperCase()) || text.includes("_")) text = text.replace(/_/g, " ").toLowerCase();
  return text ? `The order was refused by the broker: ${text.replace(/\.+$/, "")}.` : "The order was refused by the broker.";
}

/** @internal */
export function toUpdate(ex: pb.OrderExecution, outside = false): Update {
  const status = statusName(ex.status);
  const message = status === "rejected" || status === "error" ? refusal(ex.message) : ex.message;
  return new Update(status, ex.quantityExecuted, ex.quantityRemaining, message,
    ex.symbol, ex.brokerOrderId, ex.exchangeOrderId, ex.gtcOrderId, outside);
}

/** One order from `client.listOrders()`. gtc: a good-till-cancelled order (its own status names). */
export class OrderInfo {
  constructor(
    readonly symbol: string,
    readonly side: string,
    readonly quantity: number,
    readonly price: number,
    readonly filled: number,
    readonly status: string,
    readonly type: string,
    readonly gtc: boolean,
    readonly brokerOrderId: string,
    readonly exchangeOrderId: string,
    readonly gtcOrderId: string,
  ) {}

  /** @internal */
  static fromPb(o: pb.Order, gtc: boolean): OrderInfo {
    return new OrderInfo(o.symbol, enumName(pb.OrderSide, o.side), o.quantity, o.price, o.fills.reduce((sum, f) => sum + f.quantity, 0),
      statusName(o.status), enumName(pb.OrderType, o.type), gtc, o.brokerOrderId, o.exchangeOrderId, o.gtcOrderId);
  }
}

export class Position {
  constructor(readonly symbol: string, readonly quantity: number, readonly averagePrice: number, readonly marketValue: number) {}
}

/** `client.getAccount()`. lastUpdated: when the figures were last refreshed;
 * the server refreshes figures older than 5 minutes. */
export class AccountFigures {
  constructor(readonly balance: number, readonly buyingPower: number, readonly positions: Position[], readonly lastUpdated: Date | null) {}

  /** @internal */
  static fromPb(a: pb.GetAccountResponse): AccountFigures {
    // int64 share counts arrive as bigint; Number keeps them like every other quantity.
    const positions = a.positions.map((p) => new Position(p.symbol, Number(p.quantity), p.avgPrice, p.marketValue));
    return new AccountFigures(a.balance, a.buyingPower, positions, a.lastUpdated ? timestampDate(a.lastUpdated) : null);
  }
}

/** An order placed on this connection. Iterate `updates()` to follow it. */
export class Order {
  status = "submitted";
  filled = 0;
  brokerOrderId = ""; // known once updates arrive
  exchangeOrderId = "";
  gtcOrderId = "";
  /** @internal */ _error: Error | null = null;
  /** @internal Resolves once the Trading API accepts the order, or it fails. */ readonly _acked: Promise<void>;
  #ack: () => void;
  #isAcked = false;
  #last: Update | null = null;
  #queue: (Update | Error)[] = [];
  #wake: (() => void) | null = null;
  #done = false;

  #quotas: pb.Quotas | null;
  #type: string;

  constructor(readonly requestId: string, quotas: pb.Quotas | null = null, type = "") {
    this.#quotas = quotas;
    this.#type = type;
    const { promise, resolve } = Promise.withResolvers<void>();
    this._acked = promise;
    this.#ack = () => { this.#isAcked = true; resolve(); };
  }

  /** @internal Every frame with this request id, or ConnectionLost when the socket ends. */
  _put(frame: pb.ServerFrame | (Error & { why: string })): void {
    if (frame instanceof Error) return this.#fail(this.#isAcked ? frame : notConfirmed(frame.why));
    const { payload } = frame;
    if (payload.case === "executionEvent") {
      const ex = payload.value.execution ?? ({} as pb.OrderExecution);
      const update = toUpdate(ex);
      this.status = update.status;
      this.filled = update.filled;
      this.brokerOrderId = ex.brokerOrderId || this.brokerOrderId;
      this.exchangeOrderId = ex.exchangeOrderId || this.exchangeOrderId;
      this.gtcOrderId = ex.gtcOrderId || this.gtcOrderId;
      this.#push((this.#last = update));
    } else if (payload.case === "placeOrder") {
      this.#ack();
    } else if (payload.case === "error") {
      const error = apiError(payload.value, this.#quotas, this.#type);
      if (error.code === "UPSTREAM_UNAVAILABLE" || error.code === "INTERNAL") {
        this.#fail(notConfirmed("the trading service did not answer"));
      } else if (this.#isAcked) {
        // A refusal after the acknowledgement (e.g. not enough funds) ends the order.
        this.status = "rejected";
        this.#push(new Update("rejected", this.filled, 0, error.message));
      } else {
        this.#fail(error);
      }
    }
  }

  /** @internal A cancel of this order was refused after its ack: the order keeps its status. */
  _cancelRefused(message: string): void {
    const last = this.#last;
    this.#done = false; // a finished order's updates() shows this one more update when called again
    this.#push(new Update(this.status, this.filled, last?.remaining ?? 0, message, last?.symbol ?? "",
      this.brokerOrderId, this.exchangeOrderId, this.gtcOrderId));
  }

  #fail(error: Error): void {
    this._error = error;
    this.#ack();
    this.#push(error);
  }

  #push(item: Update | Error): void {
    this.#queue.push(item);
    this.#wake?.();
    this.#wake = null;
  }

  /** Each update in arrival order, ending after a final status. */
  async *updates(): AsyncGenerator<Update> {
    while (!this.#done) {
      while (!this.#queue.length) await new Promise<void>((resolve) => (this.#wake = resolve));
      const item = this.#queue.shift()!;
      if (item instanceof Error) {
        this.#done = true;
        throw item;
      }
      this.#done = FINAL.has(item.status);
      yield item;
    }
  }
}

/** Anything with an order id: an Order placed here, an OrderInfo from listOrders(), or an Update. */
export interface OrderIds {
  brokerOrderId?: string;
  exchangeOrderId?: string;
  gtcOrderId?: string;
}

/** @internal The error for a refused cancel. */
export function cancelRefused(err: pb.Error): Error {
  const unanswered = (err.code === pb.ErrorCode.UPSTREAM_UNAVAILABLE || err.code === pb.ErrorCode.INTERNAL) && err.reason !== "execution_error";
  return unanswered ? cancelNotConfirmed("the trading service did not answer") : apiError(err, null, "", undefined, true);
}

/** @internal A late cancel refusal, as an update to an order not placed on this connection; its status stays. */
export function refusedUpdate(o: OrderIds & Partial<OrderInfo & Update>, message: string): Update {
  const filled = o.filled ?? 0;
  return new Update(o.status ?? "unknown", filled, o.remaining ?? Math.max(0, (o.quantity ?? filled) - filled), message,
    o.symbol ?? "", o.brokerOrderId ?? "", o.exchangeOrderId ?? "", o.gtcOrderId ?? "", true);
}
