import test from "node:test";
import assert from "node:assert/strict";
import { applyLineFixes, createFixCommit, loadMergeRequest, loadReviewFileContent, parseMrReference, publishReview } from "../src/gitlab.js";

const config = { gitlabUrl: "https://gitlab.corp", gitlabProject: "team/app" };

test("parses full nested GitLab MR URL", () => {
  assert.deepEqual(parseMrReference("https://gitlab.corp/group/sub/app/-/merge_requests/42/diffs", config), {
    gitlabUrl: "https://gitlab.corp", project: "group/sub/app", iid: 42
  });
});

test("parses project-qualified and short references", () => {
  assert.equal(parseMrReference("other/project!17", config).project, "other/project");
  assert.deepEqual(parseMrReference("123", config), { gitlabUrl: "https://gitlab.corp", project: "team/app", iid: 123 });
});

test("loads matching Cursor rules from the MR source project at head SHA", async () => {
  const originalFetch = global.fetch;
  const requested = [];
  global.fetch = async (url) => {
    const href = String(url);
    requested.push(href);
    if (/\/merge_requests\/123$/.test(href)) {
      return new Response(JSON.stringify({
        id: 123, iid: 123, title: "Rules", source_branch: "feature", target_branch: "main",
        project_id: 5, source_project_id: 7, target_project_id: 5,
        diff_refs: { base_sha: "base", start_sha: "start", head_sha: "head-sha" },
        author: { name: "Dev" }, state: "opened"
      }), { status: 200 });
    }
    if (href.includes("/diffs?")) {
      return new Response(JSON.stringify([{
        old_path: "src/controllers/orders.ts", new_path: "src/controllers/orders.ts",
        diff: "@@ -1 +1 @@\n-old\n+next"
      }]), { status: 200, headers: { "x-next-page": "" } });
    }
    if (href.includes("/repository/tree?")) {
      return new Response(JSON.stringify([
        { type: "blob", path: ".cursor/rules/review-conventions.mdc" },
        { type: "blob", path: ".cursor/rules/controllers.mdc" },
        { type: "blob", path: ".cursor/rules/migrations.mdc" }
      ]), { status: 200, headers: { "x-next-page": "" } });
    }
    if (href.includes("review-conventions.mdc")) {
      return new Response(JSON.stringify({ content: Buffer.from("---\nalwaysApply: false\n---\nReview rules").toString("base64") }), { status: 200 });
    }
    if (href.includes("controllers.mdc")) {
      return new Response(JSON.stringify({ content: Buffer.from("---\nglobs: src/controllers/**\nalwaysApply: false\n---\nController rules").toString("base64") }), { status: 200 });
    }
    if (href.includes("migrations.mdc")) {
      return new Response(JSON.stringify({ content: Buffer.from("---\nglobs: storage/db/**\nalwaysApply: false\n---\nMigration rules").toString("base64") }), { status: 200 });
    }
    throw new Error(`Unexpected request: ${href}`);
  };
  try {
    const result = await loadMergeRequest("123", {
      gitlabUrl: "https://gitlab.corp", gitlabProject: "team/app",
      gitlabToken: "token", projectRulesMode: "auto"
    });
    assert.deepEqual(result.rules.map((rule) => rule.name), ["review-conventions.mdc", "controllers.mdc"]);
    assert.equal(result.rules[1].matchedPaths[0], "src/controllers/orders.ts");
    assert.ok(requested.some((href) => href.includes("/projects/7/repository/tree") && href.includes("ref=head-sha")));
  } finally {
    global.fetch = originalFetch;
  }
});

test("publishes both old and new positions for an unchanged context line", async () => {
  const originalFetch = global.fetch;
  let sent;
  global.fetch = async (_url, options) => {
    sent = JSON.parse(options.body);
    return new Response(JSON.stringify({ id: "discussion-1" }), { status: 201, headers: { "Content-Type": "application/json" } });
  };
  try {
    const session = {
      demo: false,
      connection: { gitlabUrl: "https://gitlab.corp", project: "team/app", iid: 123 },
      mr: { diffRefs: { base_sha: "base", start_sha: "start", head_sha: "head" } }
    };
    const result = await publishReview(session, [{
      path: "src/app.ts", oldPath: "src/app.ts", newPath: "src/app.ts",
      line: 12, oldLine: 10, newLine: 12, side: "both", body: "Context comment",
      suggestion: "replacement();"
    }], false, { gitlabToken: "test-token" });
    assert.equal(result[0].ok, true);
    assert.equal(sent.position.old_line, 10);
    assert.equal(sent.position.new_line, 12);
    assert.match(sent.body, /```suggestion\nreplacement\(\);\n```/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("loads the complete editable file at the analyzed MR head", async () => {
  const originalFetch = global.fetch;
  let requestedUrl = "";
  global.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify({
      encoding: "base64",
      content: Buffer.from("one\ntwo\nthree\n").toString("base64"),
      last_commit_id: "file-head"
    }), { status: 200 });
  };
  try {
    const session = {
      demo: false,
      connection: { gitlabUrl: "https://gitlab.corp" },
      mr: { sourceProjectId: 7, sourceBranch: "feature", diffRefs: { head_sha: "mr-head" } },
      files: [{ path: "src/a.ts", newPath: "src/a.ts", deleted: false }]
    };
    const file = await loadReviewFileContent(session, "src/a.ts", { gitlabToken: "token" });
    assert.equal(file.content, "one\ntwo\nthree\n");
    assert.equal(file.lastCommitId, "file-head");
    assert.match(requestedUrl, /repository\/files\/src%2Fa\.ts\?ref=mr-head/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("applies multiple line fixes from bottom to top and preserves newline style", () => {
  const content = "one\r\ntwo\r\nthree\r\nfour\r\n";
  const result = applyLineFixes(content, [
    { startLine: 2, endLine: 2, original: "two", replacement: "TWO\n2.5" },
    { startLine: 4, endLine: 4, original: "four", replacement: "FOUR" }
  ], "file.txt");
  assert.equal(result, "one\r\nTWO\r\n2.5\r\nthree\r\nFOUR\r\n");
});

test("rejects stale and overlapping fixes", () => {
  assert.throws(() => applyLineFixes("a\nb\nc\n", [{ startLine: 2, original: "old", replacement: "B" }], "a.ts"), /изменился после анализа/);
  assert.throws(() => applyLineFixes("a\nb\nc\n", [
    { startLine: 1, endLine: 2, replacement: "x" },
    { startLine: 2, endLine: 3, replacement: "y" }
  ], "a.ts"), /пересекаются/);
});

test("safely reanchors a fix when lines moved after analysis", () => {
  const result = applyLineFixes("new header\na\nb\nc\n", [
    { startLine: 2, endLine: 2, original: "b", replacement: "B" }
  ], "a.ts");
  assert.equal(result, "new header\na\nB\nc\n");
});

test("accepts an AI fix that differs only by indentation and preserves that indentation", () => {
  const result = applyLineFixes("function x() {\n  return oldValue\n}\n", [
    { startLine: 2, original: "return oldValue", replacement: "return newValue" }
  ], "a.ts");
  assert.equal(result, "function x() {\n  return newValue\n}\n");
});

test("does not guess when stale source text has multiple possible locations", () => {
  let error;
  try {
    applyLineFixes("same\nx\nsame\n", [{ startLine: 2, original: "same", replacement: "changed" }], "a.ts");
  } catch (caught) { error = caught; }
  assert.match(error?.message || "", /безопасное новое положение не найдено/);
  assert.equal(error.code, "FIX_CONFLICT");
  assert.equal(error.path, "a.ts");
  assert.equal(error.line, 2);
});

test("creates one GitLab commit with updates grouped by file", async () => {
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    if (String(url).includes("/repository/files/")) {
      return new Response(JSON.stringify({ encoding: "base64", content: Buffer.from("a\nb\nc\n").toString("base64"), last_commit_id: "file-sha" }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: "commit-sha", short_id: "commit1", web_url: "https://git/commit/1", title: "fix" }), { status: 201 });
  };
  try {
    const session = {
      demo: false,
      connection: { gitlabUrl: "https://gitlab.corp", project: "team/app", iid: 5 },
      mr: { sourceProjectId: 7, sourceBranch: "feature", diffRefs: { head_sha: "head" } },
      files: [{ path: "src/a.ts", newPath: "src/a.ts", deleted: false }]
    };
    const commit = await createFixCommit(session, [{ path: "src/a.ts", startLine: 2, endLine: 2, original: "b", replacement: "B" }], "fix: review", { gitlabToken: "token" });
    assert.equal(commit.shortId, "commit1");
    const body = JSON.parse(requests[1].options.body);
    assert.equal(body.branch, "feature");
    assert.equal(body.actions[0].content, "a\nB\nc\n");
    assert.equal(body.actions[0].last_commit_id, "file-sha");
  } finally {
    global.fetch = originalFetch;
  }
});
