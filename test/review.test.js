import test from "node:test";
import assert from "node:assert/strict";
import { classifyFile, orderFiles } from "../src/review.js";
import { serializeForClient } from "../src/diff.js";

test("classifies business concerns and pushes support files down", () => {
  assert.equal(classifyFile("src/http/routes/orders.ts"), "entrypoint");
  assert.equal(classifyFile("src/controllers/orders/create.c.ts"), "business");
  assert.equal(classifyFile("src/domain/services/checkout.ts"), "business");
  assert.equal(classifyFile("src/types/order.ts"), "types");
  assert.equal(classifyFile("config/app.yml"), "config");
  assert.equal(classifyFile("src/order.test.ts"), "test");
});

test("walks corm-style route calls depth-first through controller and service", () => {
  const make = (filePath, diff) => serializeForClient({ old_path: filePath, new_path: filePath, diff });
  const files = [
    make("src/services/public-image.ts", "@@ -1 +1,3 @@\n-export const old = 1\n+export const publicImage = { save () {} }\n+export const changed = true"),
    make("config/files.yml", "@@ -1 +1 @@\n-old\n+new"),
    make("src/controllers/public-image/c-public-image-upload.c.ts", "@@ -1 +1,5 @@\n-old\n+import publicImage from '@main/services/public-image'\n+export async function cPublicImageUpload () {\n+  return publicImage.save()\n+}"),
    make("src/controllers/public-image/index.ts", "@@ -1 +1 @@\n-old\n+export * from './c-public-image-upload.c'"),
    make("src/app/admin/routes/public-image.z.route.ts", "@@ -1 +1,3 @@\n-old\n+handler: async () => {\n+  await c.publicImage.cPublicImageUpload()\n+}")
  ];
  const ordered = orderFiles(files);
  assert.deepEqual(ordered.slice(0, 3).map((file) => file.path), [
    "src/app/admin/routes/public-image.z.route.ts",
    "src/controllers/public-image/c-public-image-upload.c.ts",
    "src/services/public-image.ts"
  ]);
  assert.equal(ordered[1].flowParent, "src/app/admin/routes/public-image.z.route.ts");
  assert.equal(ordered[2].flowDepth, 2);
  assert.equal(ordered.at(-1).path, "config/files.yml");
});

test("never treats tests under entrypoint-like folders as flow roots", () => {
  const make = (filePath, diff = "@@ -1 +1 @@\n-old\n+new") => serializeForClient({ old_path: filePath, new_path: filePath, diff });
  const ordered = orderFiles([
    make("test/app-event-handlers/payment.aeh.test.ts"),
    make("src/services/payment.ts"),
    make("src/app-event-handlers/payment.aeh.ts", "@@ -1 +1 @@\n-old\n+paymentService()")
  ]);
  assert.deepEqual(ordered.map((file) => file.path), [
    "src/app-event-handlers/payment.aeh.ts",
    "src/services/payment.ts",
    "test/app-event-handlers/payment.aeh.test.ts"
  ]);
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
