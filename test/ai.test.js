import test from "node:test";
import assert from "node:assert/strict";
import { analyzeReview } from "../src/ai.js";

test("AI fallback never exposes the command or review prompt", async () => {
  const analysis = await analyzeReview(
    { title: "Secret MR", description: "private business details" },
    [],
    { aiProvider: "cursor", cursorCommand: "definitely-missing-cursor-command", cursorModel: "missing-model" }
  );
  assert.equal(analysis.source, "heuristic");
  assert.match(analysis.warning, /локальная сортировка/);
  assert.doesNotMatch(analysis.warning, /Secret MR|private business details|definitely-missing/);
  assert.equal(analysis.retryable, true);
});

