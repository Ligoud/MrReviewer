import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig, getPublicConfig, updateConfig } from "./config.js";
import { createFixCommit, loadMergeRequest, publishReview } from "./gitlab.js";
import { serializeForClient } from "./diff.js";
import { orderFiles, mergeAiOrder } from "./review.js";
import { analyzeReview } from "./ai.js";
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
  const files = orderFiles(payload.changes.map(serializeForClient));
  const session = { id, demo, connection: payload.connection, mr: payload.mr, files, rules: payload.rules || [], rulesWarning: payload.rulesWarning || "", analysis: null, createdAt: Date.now() };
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
    console.error(error);
    if (!res.headersSent) sendJson(res, 500, { error: error.message || "Internal error" });
    else res.end();
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`MR Reviewer is running at http://127.0.0.1:${port}`);
});

export { server };
