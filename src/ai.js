import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { heuristicAnalysis } from "./review.js";
import { rulesPrompt } from "./rules.js";

function execFileWithClosedInput(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else resolve({ stdout, stderr });
    });
    // Cursor Agent reads stdin even when the prompt is passed as an argument.
    // Explicit EOF keeps headless calls from waiting forever.
    child.stdin?.end();
  });
}

function safeCursorError(message) {
  const error = new Error(message);
  error.userMessage = message;
  return error;
}

export function cursorStatusProblem(output) {
  const text = String(output || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, " ");
  if (/SecItemCopyMatching/i.test(text)) {
    return "Cursor CLI не может прочитать авторизацию из macOS Keychain. Выполните cursor-agent logout, затем cursor-agent login.";
  }
  if (/not logged in|authentication required|please log in/i.test(text)) {
    return "Cursor Agent CLI не авторизован. Выполните cursor-agent login в терминале.";
  }
  if (/Workspace Trust Required/i.test(text)) {
    return "Cursor Agent запросил доверие к временной папке анализа. Обновите приложение или проверьте поддержку флага cursor-agent --trust.";
  }
  return "";
}

export function buildPrompt(mr, files, rules) {
  let budget = 24_000;
  const perFileBudget = Math.min(5_000, Math.max(800, Math.floor(budget / Math.max(1, files.length))));
  const blocks = [];
  for (const file of files) {
    if (budget <= 0) break;
    const snippet = file.diff.slice(0, Math.min(perFileBudget, budget));
    const flowHint = file.flowParent
      ? `depth ${file.flowDepth}, called from ${file.flowParent} (${file.flowReason || "dependency"})`
      : "possible flow root or disconnected change";
    blocks.push(`FILE: ${file.path}\nCATEGORY_HINT: ${file.category}\nFLOW_HINT: ${flowHint}\nDIFF:\n${snippet}`);
    budget -= snippet.length;
  }
  return `Проведи senior code review MR. Не используй инструменты, shell, поиск и файлы workspace: анализируй только текст ниже. Ответь только компактным валидным JSON без markdown.

Порядок order: depth-first — route/handler/job, сразу вызванный изменённый метод, затем его вызовы глубже. Config/types/tests только после логики.
Не выдумывай дефекты. comments — только конкретные ошибки или существенные риски. fixes — только очевидные однозначные замены. Если проблем нет, массивы пустые.

Формат:
{"summary":"краткое резюме на русском","focus":["до 5 проверок"],"order":["все FILE пути ровно один раз"],"notes":[{"path":"FILE","summary":"1 предложение","risk":"конкретный риск или пусто","rationale":"почему здесь"}],"comments":[{"path":"FILE","line":1,"side":"new|old","severity":"info|warning|error","body":"текст","rule":"rule или пусто"}],"fixes":[{"path":"FILE","startLine":1,"endLine":1,"title":"название","explanation":"причина","original":"точные новые строки","replacement":"замена","rule":"rule или пусто"}]}

notes максимум 8, comments максимум 12, fixes максимум 8.

MR: ${mr.title}
DESCRIPTION: ${(mr.description || "").slice(0, 2000)}
${rulesPrompt(rules)}
${blocks.join("\n\n")}`;
}

function compactFileBlock(file, maxDiff = 7_000) {
  const flowHint = file.flowParent
    ? `depth ${file.flowDepth}; after ${file.flowParent}; ${file.flowReason || "dependency"}`
    : "flow root or disconnected change";
  return `FILE: ${file.path}\nCATEGORY: ${file.category}\nFLOW: ${flowHint}\nDIFF:\n${String(file.diff || "").slice(0, maxDiff)}`;
}

function changedLines(diff, maxChars = 2_500) {
  return String(diff || "").split("\n")
    .filter((line) => line.startsWith("@@") || ((line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---")))
    .join("\n")
    .slice(0, maxChars);
}

function compactRuleChecklist(rules, files, maxChars = 1_200) {
  const haystack = `${files.map((file) => `${file.path}\n${changedLines(file.diff, 1_500)}`).join("\n")}`.toLowerCase();
  const blocks = [];
  let remaining = maxChars;
  for (const rule of rules) {
    if (remaining <= 80) break;
    const candidates = String(rule.content || "").split(/\r?\n/)
      .map((line) => line.replace(/^\s*[-*]\s*/, "").trim())
      .filter((line) => line.length > 12 && line.length < 240);
    const ranked = candidates.map((line) => {
      const words = line.toLowerCase().match(/[a-zа-яё_]{4,}/g) || [];
      return { line, score: words.reduce((score, word) => score + (haystack.includes(word) ? 1 : 0), 0) };
    }).sort((a, b) => b.score - a.score);
    const criteria = ranked.filter((item, index) => item.score > 0 || index < 1).slice(0, 3).map((item) => item.line);
    const block = `RULE ${rule.name}: ${rule.description || "проектное правило"}${criteria.length ? `\n- ${criteria.join("\n- ")}` : ""}`;
    blocks.push(block.slice(0, remaining));
    remaining -= block.length;
  }
  return blocks.length ? `\nКРИТЕРИИ ИЗ .cursor/rules:\n${blocks.join("\n")}` : "";
}

export function buildCursorPrompt(mr, files, rules) {
  let remaining = 10_000;
  const blocks = files.map((file) => {
    const changes = changedLines(file.diff, Math.max(500, Math.floor(remaining / Math.max(1, files.length))));
    remaining -= changes.length;
    return `FILE ${file.path}; category=${file.category}; depth=${file.flowDepth ?? "?"}; after=${file.flowParent || "ROOT"}\nCHANGES:\n${changes}`;
  });
  return `Ответь только компактным JSON без markdown. Не используй инструменты или workspace.
{"summary":"2 предложения на русском","focus":["до 5 проверок"],"order":["каждый FILE ровно один раз"],"files":[{"path":"FILE","summary":"1 предложение","risk":"риск или пусто","issues":[{"line":1,"severity":"warning|error","comment":"очевидный дефект","original":"точная новая строка или пусто","replacement":"безопасная замена или пусто","rule":"правило или пусто"}]}]}

Начни с ROOT route/handler/job, затем after по глубине; константы и типы после логики. Не более 2 issues на файл. Не выдумывай дефекты; если их нет, issues пустой. original/replacement — только для однозначной правки.${compactRuleChecklist(rules, files, 1_500)}

MR: ${mr.title}
${blocks.join("\n\n")}`;
}

export function buildSuggestionsPrompt(mr, files, rules) {
  let remaining = 12_000;
  const blocks = files.map((file) => {
    const changes = changedLines(file.diff, Math.max(700, Math.floor(remaining / Math.max(1, files.length))));
    remaining -= changes.length;
    return `FILE ${file.path}\nCHANGES:\n${changes}`;
  });
  return `Ответь только компактным JSON без markdown. Не используй инструменты или workspace.
{"files":[{"path":"FILE","summary":"что можно улучшить или что всё хорошо","risk":"риск или пусто","issues":[{"line":1,"severity":"info|warning|error","kind":"idea|defect","confidence":0.7,"comment":"понятное предложение или вопрос на подумать","original":"точные новые строки или пусто","replacement":"безопасная улучшенная версия или пусто","rule":"правило или пусто"}]}]}

Это отдельный exploratory-проход с более мягким порогом, чем основное ревью. Ищи не только дефекты, но и обоснованные идеи на подумать: упрощение потока, читаемость, типизацию, наблюдаемость, граничные случаи и project rules. Идея должна опираться на конкретную изменённую строку и объяснять пользу или trade-off; не пиши общие советы. Для необязательных идей ставь kind=idea, severity=info и confidence 0.45–0.8. Для дефектов kind=defect и confidence выше. replacement давай только при однозначной безопасной правке и точном original; для остальных идей оставь оба поля пустыми — пользователь сможет запросить «Улучши». Максимум 2 issues на файл, допускается пустой массив.${compactRuleChecklist(rules, files, 1_800)}

MR: ${mr.title}
${blocks.join("\n\n")}`;
}

export function buildImprovementPrompt(mr, files, issue, rules) {
  let remaining = 18_000;
  const blocks = files.map((file) => {
    const changes = changedLines(file.diff, Math.max(900, Math.floor(remaining / Math.max(1, files.length))));
    remaining -= changes.length;
    return `FILE ${file.path}\nCHANGES:\n${changes}`;
  });
  return `Ответь только компактным JSON без markdown. Не используй инструменты или workspace.
{"title":"короткое название улучшения","summary":"что и почему меняется","files":[{"path":"FILE","issues":[{"line":1,"severity":"info","comment":"часть улучшения","original":"точные новые строки","replacement":"полная безопасная замена","rule":"правило или пусто"}]}]}

Пользователь попросил реализовать конкретную идею AI:
FILE: ${issue.path}
LINE: ${Number(issue.line) || "не указана"}
IDEA: ${String(issue.body || "").slice(0, 2_000)}

Подготовь применимый patch. Он может затронуть несколько FILE из MR, если это действительно нужно для целостного улучшения. Не добавляй несвязанные рефакторинги. Каждый original обязан дословно соответствовать новым строкам diff, line — номер первой строки original, replacement — готовый код. Если безопасный patch нельзя построить из доступного контекста, верни files: []. Максимум 6 замен суммарно.${compactRuleChecklist(rules, files, 2_000)}

MR: ${mr.title}
${blocks.join("\n\n")}`;
}

function extractJson(text) {
  const trimmed = String(text || "").trim();
  try { return JSON.parse(trimmed); } catch {}
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return JSON.parse(fenced[1]);
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
  throw new Error("AI returned no JSON object");
}

export function normalizeAnalysis(value, files, rules = []) {
  const paths = new Set(files.map((file) => file.path));
  const requestedOrder = Array.isArray(value.order) ? value.order : value.orderedPaths;
  const orderedPaths = Array.isArray(requestedOrder) ? requestedOrder.filter((p) => paths.has(p)) : [];
  for (const file of files) if (!orderedPaths.includes(file.path)) orderedPaths.push(file.path);
  const notes = Array.isArray(value.notes) ? value.notes : value.files;
  const aiFiles = new Map((Array.isArray(notes) ? notes : [])
    .filter((item) => paths.has(item.path))
    .map((item) => [item.path, item]));
  const groupByPath = (items) => {
    const grouped = new Map();
    for (const item of Array.isArray(items) ? items : []) {
      if (!paths.has(item.path)) continue;
      if (!grouped.has(item.path)) grouped.set(item.path, []);
      grouped.get(item.path).push(item);
    }
    return grouped;
  };
  const commentsByPath = groupByPath(value.comments);
  const fixesByPath = groupByPath(value.fixes);
  return {
    source: "ai",
    summary: String(value.summary || "Анализ готов."),
    focusAreas: (Array.isArray(value.focus) ? value.focus : value.focusAreas || []).map(String).slice(0, 8),
    orderedPaths,
    appliedRules: rules.map(({ name, description, globs, matchedPaths, truncated }) => ({ name, description, globs, matchedPaths, truncated })),
    files: files.map((file) => {
      const item = aiFiles.get(file.path) || {};
      const local = file.analysis || {};
      return {
      path: file.path,
      category: String(item.category || local.category || file.category || "other"),
      importance: Number(item.importance || local.importance) || 1,
      rationale: String(item.rationale || local.rationale || ""),
      summary: String(item.summary || local.summary || ""),
      risk: String(item.risk || local.risk || ""),
      rulesApplied: rules.filter((rule) => rule.reviewRule || rule.alwaysApply || rule.matchedPaths.includes(file.path)).map((rule) => rule.name),
      comments: [...(Array.isArray(item.comments) ? item.comments : []), ...(commentsByPath.get(file.path) || [])].slice(0, 10).map((comment) => ({
        line: Number(comment.line) || null,
        side: comment.side === "old" ? "old" : "new",
        severity: ["info", "warning", "error"].includes(comment.severity) ? comment.severity : "info",
        body: String(comment.body || ""),
        rule: String(comment.rule || "").slice(0, 120),
        kind: comment.kind === "idea" ? "idea" : "defect",
        confidence: Math.max(0, Math.min(1, Number(comment.confidence) || (comment.kind === "idea" ? 0.6 : 0.9)))
      })).filter((comment) => comment.body),
      fixes: [...(Array.isArray(item.fixes) ? item.fixes : []), ...(fixesByPath.get(file.path) || [])].slice(0, 5).map((fix) => canonicalizeFix(file, {
        startLine: Number(fix.startLine) || null,
        endLine: Number(fix.endLine || fix.startLine) || null,
        title: String(fix.title || "Предлагаемое исправление"),
        explanation: String(fix.explanation || ""),
        original: String(fix.original || ""),
        replacement: String(fix.replacement ?? ""),
        rule: String(fix.rule || "").slice(0, 120)
      })).filter((fix) => fix && fix.startLine && fix.endLine >= fix.startLine && fix.original !== fix.replacement)
    };
    })
  };
}

async function runCursor(prompt, config, model = config.cursorModel, timeout = 45_000) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "mr-reviewer-ai-"));
  const args = ["--trust", "--print", "--mode", "ask", "--output-format", "json"];
  if (model) args.push("--model", model);
  args.push(prompt);
  try {
    const { stdout } = await execFileWithClosedInput(config.cursorCommand || "cursor-agent", args, {
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      cwd: workspace,
      env: { ...process.env, NO_COLOR: "1" }
    });
    try {
      const envelope = JSON.parse(String(stdout || "").trim());
      if (envelope.type === "result" && typeof envelope.result === "string") return envelope.result;
    } catch {}
    return stdout;
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

async function runCursorJson(prompt, config) {
  let text;
  try {
    text = await runCursor(prompt, config, config.cursorModel, 75_000);
  } catch (error) {
    const problem = cursorStatusProblem(`${error.stdout || ""}\n${error.stderr || ""}`);
    if (problem) throw safeCursorError(problem);
    if (error.killed || error.signal || error.code === "ENOENT") throw error;
    text = await runCursor(prompt, config, config.cursorModel, 75_000);
  }
  try {
    return extractJson(text);
  } catch (error) {
    if (!(error instanceof SyntaxError) && !/AI returned no JSON/i.test(String(error.message || ""))) throw error;
    return extractJson(await runCursor(prompt, config, config.cursorModel, 75_000));
  }
}

function unpackCompactReview(value, files) {
  const notes = [];
  const comments = [];
  const fixes = [];
  for (const item of Array.isArray(value.files) ? value.files : []) {
    const file = files.find((candidate) => candidate.path === item.path);
    if (!file) continue;
    notes.push({ path: file.path, summary: item.summary || "AI проверил изменённые строки.", risk: item.risk || "", rationale: "Точечный AI-анализ изменений" });
    for (const issue of Array.isArray(item.issues) ? item.issues : []) {
      const line = Number(issue.line) || null;
      const body = String(issue.comment || issue.body || "");
      if (line && body) comments.push({ path: file.path, line, side: "new", severity: issue.severity, body, rule: issue.rule, kind: issue.kind, confidence: issue.confidence });
      const original = String(issue.original || "");
      const replacement = String(issue.replacement || "");
      if (line && original && original !== replacement) fixes.push({ path: file.path, startLine: line, endLine: line, title: body || "Предлагаемое исправление", explanation: body, original, replacement, rule: issue.rule });
    }
  }
  return { notes, comments, fixes };
}

function canonicalizeFix(file, fix) {
  let startLine = Number(fix.startLine);
  const original = String(fix.original || "").replace(/\r\n/g, "\n");
  if (!startLine || !original) return null;
  const originalLines = original.split("\n");
  const after = (file.after || []).filter((line) => line.newLine).sort((a, b) => a.newLine - b.newLine);
  const byLine = new Map(after.map((line) => [line.newLine, line.content]));
  let actualLines = originalLines.map((_, index) => byLine.get(startLine + index));
  const matches = [];
  if (actualLines.some((line) => line == null) || actualLines.some((line, index) => line.trim() !== originalLines[index].trim())) {
    for (let index = 0; index <= after.length - originalLines.length; index += 1) {
      const slice = after.slice(index, index + originalLines.length);
      if (slice.some((line, offset) => offset && line.newLine !== slice[0].newLine + offset)) continue;
      const candidate = slice.map((line) => line.content);
      if (candidate.every((line, offset) => line.trim() === originalLines[offset].trim())) matches.push({ startLine: slice[0].newLine, lines: candidate });
    }
    if (matches.length !== 1) return null;
    startLine = matches[0].startLine;
    actualLines = matches[0].lines;
  }
  const actual = actualLines.join("\n");
  let replacement = String(fix.replacement ?? "").replace(/\r\n/g, "\n");
  if (actual !== original) {
    const originalIndent = originalLines.find((line) => line.trim())?.match(/^\s*/)?.[0] || "";
    const actualIndent = actualLines.find((line) => line.trim())?.match(/^\s*/)?.[0] || "";
    replacement = replacement.split("\n").map((line) => !line.trim()
      ? line
      : `${actualIndent}${line.startsWith(originalIndent) ? line.slice(originalIndent.length) : line.trimStart()}`).join("\n");
  }
  return { ...fix, startLine, endLine: startLine + originalLines.length - 1, original: actual, replacement };
}

async function analyzeWithCursor(mr, files, config, rules) {
  const prompt = buildCursorPrompt(mr, files, rules);
  const value = await runCursorJson(prompt, config);
  const { notes, comments, fixes } = unpackCompactReview(value, files);
  const local = heuristicAnalysis(mr, files);
  const combined = {
    summary: value.summary || local.summary,
    focus: value.focus || local.focusAreas,
    // The call graph is deterministic and must not be reversed by a model.
    order: local.orderedPaths,
    notes,
    comments,
    fixes
  };
  return normalizeAnalysis(combined, files, rules);
}

async function runOpenAi(prompt, config) {
  if (!config.openaiApiKey || !config.openaiModel) throw new Error("OpenAI-compatible key and model are required");
  const url = `${config.openaiBaseUrl.replace(/\/$/, "")}/chat/completions`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.openaiApiKey}` },
    body: JSON.stringify({ model: config.openaiModel, temperature: 0.1, response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] }),
    signal: AbortSignal.timeout(180_000)
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error?.message || `AI HTTP ${response.status}`);
  return payload.choices?.[0]?.message?.content;
}

export async function suggestReviewChanges(mr, files, config, rules = []) {
  if (!files.length) return { files: [] };
  if (config.aiProvider === "heuristic") throw safeCursorError("В настройках выбран локальный режим без AI.");
  try {
    const prompt = buildSuggestionsPrompt(mr, files, rules);
    const value = config.aiProvider === "cursor"
      ? await runCursorJson(prompt, config)
      : extractJson(await runOpenAi(prompt, config));
    const { notes, comments, fixes } = unpackCompactReview(value, files);
    const analysis = normalizeAnalysis({
      summary: "Дополнительные предложения AI",
      focus: [],
      order: files.map((file) => file.path),
      notes,
      comments,
      fixes
    }, files, rules);
    return { files: analysis.files };
  } catch (error) {
    if (error.userMessage) throw error;
    const problem = cursorStatusProblem(`${error.stdout || ""}\n${error.stderr || ""}`);
    if (problem) throw safeCursorError(problem);
    if (error.code === "ENOENT") throw safeCursorError("Команда Cursor Agent CLI не найдена. Проверьте настройку команды.");
    if (error.killed || error.signal) throw safeCursorError("Cursor Agent не завершил поиск предложений за 75 секунд.");
    throw safeCursorError("Не удалось получить предложения AI. Повторите запрос через несколько секунд.");
  }
}

export async function improveReviewSuggestion(mr, files, issue, config, rules = []) {
  if (!files.length) return { title: "Улучшение", summary: "Нет доступных файлов для изменения.", fixes: [] };
  if (config.aiProvider === "heuristic") throw safeCursorError("В настройках выбран локальный режим без AI.");
  try {
    const prompt = buildImprovementPrompt(mr, files, issue, rules);
    const value = config.aiProvider === "cursor"
      ? await runCursorJson(prompt, config)
      : extractJson(await runOpenAi(prompt, config));
    const { notes, comments, fixes } = unpackCompactReview(value, files);
    const analysis = normalizeAnalysis({
      summary: value.summary || "AI подготовил вариант улучшения.",
      focus: [],
      order: files.map((file) => file.path),
      notes,
      comments,
      fixes
    }, files, rules);
    return {
      title: String(value.title || "AI-улучшение").slice(0, 120),
      summary: String(value.summary || "AI подготовил вариант изменения.").slice(0, 2_000),
      fixes: analysis.files.flatMap((file) => file.fixes.map((fix) => ({ path: file.path, ...fix }))).slice(0, 6)
    };
  } catch (error) {
    if (error.userMessage) throw error;
    const problem = cursorStatusProblem(`${error.stdout || ""}\n${error.stderr || ""}`);
    if (problem) throw safeCursorError(problem);
    if (error.code === "ENOENT") throw safeCursorError("Команда Cursor Agent CLI не найдена. Проверьте настройку команды.");
    if (error.killed || error.signal) throw safeCursorError("Cursor Agent не завершил подготовку улучшения за 75 секунд.");
    throw safeCursorError("Не удалось подготовить AI-улучшение. Повторите запрос через несколько секунд.");
  }
}

export async function analyzeReview(mr, files, config, rules = []) {
  if (config.aiProvider === "heuristic") {
    const fallback = heuristicAnalysis(mr, files);
    fallback.appliedRules = [];
    fallback.availableRules = rules.map(({ name, description, globs, matchedPaths, truncated }) => ({ name, description, globs, matchedPaths, truncated }));
    return fallback;
  }
  const prompt = buildPrompt(mr, files, rules);
  try {
    let text;
    let defaultModelFallback = false;
    if (config.aiProvider === "cursor") {
      return await analyzeWithCursor(mr, files, config, rules);
    } else {
      text = await runOpenAi(prompt, config);
    }
    const analysis = normalizeAnalysis(extractJson(text), files, rules);
    if (defaultModelFallback) {
      analysis.notice = `Модель «${config.cursorModel}» не запустилась — использована модель Cursor по умолчанию. Можно очистить поле модели в настройках.`;
    }
    return analysis;
  } catch (error) {
    const fallback = heuristicAnalysis(mr, files);
    const timedOut = error.killed || error.signal;
    const invalidJson = error instanceof SyntaxError || /AI returned no JSON/i.test(String(error.message || ""));
    fallback.warning = error.userMessage
      || (error.code === "ENOENT" ? "Команда Cursor Agent CLI не найдена. Проверьте поле «Команда» или установите cursor-agent." : "")
      || (timedOut ? "Cursor Agent не завершил анализ за 75 секунд." : "")
      || (invalidJson ? "Cursor ответил, но не вернул корректный JSON для интерфейса." : "")
      || "AI-анализ не запустился. Сейчас показана локальная сортировка по графу вызовов.";
    fallback.warningHint = config.aiProvider === "cursor"
      ? error.userMessage
        ? "Исправьте указанную проблему и нажмите «Повторить AI»."
        : timedOut
          ? "Авторизация работает. Выберите gpt-5.4-mini-none или auto и нажмите «Повторить AI»."
          : invalidJson
            ? "Нажмите «Повторить AI»; если ошибка повторится, выберите composer-2.5-fast или auto."
            : "Проверьте cursor-agent status и выбранную модель, затем нажмите «Повторить AI»."
      : "Проверьте адрес API, ключ и модель, затем нажмите «Повторить AI».";
    fallback.retryable = true;
    fallback.appliedRules = [];
    fallback.availableRules = rules.map(({ name, description, globs, matchedPaths, truncated }) => ({ name, description, globs, matchedPaths, truncated }));
    return fallback;
  }
}
