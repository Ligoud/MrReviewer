import test from "node:test";
import assert from "node:assert/strict";
import { analyzeReview, buildCursorPrompt, buildImprovementPrompt, buildPrompt, buildSuggestionsPrompt, cursorStatusProblem, normalizeAnalysis } from "../src/ai.js";

test("turns Cursor authentication output into a safe actionable message", () => {
  assert.match(cursorStatusProblem("Starting login process... Not logged in"), /cursor-agent login/);
  assert.match(cursorStatusProblem("ERROR: SecItemCopyMatching failed -50"), /Keychain/);
  assert.match(cursorStatusProblem("Workspace Trust Required"), /--trust/);
  assert.equal(cursorStatusProblem("Logged in as developer@example.com"), "");
});

test("AI fallback never exposes the command or review prompt", async () => {
  const analysis = await analyzeReview(
    { title: "Secret MR", description: "private business details" },
    [],
    { aiProvider: "cursor", cursorCommand: "definitely-missing-cursor-command", cursorModel: "missing-model" }
  );
  assert.equal(analysis.source, "heuristic");
  assert.match(analysis.warning, /Cursor Agent CLI не найдена/);
  assert.doesNotMatch(analysis.warning, /Secret MR|private business details|definitely-missing/);
  assert.equal(analysis.retryable, true);
});

test("compact AI response keeps local insight for omitted files", () => {
  const files = [
    { path: "src/route.ts", category: "entrypoint", analysis: { category: "entrypoint", summary: "Локальный route", risk: "Локальный риск", rationale: "root", importance: 10 } },
    { path: "src/service.ts", category: "business", analysis: { category: "business", summary: "Локальный service", risk: "Проверить", rationale: "child", importance: 9 } }
  ];
  const analysis = normalizeAnalysis({
    summary: "AI summary",
    order: ["src/route.ts", "src/service.ts"],
    notes: [{ path: "src/service.ts", summary: "AI service", risk: "Конкретный риск" }],
    comments: [{ path: "src/service.ts", line: 4, side: "new", severity: "warning", body: "Проверьте условие" }]
  }, files);
  assert.equal(analysis.files.length, 2);
  assert.equal(analysis.files[0].summary, "Локальный route");
  assert.equal(analysis.files[1].summary, "AI service");
  assert.equal(analysis.files[1].comments.length, 1);
});

test("large MR prompt stays compact", () => {
  const files = Array.from({ length: 22 }, (_, index) => ({
    path: `src/file-${index}.ts`, category: "business", diff: "x".repeat(9_000),
    flowParent: index ? `src/file-${index - 1}.ts` : null, flowDepth: index
  }));
  const rules = [{
    name: "general.mdc", description: "General", matchedPaths: files.map((file) => file.path),
    content: "r".repeat(30_000)
  }];
  const prompt = buildPrompt({ title: "Large", description: "d".repeat(10_000) }, files, rules);
  assert.ok(prompt.length < 40_000, `prompt has ${prompt.length} characters`);
  for (const file of files) assert.match(prompt, new RegExp(file.path));
  const cursorPrompt = buildCursorPrompt({ title: "Large" }, files, rules);
  assert.ok(cursorPrompt.length < 16_000, `Cursor prompt has ${cursorPrompt.length} characters`);
  for (const file of files) assert.match(cursorPrompt, new RegExp(file.path));
  const suggestionsPrompt = buildSuggestionsPrompt({ title: "Large" }, files, rules);
  assert.ok(suggestionsPrompt.length < 18_000, `Suggestions prompt has ${suggestionsPrompt.length} characters`);
  for (const file of files) assert.match(suggestionsPrompt, new RegExp(file.path));
});

test("exploratory suggestions use a softer idea threshold than the main review", () => {
  const file = { path: "src/a.ts", category: "business", diff: "@@ -1 +1 @@\n-old\n+new" };
  const main = buildCursorPrompt({ title: "MR" }, [file], []);
  const suggestions = buildSuggestionsPrompt({ title: "MR" }, [file], []);
  assert.match(main, /Не выдумывай дефекты/);
  assert.match(suggestions, /более мягким порогом/);
  assert.match(suggestions, /kind=idea/);
});

test("improvement prompt allows one idea to produce a bounded multi-file patch", () => {
  const files = [
    { path: "src/route.ts", category: "entrypoint", diff: "@@ -1 +1 @@\n-old\n+new" },
    { path: "src/service.ts", category: "business", diff: "@@ -2 +2 @@\n-old2\n+new2" }
  ];
  const prompt = buildImprovementPrompt({ title: "MR" }, files, { path: "src/route.ts", line: 1, body: "Упростить обработку" }, []);
  assert.match(prompt, /несколько FILE/);
  assert.match(prompt, /src\/route\.ts/);
  assert.match(prompt, /src\/service\.ts/);
  assert.match(prompt, /Максимум 6 замен/);
});

test("AI fixes are canonicalized to exact diff indentation and unsafe fixes are omitted", () => {
  const files = [{
    path: "src/a.ts", category: "business", analysis: {},
    after: [
      { newLine: 1, content: "function x() {" },
      { newLine: 2, content: "  return oldValue" },
      { newLine: 3, content: "}" }
    ]
  }];
  const analysis = normalizeAnalysis({
    fixes: [
      { path: "src/a.ts", startLine: 2, original: "return oldValue", replacement: "return newValue" },
      { path: "src/a.ts", startLine: 3, original: "not the current line", replacement: "unsafe" }
    ]
  }, files);
  assert.equal(analysis.files[0].fixes.length, 1);
  assert.equal(analysis.files[0].fixes[0].original, "  return oldValue");
  assert.equal(analysis.files[0].fixes[0].replacement, "  return newValue");
});
