import test from "node:test";
import assert from "node:assert/strict";
import { parseUnifiedDiff } from "../src/diff.js";

test("parses line numbers and projections from a unified diff", () => {
  const parsed = parseUnifiedDiff("@@ -10,3 +10,4 @@ function pay() {\n same\n-old\n+new\n+extra\n end");
  assert.equal(parsed.additions, 2);
  assert.equal(parsed.deletions, 1);
  assert.equal(parsed.before.find((line) => line.kind === "remove").oldLine, 11);
  assert.equal(parsed.after.find((line) => line.kind === "add").newLine, 11);
  assert.equal(parsed.before.some((line) => line.kind === "add"), false);
  assert.equal(parsed.after.some((line) => line.kind === "remove"), false);
});

test("keeps metadata outside hunks without fake anchors", () => {
  const parsed = parseUnifiedDiff("diff --git a/a b/a\n@@ -1 +1 @@\n-a\n+b");
  assert.equal(parsed.lines[0].kind, "meta");
  assert.equal(parsed.lines[0].newLine, null);
});

