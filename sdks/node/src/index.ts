// Node.js package for the StockIntel Trading API.
export { connect, Client } from "./client.js";
export type { ConnectOptions, PlaceOrderOptions } from "./client.js";
export { AccountFigures, Order, OrderInfo, Position, Update } from "./orders.js";
export type { OrderIds } from "./orders.js";
export {
  StockIntelError, ConnectTimeout, CodeRequired, InvalidCode, ApiError, AccessDenied, LimitReached,
  OrderNotConfirmed, ConnectionLost, ChooseAccount,
} from "./errors.js";
