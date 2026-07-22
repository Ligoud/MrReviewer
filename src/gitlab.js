import { parseCursorRule, selectCursorRules } from "./rules.js";

function apiBase(url) {
  return `${url.replace(/\/$/, "")}/api/v4`;
}

export function parseMrReference(reference, config) {
  const input = String(reference || "").trim();
  if (!input) throw new Error("Укажите ссылку или номер MR");

  if (/^https?:\/\//i.test(input)) {
    const url = new URL(input);
    const match = url.pathname.match(/^\/(.+)\/-\/merge_requests\/(\d+)/);
    if (!match) throw new Error("Не удалось распознать GitLab MR URL");
    return { gitlabUrl: `${url.protocol}//${url.host}`, project: decodeURIComponent(match[1]), iid: Number(match[2]) };
  }

  const scoped = input.match(/^(.+?)[!#](\d+)$/);
  if (scoped) return { gitlabUrl: config.gitlabUrl, project: scoped[1], iid: Number(scoped[2]) };
  if (/^\d+$/.test(input)) {
    if (!config.gitlabProject) throw new Error("Для короткого номера задайте проект в настройках");
    return { gitlabUrl: config.gitlabUrl, project: config.gitlabProject, iid: Number(input) };
  }
  throw new Error("Формат: URL, group/project!123 или номер MR");
}

async function gitlabFetch(url, token, options = {}) {
  const headers = { Accept: "application/json", ...options.headers };
  if (token) headers["PRIVATE-TOKEN"] = token;
  const response = await fetch(url, { ...options, headers, signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  let payload;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
  if (!response.ok) {
    const message = payload?.message || payload?.error || response.statusText;
    throw new Error(`GitLab ${response.status}: ${typeof message === "string" ? message : JSON.stringify(message)}`);
  }
  return { payload, response };
}

function fixConflict(filePath, line, message) {
  const error = new Error(message);
  error.code = "FIX_CONFLICT";
  error.path = filePath;
  error.line = Number(line) || null;
  return error;
}

function editableRef(session) {
  return session.mr.state === "opened"
    ? session.mr.sourceBranch
    : session.mr.diffRefs?.head_sha || session.mr.sourceBranch;
}

async function loadProjectRules(base, projectId, ref, changes, token) {
  const entries = [];
  let page = 1;
  while (page) {
    const url = `${base}/projects/${encodeURIComponent(projectId)}/repository/tree?path=${encodeURIComponent(".cursor/rules")}&ref=${encodeURIComponent(ref)}&recursive=true&per_page=100&page=${page}`;
    const { payload, response } = await gitlabFetch(url, token);
    entries.push(...payload.filter((entry) => entry.type === "blob" && /\.(mdc|md)$/i.test(entry.path)));
    const next = response.headers.get("x-next-page");
    page = next ? Number(next) : 0;
    if (entries.length >= 100) break;
  }
  const sources = await Promise.all(entries.slice(0, 100).map(async (entry) => {
    const url = `${base}/projects/${encodeURIComponent(projectId)}/repository/files/${encodeURIComponent(entry.path)}?ref=${encodeURIComponent(ref)}`;
    const { payload } = await gitlabFetch(url, token);
    const content = Buffer.from(String(payload.content || "").replace(/\s/g, ""), "base64").toString("utf8");
    return parseCursorRule(entry.path, content);
  }));
  const changedPaths = [...new Set(changes.map((change) => change.new_path || change.old_path).filter(Boolean))];
  return selectCursorRules(sources, changedPaths);
}

export async function loadMergeRequest(reference, config) {
  const parsed = parseMrReference(reference, config);
  if (!parsed.gitlabUrl) throw new Error("Задайте GitLab URL в настройках");
  if (!config.gitlabToken) throw new Error("Добавьте GitLab PAT в настройках");
  const projectId = encodeURIComponent(parsed.project);
  const base = apiBase(parsed.gitlabUrl);
  const { payload: mr } = await gitlabFetch(`${base}/projects/${projectId}/merge_requests/${parsed.iid}`, config.gitlabToken);

  const changes = [];
  let page = 1;
  while (page) {
    const { payload, response } = await gitlabFetch(`${base}/projects/${projectId}/merge_requests/${parsed.iid}/diffs?per_page=100&page=${page}`, config.gitlabToken);
    changes.push(...payload);
    const next = response.headers.get("x-next-page");
    page = next ? Number(next) : 0;
  }

  let rules = [];
  let rulesWarning = "";
  if (config.projectRulesMode !== "off") {
    try {
      rules = await loadProjectRules(base, mr.source_project_id || mr.project_id, mr.diff_refs?.head_sha || mr.source_branch, changes, config.gitlabToken);
    } catch (error) {
      rulesWarning = error.message.includes("GitLab 404")
        ? "В репозитории не найдена папка .cursor/rules"
        : "Не удалось загрузить .cursor/rules; AI продолжит без project rules";
    }
  }

  return {
    connection: { gitlabUrl: parsed.gitlabUrl, project: parsed.project, iid: parsed.iid },
    mr: {
      id: mr.id,
      iid: mr.iid,
      title: mr.title,
      description: mr.description || "",
      webUrl: mr.web_url,
      author: mr.author?.name || mr.author?.username || "Unknown",
      sourceBranch: mr.source_branch,
      targetBranch: mr.target_branch,
      sourceProjectId: mr.source_project_id || mr.project_id,
      targetProjectId: mr.target_project_id || mr.project_id,
      state: mr.state,
      draft: Boolean(mr.draft || mr.work_in_progress),
      diffRefs: mr.diff_refs || {},
      changesCount: Number(mr.changes_count || changes.length)
    },
    changes,
    rules,
    rulesWarning
  };
}

export async function loadReviewFileContent(session, filePath, config) {
  if (session.demo) throw new Error("Полнофайловый редактор недоступен в демо-режиме");
  if (!config.gitlabToken) throw new Error("Добавьте GitLab PAT в настройках");
  const file = session.files.find((item) => !item.deleted && (item.newPath || item.path) === filePath);
  if (!file) throw new Error(`Файл ${filePath} не входит в текущий MR или был удалён`);
  const projectId = session.mr.sourceProjectId;
  if (!projectId) throw new Error("GitLab не вернул source_project_id для этого MR");
  const ref = editableRef(session);
  const base = `${apiBase(session.connection.gitlabUrl)}/projects/${encodeURIComponent(projectId)}`;
  const { payload } = await gitlabFetch(`${base}/repository/files/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(ref)}`, config.gitlabToken);
  if (payload.encoding !== "base64") throw new Error(`Неизвестная кодировка файла ${filePath}`);
  const content = Buffer.from(String(payload.content || "").replace(/\s/g, ""), "base64").toString("utf8");
  if (content.includes("\0")) throw new Error(`Бинарный файл ${filePath} нельзя редактировать`);
  if (Buffer.byteLength(content) > 2_000_000) throw new Error(`Файл ${filePath} слишком большой для браузерного редактора`);
  return { path: filePath, content, ref, lastCommitId: payload.last_commit_id || "" };
}

export function applyLineFixes(content, fixes, filePath = "file") {
  const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
  const endsWithNewline = /\r?\n$/.test(content);
  const lines = content.split(/\r?\n/);
  if (endsWithNewline) lines.pop();
  const requested = fixes.map((fix) => ({
    ...fix,
    startLine: Number(fix.startLine),
    endLine: Number(fix.endLine || fix.startLine),
    replacement: String(fix.replacement ?? ""),
    original: fix.original == null ? null : String(fix.original)
  }));

  const sameIgnoringIndent = (left, right) => left.length === right.length
    && left.every((line, index) => line.trim() === right[index].trim());
  const indentation = (line) => line.match(/^\s*/)?.[0] || "";
  const reindentReplacement = (replacement, fromIndent, toIndent) => replacement.split(/\r?\n/).map((line) => {
    if (!line.trim()) return line;
    return `${toIndent}${line.startsWith(fromIndent) ? line.slice(fromIndent.length) : line.trimStart()}`;
  }).join("\n");

  const resolved = requested.map((fix) => {
    if (!Number.isInteger(fix.startLine) || !Number.isInteger(fix.endLine) || fix.startLine < 1 || fix.endLine < fix.startLine) {
      throw new Error(`Некорректный диапазон строк ${filePath}:${fix.startLine}-${fix.endLine}`);
    }
    if (fix.original === null) return fix;
    const expected = fix.original.replace(/\r\n/g, "\n").split("\n");
    const expectedLength = expected.length;
    const atRequestedLine = lines.slice(fix.startLine - 1, fix.startLine - 1 + expectedLength);
    if (atRequestedLine.join("\n") === expected.join("\n")) {
      return { ...fix, endLine: fix.startLine + expectedLength - 1 };
    }

    const exactMatches = [];
    const whitespaceMatches = [];
    for (let index = 0; index <= lines.length - expectedLength; index += 1) {
      const candidate = lines.slice(index, index + expectedLength);
      if (candidate.join("\n") === expected.join("\n")) exactMatches.push(index + 1);
      else if (sameIgnoringIndent(candidate, expected)) whitespaceMatches.push(index + 1);
    }
    const match = exactMatches.length === 1
      ? { line: exactMatches[0], indentationOnly: false }
      : exactMatches.length === 0 && sameIgnoringIndent(atRequestedLine, expected)
        ? { line: fix.startLine, indentationOnly: true }
        : exactMatches.length === 0 && whitespaceMatches.length === 1
          ? { line: whitespaceMatches[0], indentationOnly: true }
          : null;
    if (!match) {
      throw fixConflict(filePath, fix.startLine, `${filePath}:${fix.startLine} изменился после анализа, а безопасное новое положение не найдено.`);
    }

    const actual = lines.slice(match.line - 1, match.line - 1 + expectedLength);
    const replacement = match.indentationOnly
      ? reindentReplacement(fix.replacement, indentation(expected.find((line) => line.trim()) || ""), indentation(actual.find((line) => line.trim()) || ""))
      : fix.replacement;
    return {
      ...fix,
      startLine: match.line,
      endLine: match.line + expectedLength - 1,
      original: actual.join("\n"),
      replacement
    };
  });

  const ordered = resolved.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);

  let previousEnd = 0;
  for (const fix of ordered) {
    if (fix.endLine > lines.length) {
      throw new Error(`Некорректный диапазон строк ${filePath}:${fix.startLine}-${fix.endLine}`);
    }
    if (fix.startLine <= previousEnd) throw new Error(`Исправления в ${filePath} пересекаются на строке ${fix.startLine}`);
    previousEnd = fix.endLine;
    if (fix.original !== null) {
      const current = lines.slice(fix.startLine - 1, fix.endLine).join("\n");
      if (current !== fix.original.replace(/\r\n/g, "\n")) {
        throw fixConflict(filePath, fix.startLine, `${filePath}:${fix.startLine} изменился после анализа.`);
      }
    }
  }

  for (const fix of [...ordered].reverse()) {
    const replacementLines = fix.replacement === "" ? [] : fix.replacement.split(/\r?\n/);
    lines.splice(fix.startLine - 1, fix.endLine - fix.startLine + 1, ...replacementLines);
  }
  return lines.join(lineEnding) + (endsWithNewline ? lineEnding : "");
}

export async function createFixCommit(session, rawFixes, message, config) {
  if (session.demo) throw new Error("В демо-режиме commit не создаётся");
  if (!config.gitlabToken) throw new Error("Добавьте GitLab PAT в настройках");
  const commitMessage = String(message || "").trim();
  if (!commitMessage) throw new Error("Введите сообщение коммита");
  if (commitMessage.length > 500) throw new Error("Сообщение коммита слишком длинное");
  if (!Array.isArray(rawFixes) || !rawFixes.length) throw new Error("Нет исправлений для коммита");
  if (rawFixes.length > 100) throw new Error("За один раз можно применить не более 100 исправлений");

  const changedFiles = new Map(session.files.filter((file) => !file.deleted).map((file) => [file.newPath || file.path, file]));
  const grouped = new Map();
  for (const raw of rawFixes) {
    const filePath = String(raw.path || "");
    if (!changedFiles.has(filePath)) throw new Error(`Файл ${filePath} не входит в текущий MR`);
    const fix = {
      startLine: Number(raw.startLine),
      endLine: Number(raw.endLine || raw.startLine),
      original: raw.original == null ? null : String(raw.original),
      replacement: String(raw.replacement ?? "")
    };
    if (fix.replacement.length > 100_000) throw new Error(`Исправление в ${filePath} слишком большое`);
    if (!grouped.has(filePath)) grouped.set(filePath, []);
    grouped.get(filePath).push(fix);
  }

  const { gitlabUrl } = session.connection;
  const projectId = session.mr.sourceProjectId;
  if (!projectId) throw new Error("GitLab не вернул source_project_id для этого MR");
  const base = `${apiBase(gitlabUrl)}/projects/${encodeURIComponent(projectId)}`;
  const ref = editableRef(session);
  const actions = [];
  for (const [filePath, fixes] of grouped) {
    const { payload } = await gitlabFetch(`${base}/repository/files/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(ref)}`, config.gitlabToken);
    if (payload.encoding !== "base64") throw new Error(`Неизвестная кодировка файла ${filePath}`);
    const originalContent = Buffer.from(String(payload.content).replace(/\s/g, ""), "base64").toString("utf8");
    if (originalContent.includes("\0")) throw new Error(`Бинарный файл ${filePath} нельзя изменить в этом интерфейсе`);
    actions.push({
      action: "update",
      file_path: filePath,
      content: applyLineFixes(originalContent, fixes, filePath),
      last_commit_id: payload.last_commit_id
    });
  }

  const { payload: commit } = await gitlabFetch(`${base}/repository/commits`, config.gitlabToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ branch: session.mr.sourceBranch, commit_message: commitMessage, actions })
  });
  return { id: commit.id, shortId: commit.short_id, webUrl: commit.web_url, title: commit.title, filesChanged: actions.length };
}

export async function publishReview(session, drafts, includeSummary, config) {
  if (session.demo) throw new Error("Демо-ревью нельзя отправить в GitLab");
  const { gitlabUrl, project, iid } = session.connection;
  const base = `${apiBase(gitlabUrl)}/projects/${encodeURIComponent(project)}/merge_requests/${iid}`;
  const results = [];

  async function post(path, body) {
    try {
      const { payload } = await gitlabFetch(`${base}${path}`, config.gitlabToken, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      results.push({ ok: true, id: payload.id, body: body.body });
    } catch (error) {
      results.push({ ok: false, error: error.message, body: body.body });
    }
  }

  if (includeSummary && session.analysis?.summary) {
    await post("/notes", { body: `## AI-assisted review summary\n\n${session.analysis.summary}` });
  }
  for (const draft of drafts) {
    const body = draft.suggestion?.trim()
      ? `${draft.body}\n\n\`\`\`suggestion\n${draft.suggestion.trim()}\n\`\`\``
      : draft.body;
    if (draft.line && draft.path) {
      const refs = session.mr.diffRefs;
      const position = {
        position_type: "text",
        base_sha: refs.base_sha,
        start_sha: refs.start_sha,
        head_sha: refs.head_sha,
        old_path: draft.oldPath || draft.path,
        new_path: draft.newPath || draft.path
      };
      if (draft.side === "both") {
        position.old_line = Number(draft.oldLine || draft.line);
        position.new_line = Number(draft.newLine || draft.line);
      } else if (draft.side === "old") position.old_line = Number(draft.oldLine || draft.line);
      else position.new_line = Number(draft.newLine || draft.line);
      await post("/discussions", { body, position });
    } else {
      await post("/notes", { body: draft.path ? `**${draft.path}**\n\n${body}` : body });
    }
  }
  return results;
}
