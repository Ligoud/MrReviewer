import test from "node:test";
import assert from "node:assert/strict";
import { classifyFile, orderFiles } from "../src/review.js";
import { serializeForClient } from "../src/diff.js";

test("classifies business concerns and pushes support files down", () => {
  assert.equal(classifyFile("src/http/routes/orders.ts"), "entrypoint");
  assert.equal(classifyFile("src/domain/services/checkout.ts"), "business");
  assert.equal(classifyFile("src/types/order.ts"), "types");
  assert.equal(classifyFile("config/app.yml"), "config");
  assert.equal(classifyFile("src/order.test.ts"), "test");
});

test("orders a changed dependency after its entrypoint", () => {
  const make = (path, diff) => serializeForClient({ old_path: path, new_path: path, diff });
  const files = [
    make("src/services/pay.ts", "@@ -1 +1 @@\n-export const pay = 1\n+export const pay = 2"),
    make("src/types/pay.ts", "@@ -1 +1 @@\n-a\n+b"),
    make("src/routes/pay.ts", "@@ -1 +1 @@\n-old\n+import { pay } from '../services/pay'"),
    make("config/pay.yml", "@@ -1 +1 @@\n-a\n+b")
  ];
  const ordered = orderFiles(files);
  assert.deepEqual(ordered.map((file) => file.path), [
    "src/routes/pay.ts", "src/services/pay.ts", "config/pay.yml", "src/types/pay.ts"
  ]);
});

