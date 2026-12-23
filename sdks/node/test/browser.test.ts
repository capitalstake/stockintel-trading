import assert from "node:assert/strict";
import { test } from "node:test";
import * as stockintel from "../dist/index.js";
import { SANDBOX_KEY } from "./fakeCapri.ts";

const IN_BROWSER = "The stockintel package runs in Node.js, not in a web browser.";

test("ac29 used in a web page it stops with the Node.js-only message", async () => {
  const g = globalThis as any;
  g.window = { document: {} };
  try {
    await assert.rejects(stockintel.connect(SANDBOX_KEY, { url: "ws://127.0.0.1:9/ws/v1" }), { name: "StockIntelError", message: IN_BROWSER });
    assert.throws(() => new stockintel.Client(SANDBOX_KEY), { message: IN_BROWSER });
  } finally {
    delete g.window;
  }
});

test("ac29 a runtime without process.versions.node is refused too", async () => {
  const versions = Object.getOwnPropertyDescriptor(process, "versions")!;
  Object.defineProperty(process, "versions", { value: {}, configurable: true });
  try {
    await assert.rejects(stockintel.connect(SANDBOX_KEY), { message: IN_BROWSER });
  } finally {
    Object.defineProperty(process, "versions", versions);
  }
});
