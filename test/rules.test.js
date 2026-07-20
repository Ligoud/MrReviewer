import test from "node:test";
import assert from "node:assert/strict";
import { globMatches, parseCursorRule, rulesPrompt, selectCursorRules } from "../src/rules.js";

test("parses Cursor rule frontmatter", () => {
  const rule = parseCursorRule(".cursor/rules/routes.mdc", `---
description: Правила для роутов
globs: src/app/**/*.route.ts,src/app/**/*.z.route.ts
alwaysApply: false
---
# Роуты
Только HTTP orchestration.`);
  assert.equal(rule.name, "routes.mdc");
  assert.equal(rule.description, "Правила для роутов");
  assert.deepEqual(rule.globs, ["src/app/**/*.route.ts", "src/app/**/*.z.route.ts"]);
  assert.equal(rule.alwaysApply, false);
  assert.match(rule.content, /Только HTTP orchestration/);
});

test("matches Cursor glob patterns with recursive directories", () => {
  assert.equal(globMatches("src/**", "src/controllers/pay.ts"), true);
  assert.equal(globMatches("src/app/**/*.route.ts", "src/app/pay.route.ts"), true);
  assert.equal(globMatches("src/app/**/*.route.ts", "src/app/pay/card.route.ts"), true);
  assert.equal(globMatches("test/**", "src/app/pay.route.ts"), false);
});

test("selects review rule and only path-relevant project rules", () => {
  const make = (name, globs, content = name) => ({
    name, path: `.cursor/rules/${name}`, description: "", globs,
    alwaysApply: false, content
  });
  const selected = selectCursorRules([
    make("review-conventions.mdc", []),
    make("controllers.mdc", ["src/controllers/**"]),
    make("migrations.mdc", ["storage/db/**"]),
    make("test-case.mdc", [])
  ], ["src/controllers/orders.ts"]);
  assert.deepEqual(selected.map((rule) => rule.name), ["review-conventions.mdc", "controllers.mdc"]);
  assert.deepEqual(selected[1].matchedPaths, ["src/controllers/orders.ts"]);
});

test("limits rule text and frames it as review criteria only", () => {
  const selected = selectCursorRules([{
    name: "general.mdc", path: ".cursor/rules/general.mdc", description: "",
    globs: ["src/**"], alwaysApply: false, content: "x".repeat(1000)
  }], ["src/a.ts"], 300);
  assert.equal(selected[0].truncated, true);
  assert.ok(selected[0].content.length <= 300);
  const prompt = rulesPrompt(selected);
  assert.match(prompt, /только как критерии анализа кода/);
  assert.match(prompt, /не делай push/);
});
