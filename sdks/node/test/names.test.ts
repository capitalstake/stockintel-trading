// Every Node name on the shared list (sdks/api-names.txt) exists on this package.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as stockintel from "../dist/index.js";
import { statusName } from "../dist/orders.js";
import { pb } from "./fakeCapri.ts";

const ROWS = readFileSync(new URL("../../api-names.txt", import.meta.url), "utf8")
  .split("\n")
  .filter((line) => line.trim() && !line.startsWith("#"))
  .map((line) => line.split("|").map((part) => part.trim()));

// Fields set in constructors are only visible on an instance.
const SAMPLES: Record<string, object> = {
  Client: new stockintel.Client("si_sb_test"),
  Order: new stockintel.Order("request"),
  Update: new stockintel.Update("submitted", 0, 0, ""),
  ApiError: new stockintel.ApiError("code", "reason", "message"),
  LimitReached: new stockintel.LimitReached("code", "reason", "message", null),
  CodeRequired: new stockintel.CodeRequired("message", null as any),
  ConnectionLost: new stockintel.ConnectionLost("why"),
  ChooseAccount: new stockintel.ChooseAccount([]),
  OrderInfo: new stockintel.OrderInfo("", "", 0, 0, 0, "", "", false, "", "", ""),
  AccountFigures: new stockintel.AccountFigures(0, 0, [], null),
  Position: new stockintel.Position("", 0, 0, 0),
};

function resolve(dotted: string): any {
  const [owner, member] = dotted.split(".");
  const target = (stockintel as any)[owner];
  return member === undefined ? target : target?.prototype?.[member];
}

test("every row has four columns", () => {
  assert.ok(ROWS.length && ROWS.every((row) => row.length === 4 && row.every(Boolean)));
});

for (const [kind, neutral, , node] of ROWS) {
  if (kind === "status") continue;
  const name = `${kind} ${neutral}: ${node}`;
  test(name, () => {
    if (kind === "function") assert.equal(typeof resolve(node), "function");
    if (kind === "option") {
      const [fn, option] = node.split(":");
      const source = resolve(fn).toString();
      const params = source.slice(source.indexOf("("), source.indexOf(")") + 1);
      assert.match(params, new RegExp(`[{,]\\s*${option}\\b`), params);
    }
    if (kind === "error") {
      const cls = resolve(node);
      assert.ok(cls === stockintel.StockIntelError || cls?.prototype instanceof stockintel.StockIntelError);
    }
    if (kind === "field") {
      const [owner, attr] = node.split(".");
      const cls = (stockintel as any)[owner];
      assert.ok(attr in (SAMPLES[owner] ?? {}) || attr in (cls?.prototype ?? {}), node);
    }
  });
}

test("statuses match the package", () => {
  const listed = new Set(ROWS.filter((r) => r[0] === "status").map((r) => r[3]));
  const produced = new Set(Object.values(pb.OrderStatus).filter((v) => typeof v === "number").map((v) => statusName(v as number)));
  assert.deepEqual(produced, listed);
  assert.ok(ROWS.filter((r) => r[0] === "status").every((r) => r[2] === r[3]));
});
