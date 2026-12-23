// Errors raised by the stockintel package, and the plain-words message for each refusal.
import * as pb from "./gen/capri_pb.js";
import type { Client } from "./client.js";

export const INVALID_CODE_MESSAGE =
  "That code is wrong or has expired. If you've entered 5 wrong codes, wait 10 minutes, then try again.";
export const CHECK_ORDERS = "Orders already placed are not cancelled; check them in StockIntel.";
const QUOTA_DAY = "Asia/Karachi"; // the server's daily quotas turn over at midnight here

/** Base class for every error this package throws. */
export class StockIntelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The Trading API did not answer in time. */
export class ConnectTimeout extends StockIntelError {}

/** The key needs the emailed 5-digit code and no one is at the keyboard.
 * Pass the code with `await err.client.submitCode("12345")`. */
export class CodeRequired extends StockIntelError {
  constructor(message: string, readonly client: Client) {
    super(message);
  }
}

/** The code was wrong or expired. The session is still waiting for a code. */
export class InvalidCode extends StockIntelError {}

/** The Trading API refused a command. */
export class ApiError extends StockIntelError {
  constructor(readonly code: string, readonly reason: string, message: string) {
    super(message || reason || code);
  }
}

/** The key may not be used: refused at connect, revoked, or the plan stopped. Don't retry. */
export class AccessDenied extends ApiError {}

/** A plan or rate limit was reached. retryAfter: seconds to wait, or null when waiting won't help. */
export class LimitReached extends ApiError {
  constructor(code: string, reason: string, message: string, readonly retryAfter: number | null) {
    super(code, reason, message);
  }
}

/** An order was sent but no definite answer came back. It may or may not have been placed. */
export class OrderNotConfirmed extends StockIntelError {}

/** The connection ended. The package never reconnects on its own. why: the cause in plain words. */
export class ConnectionLost extends StockIntelError {
  constructor(readonly why: string) {
    super(
      `Connection lost: ${why}. The package does not reconnect on its own. ` +
        "Check your orders in StockIntel before connecting again.",
    );
  }
}

/** The key has more than one active account and none was named with `account`. */
export class ChooseAccount extends StockIntelError {
  readonly accounts: pb.AccountMeta[];
  constructor(accounts: pb.AccountMeta[]) {
    const lines = accounts.map((a) => `  broker ${a.brokerCode}, client code ${a.clientCode}`);
    super(`This key has more than one active account. Name one with account="<client code>":\n${lines.join("\n")}`);
    this.accounts = [...accounts];
  }
}

// HTTP refusal of the WebSocket upgrade: 401 has a generic body, 403 names the verdict.
const HTTP: Record<string, string> = {
  not_eligible: "This key can't trade: open a brokerage account through StockIntel first.",
  invalid_plan: "This key can't trade: your Trading API plan is not active.",
  ip_not_allowed: "This key can't be used from this computer: its IP address is not on the key's allowed list.",
};
export const KEY_REFUSED = "The key was refused: it is wrong, expired or revoked. Check your key in StockIntel.";

const CLOSES: Record<number, string> = {
  4000: "the Trading API could not read a message from this program",
  4001: "the key was refused while the emailed code was being entered",
  4002: "this key connected from somewhere else",
  4004: "this program did not read updates fast enough",
  1011: "the server had an internal error",
};
const CLOSE_REASONS: Record<string, string> = {
  PING_TIMEOUT: "the connection stopped responding",
  GOING_AWAY: "the server is restarting",
};

/** The upgrade was refused. Never retried; each verdict is final. */
export function refusedAtConnect(status: number, body: string): StockIntelError {
  if (status === 401) return new AccessDenied("HTTP_401", "unauthorized", KEY_REFUSED);
  const reason = body.trim();
  if (status === 403 && Object.hasOwn(HTTP, reason)) return new AccessDenied("HTTP_403", reason, HTTP[reason]);
  if (status >= 500) return new StockIntelError(`The Trading API is unavailable. Try again later. (HTTP ${status})`);
  return new StockIntelError(`The Trading API refused the connection (HTTP ${status}).`);
}

/** Why the socket ended, from the server's close code (1006: no close frame, the network dropped). */
export function connectionLost(code: number, reason: string, closedByUs: boolean): ConnectionLost {
  if (closedByUs) return new ConnectionLost("this program closed the connection");
  if (code === 1006) return new ConnectionLost("the network connection dropped");
  return new ConnectionLost(CLOSE_REASONS[reason] ?? CLOSES[code] ?? "the server closed the connection");
}

export function typeNames(quotas: pb.Quotas): string[] {
  const names = quotas.orderTypes.filter((t) => pb.OrderType[t] !== undefined).map((t) => pb.OrderType[t].replace(/_/g, " ").toLowerCase());
  return quotas.goodTillCancelled ? [...names, "GTC"] : names;
}

// Why a cancel was refused, by the server's reason or error code.
const NOT_CANCELLED: Record<string, string> = {
  order_not_found: "no open order with that id was found: it may have already finished",
  gtc_not_cancellable: "this good-till-cancelled order has already ended",
  gtc_cancel_unavailable:
    "this good-till-cancelled order is at the exchange and can't be cancelled right now. Try again later",
  execution_error: "the broker refused the cancel",
  INVALID_PIN: "the trading PIN is wrong",
  PIN_NOT_SETUP: "no trading PIN is set. Set one in StockIntel first",
};

const REFUSED: Record<string, string> = {
  insufficient_funds: "not enough funds",
  market_closed: "the market is closed",
};

// Karachi wall-clock parts of an instant, e.g. weekday "Tue", day "22", month "12" (or "Dec" with month: "short").
function karachi(date: Date, month: "2-digit" | "short" = "2-digit"): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: QUOTA_DAY, hourCycle: "h23", weekday: "short", day: "2-digit", month, year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(date);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

/** Midnight Pakistan time after now: when the daily order quotas turn over. */
export function nextQuotaDay(now: Date = new Date()): Date {
  const p = karachi(now);
  const offset = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - (now.getTime() - now.getUTCMilliseconds());
  return new Date(Date.UTC(+p.year, +p.month - 1, +p.day + 1) - offset);
}

/** The one map from a server Error to a plain-words error. cancelling: the Error answers a cancel. */
export function apiError(err: pb.Error, quotas: pb.Quotas | null = null, orderType = "", now?: Date, cancelling = false): ApiError {
  const code = pb.ErrorCode[err.code] ?? String(err.code);
  const reason = err.reason;
  const wait = err.retryInfo ? err.retryInfo.retryAfterMs / 1000 : null;
  const limited = (message: string, retryAfter = wait) => new LimitReached(code, reason, message, retryAfter);
  const n = (field: "apiRequestsPerMinute" | "ordersPerDay" | "distinctSymbolsPerDay" | "gtcActiveOrders") => {
    const value = quotas?.[field] ?? 0;
    return value === -1 ? "unlimited" : String(value);
  };
  const allowed = quotas ? typeNames(quotas).join(", ") || "none" : "unknown";
  // shortcut: like Python's :g for waits under 1e6 seconds (11 days); longer waits print without an exponent.
  const retry = wait !== null ? `Try again in ${Number(wait.toPrecision(6))} seconds.` : "Try again shortly.";
  const day = karachi(nextQuotaDay(now), "short");
  const tomorrow =
    `The limit resets at midnight Pakistan time (${day.weekday} ${day.day} ${day.month} ${day.year}), ` +
    "so orders can be placed again from the next trading day.";
  const why = cancelling && (NOT_CANCELLED[Object.hasOwn(NOT_CANCELLED, reason) ? reason : code]);
  if (why) return new ApiError(code, reason, `The order was not cancelled because ${why}.`);
  if (code === "INVALID_PIN") return new ApiError(code, reason, "Trading PIN is wrong. No order was placed.");
  if (code === "PIN_NOT_SETUP") return new ApiError(code, reason, "Set a trading PIN in StockIntel first. No order was placed.");
  if (reason === "order_rate_exceeded") return limited(`Order action limit reached: at most 5 order actions per second. ${retry}`);
  if (reason === "api_rate_exceeded") {
    return limited(`Request limit reached: your plan allows ${n("apiRequestsPerMinute")} requests per minute. ${retry}`);
  }
  if (reason === "daily_order_quota_exceeded") {
    return limited(`Daily order limit reached: your plan allows ${n("ordersPerDay")} orders a day. ${tomorrow}`);
  }
  if (reason === "daily_symbol_quota_exceeded") {
    return limited(`Daily limit of different stocks reached: your plan allows ${n("distinctSymbolsPerDay")} a day. ${tomorrow}`);
  }
  if (reason === "gtc_order_limit_reached") {
    return limited(
      `Limit of active good-till-cancelled orders reached (${n("gtcActiveOrders")} per account). ` +
        "A place frees up when one of your good-till-cancelled orders ends.",
      null,
    );
  }
  if (reason === "order_type_not_entitled") {
    return new ApiError(code, reason, `Your plan doesn't include ${orderType} orders. It allows: ${allowed}.`);
  }
  if (reason === "time_in_force_not_entitled" || reason === "gtc_not_whitelisted") {
    const who = reason === "time_in_force_not_entitled" ? "Your plan doesn't" : "This account doesn't yet";
    return new ApiError(code, reason, `${who} include GTC (good-till-cancelled) orders. Allowed: ${allowed}.`);
  }
  if (reason === "invalid_token" || code === "UNAUTHENTICATED") {
    return new AccessDenied(code, reason, `This key was revoked or has expired. No order was placed. ${CHECK_ORDERS}`);
  }
  if (reason === "invalid_plan" || reason === "not_eligible") {
    return new AccessDenied(code, reason, `Your Trading API plan has stopped. No order was placed. ${CHECK_ORDERS}`);
  }
  if (Object.hasOwn(REFUSED, reason)) return new ApiError(code, reason, `The order was refused: ${REFUSED[reason]}.`);
  if (code === "UPSTREAM_UNAVAILABLE") {
    return new ApiError(code, reason, "StockIntel's trading service is unavailable. Try again later.");
  }
  return new ApiError(code, reason, err.message || reason.replace(/_/g, " ") || code);
}
