import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig, getPublicConfig, updateConfig } from "./config.js";
import { createFixCommit, loadMergeRequest, loadReviewFileContent, publishReview } from "./gitlab.js";
import { serializeForClient } from "./diff.js";
import { heuristicAnalysis, orderFiles, mergeAiOrder } from "./review.js";
import { analyzeReview, improveReviewSuggestion, suggestReviewChanges } from "./ai.js";
import { demoPayload } from "./demo.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const publicDir = path.join(root, "public");
const port = Number(process.env.PORT || 4173);
const sessions = new Map();

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("Request is too large");
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function createSession(payload, demo = false) {
  const id = crypto.randomUUID();
  const ordered = orderFiles(payload.changes.map(serializeForClient));
  const analysis = heuristicAnalysis(payload.mr, ordered);
  const files = mergeAiOrder(ordered, analysis);
  const session = { id, demo, connection: payload.connection, mr: payload.mr, files, rules: payload.rules || [], rulesWarning: payload.rulesWarning || "", analysis, createdAt: Date.now() };
  sessions.set(id, session);
  return session;
}

function clientSession(session) {
  return {
    id: session.id,
    demo: session.demo,
    mr: session.mr,
    files: session.files,
    rules: session.rules.map(({ name, path, description, globs, matchedPaths, truncated, alwaysApply, reviewRule }) => ({ name, path, description, globs, matchedPaths, truncated, alwaysApply, reviewRule })),
    rulesWarning: session.rulesWarning,
    analysis: session.analysis
  };
}

function mergeSuggestions(session, suggestions) {
  const details = new Map((session.analysis.files || []).map((file) => [file.path, file]));
  let commentsAdded = 0;
  let fixesAdded = 0;
  for (const incoming of suggestions.files || []) {
    const current = details.get(incoming.path);
    if (!current) continue;
    current.comments ||= [];
    current.fixes ||= [];
    const commentKeys = new Set((current.comments || []).map((item) => `${item.side}:${item.line}:${item.body}`));
    for (const comment of incoming.comments || []) {
      const key = `${comment.side}:${comment.line}:${comment.body}`;
      if (!commentKeys.has(key)) { current.comments.push(comment); commentKeys.add(key); commentsAdded += 1; }
    }
    const fixKeys = new Set((current.fixes || []).map((item) => `${item.startLine}:${item.endLine}:${item.replacement}`));
    for (const fix of incoming.fixes || []) {
      const key = `${fix.startLine}:${fix.endLine}:${fix.replacement}`;
      if (!fixKeys.has(key)) { current.fixes.push(fix); fixKeys.add(key); fixesAdded += 1; }
    }
    if (incoming.summary) current.summary = incoming.summary;
    if (incoming.risk) current.risk = incoming.risk;
  }
  session.analysis.source = "ai";
  session.analysis.appliedRules = session.rules.map(({ name, description, globs, matchedPaths, truncated }) => ({ name, description, globs, matchedPaths, truncated }));
  session.files = mergeAiOrder(session.files, session.analysis);
  return { commentsAdded, fixesAdded };
}

async function api(req, res, pathname) {
  if (req.method === "GET" && pathname === "/api/health") {
    return sendJson(res, 200, { ok: true, version: "0.1.0", settings: getPublicConfig() });
  }
  if (req.method === "GET" && pathname === "/api/settings") return sendJson(res, 200, getPublicConfig());
  if (req.method === "PUT" && pathname === "/api/settings") {
    return sendJson(res, 200, updateConfig(await readJson(req)));
  }
  if (req.method === "POST" && pathname === "/api/reviews/load") {
    const body = await readJson(req);
    const loaded = await loadMergeRequest(body.reference, getConfig());
    return sendJson(res, 200, clientSession(createSession(loaded)));
  }
  if (req.method === "POST" && pathname === "/api/reviews/demo") {
    return sendJson(res, 200, clientSession(createSession(demoPayload, true)));
  }
  const refreshMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/refresh$/);
  if (req.method === "POST" && refreshMatch) {
    const previous = sessions.get(refreshMatch[1]);
    if (!previous) return sendJson(res, 404, { error: "Review session not found" });
    if (previous.demo) return sendJson(res, 200, clientSession(createSession(demoPayload, true)));
    const { gitlabUrl, project, iid } = previous.connection;
    const reference = `${gitlabUrl}/${project}/-/merge_requests/${iid}`;
    const loaded = await loadMergeRequest(reference, getConfig());
    return sendJson(res, 200, clientSession(createSession(loaded)));
  }
  const analyzeMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/analyze$/);
  if (req.method === "POST" && analyzeMatch) {
    const session = sessions.get(analyzeMatch[1]);
    if (!session) return sendJson(res, 404, { error: "Review session not found" });
    session.analysis = await analyzeReview(session.mr, session.files, getConfig(), session.rules);
    session.files = mergeAiOrder(session.files, session.analysis);
    return sendJson(res, 200, clientSession(session));
  }
  const suggestionsMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/suggestions$/);
  if (req.method === "POST" && suggestionsMatch) {
    const session = sessions.get(suggestionsMatch[1]);
    if (!session) return sendJson(res, 404, { error: "Review session not found" });
    const body = await readJson(req);
    const files = body.path ? session.files.filter((file) => file.path === body.path) : session.files;
    if (body.path && !files.length) return sendJson(res, 404, { error: "Changed file not found" });
    const suggestions = await suggestReviewChanges(session.mr, files, getConfig(), session.rules);
    const added = mergeSuggestions(session, suggestions);
    return sendJson(res, 200, { session: clientSession(session), added });
  }
  const fileContentMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/file-content$/);
  if (req.method === "POST" && fileContentMatch) {
    const session = sessions.get(fileContentMatch[1]);
    if (!session) return sendJson(res, 404, { error: "Review session not found" });
    const body = await readJson(req);
    const file = await loadReviewFileContent(session, String(body.path || ""), getConfig());
    return sendJson(res, 200, { file });
  }
  const improveMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/improve$/);
  if (req.method === "POST" && improveMatch) {
    const session = sessions.get(improveMatch[1]);
    if (!session) return sendJson(res, 404, { error: "Review session not found" });
    const body = await readJson(req);
    const file = (session.analysis.files || []).find((item) => item.path === body.path);
    const comment = file?.comments?.[Number(body.commentIndex)];
    if (!comment) return sendJson(res, 404, { error: "AI suggestion not found" });
    const proposal = await improveReviewSuggestion(session.mr, session.files, { path: file.path, ...comment }, getConfig(), session.rules);
    return sendJson(res, 200, { proposal });
  }
  const publishMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/publish$/);
  if (req.method === "POST" && publishMatch) {
    const session = sessions.get(publishMatch[1]);
    if (!session) return sendJson(res, 404, { error: "Review session not found" });
    const body = await readJson(req);
    const drafts = Array.isArray(body.drafts) ? body.drafts.filter((draft) => draft.body?.trim()).slice(0, 200) : [];
    const results = await publishReview(session, drafts, Boolean(body.includeSummary), getConfig());
    return sendJson(res, results.every((item) => item.ok) ? 200 : 207, { results });
  }
  const commitMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/commit$/);
  if (req.method === "POST" && commitMatch) {
    const session = sessions.get(commitMatch[1]);
    if (!session) return sendJson(res, 404, { error: "Review session not found" });
    const body = await readJson(req);
    const commit = await createFixCommit(session, body.fixes, body.message, getConfig());
    return sendJson(res, 201, { commit });
  }
  return false;
}

const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml" };
async function serveStatic(res, pathname) {
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const target = path.resolve(publicDir, relative);
  if (target !== publicDir && !target.startsWith(publicDir + path.sep)) return sendJson(res, 403, { error: "Forbidden" });
  try {
    const data = await fs.readFile(target);
    res.writeHead(200, { "Content-Type": mime[path.extname(target)] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(data);
  } catch (error) {
    if (error.code === "ENOENT") sendJson(res, 404, { error: "Not found" });
    else throw error;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      const handled = await api(req, res, url.pathname);
      if (handled === false && !res.writableEnded) sendJson(res, 404, { error: "API route not found" });
    } else await serveStatic(res, url.pathname);
  } catch (error) {
    if (error.code !== "FIX_CONFLICT") console.error(error);
    if (!res.headersSent) sendJson(res, error.code === "FIX_CONFLICT" ? 409 : 500, {
      error: error.message || "Internal error",
      ...(error.code ? { code: error.code } : {}),
      ...(error.path ? { path: error.path } : {}),
      ...(error.line ? { line: error.line } : {})
    });
    else res.end();
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`MR Reviewer is running at http://127.0.0.1:${port}`);
});

export { server };
