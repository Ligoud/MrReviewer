import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { heuristicAnalysis } from "./review.js";
import { rulesPrompt } from "./rules.js";

const execFileAsync = promisify(execFile);

function buildPrompt(mr, files, rules) {
  let budget = 52_000;
  const blocks = [];
  for (const file of files) {
    if (budget <= 0) break;
    const snippet = file.diff.slice(0, Math.min(9_000, budget));
    blocks.push(`FILE: ${file.path}\nCATEGORY_HINT: ${file.category}\nDIFF:\n${snippet}`);
    budget -= snippet.length;
  }
  return `Ты — старший разработчик и проводишь ревью Merge Request. Ответь ТОЛЬКО валидным JSON без markdown.

Цель: объяснить изменение простым языком, сначала показать бизнес-логику, а файлы бизнес-потока выстроить от точки входа к более глубоким вызовам. Конфиги, константы, типы, тесты и generated-файлы должны идти после логики. Не выдумывай проблемы. Комментарии предлагай только для конкретных дефектов или существенных рисков. Исправления предлагай только когда дефект очевиден, replacement однозначен и не меняет продуктовые требования. Для стилистики, спорных решений и неполного контекста fix не создавай.

JSON schema:
{
  "summary": "общее резюме MR на русском",
  "focusAreas": ["что особенно проверить"],
  "orderedPaths": ["каждый путь ровно один раз, в порядке ревью"],
  "files": [{
    "path": "точный путь",
    "category": "entrypoint|business|integration|data|ui|other|test|config|types|docs|generated",
    "importance": 1,
    "rationale": "почему файл расположен здесь",
    "summary": "понятное описание изменения",
    "risk": "главный риск или 'Явных рисков не видно'",
    "comments": [{"line": 1, "side": "new|old", "severity": "info|warning|error", "body": "комментарий", "rule": "имя .mdc или пустая строка"}],
    "fixes": [{
      "startLine": 1,
      "endLine": 1,
      "title": "краткое название очевидного исправления",
      "explanation": "почему это точно нужно исправить",
      "original": "точный исходный текст новых строк без префикса +",
      "replacement": "полный текст замены",
      "rule": "имя нарушенного .mdc"
    }]
  }]
}

MR TITLE: ${mr.title}
MR DESCRIPTION: ${(mr.description || "").slice(0, 4000)}

${rulesPrompt(rules)}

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

function normalizeAnalysis(value, files, rules = []) {
  const paths = new Set(files.map((file) => file.path));
  const orderedPaths = Array.isArray(value.orderedPaths) ? value.orderedPaths.filter((p) => paths.has(p)) : [];
  for (const file of files) if (!orderedPaths.includes(file.path)) orderedPaths.push(file.path);
  return {
    source: "ai",
    summary: String(value.summary || "Анализ готов."),
    focusAreas: Array.isArray(value.focusAreas) ? value.focusAreas.map(String).slice(0, 8) : [],
    orderedPaths,
    appliedRules: rules.map(({ name, description, globs, matchedPaths, truncated }) => ({ name, description, globs, matchedPaths, truncated })),
    files: Array.isArray(value.files) ? value.files.filter((item) => paths.has(item.path)).map((item) => ({
      path: item.path,
      category: String(item.category || "other"),
      importance: Number(item.importance) || 1,
      rationale: String(item.rationale || ""),
      summary: String(item.summary || ""),
      risk: String(item.risk || ""),
      rulesApplied: rules.filter((rule) => rule.reviewRule || rule.alwaysApply || rule.matchedPaths.includes(item.path)).map((rule) => rule.name),
      comments: Array.isArray(item.comments) ? item.comments.slice(0, 10).map((comment) => ({
        line: Number(comment.line) || null,
        side: comment.side === "old" ? "old" : "new",
        severity: ["info", "warning", "error"].includes(comment.severity) ? comment.severity : "info",
        body: String(comment.body || ""),
        rule: String(comment.rule || "").slice(0, 120)
      })).filter((comment) => comment.body) : [],
      fixes: Array.isArray(item.fixes) ? item.fixes.slice(0, 5).map((fix) => ({
        startLine: Number(fix.startLine) || null,
        endLine: Number(fix.endLine || fix.startLine) || null,
        title: String(fix.title || "Предлагаемое исправление"),
        explanation: String(fix.explanation || ""),
        original: String(fix.original || ""),
        replacement: String(fix.replacement ?? ""),
        rule: String(fix.rule || "").slice(0, 120)
      })).filter((fix) => fix.startLine && fix.endLine >= fix.startLine && fix.original !== fix.replacement) : []
    })) : []
  };
}

async function runCursor(prompt, config, model = config.cursorModel) {
  const args = ["--print", "--mode", "ask", "--output-format", "text"];
  if (model) args.push("--model", model);
  args.push(prompt);
  const { stdout } = await execFileAsync(config.cursorCommand || "cursor-agent", args, {
    timeout: 180_000,
    maxBuffer: 4 * 1024 * 1024,
    cwd: process.cwd(),
    env: { ...process.env, NO_COLOR: "1" }
  });
  return stdout;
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
      try {
        text = await runCursor(prompt, config);
      } catch (error) {
        if (!config.cursorModel) throw error;
        text = await runCursor(prompt, config, "");
        defaultModelFallback = true;
      }
    } else {
      text = await runOpenAi(prompt, config);
    }
    const analysis = normalizeAnalysis(extractJson(text), files, rules);
    if (defaultModelFallback) {
      analysis.notice = `Модель «${config.cursorModel}» не запустилась — использована модель Cursor по умолчанию. Можно очистить поле модели в настройках.`;
    }
    return analysis;
  } catch {
    const fallback = heuristicAnalysis(mr, files);
    fallback.warning = "AI-анализ не запустился. Сейчас показана локальная сортировка по типам файлов и импортам.";
    fallback.warningHint = config.aiProvider === "cursor"
      ? "Проверьте вход в Cursor и имя модели, затем нажмите «Повторить AI»."
      : "Проверьте адрес API, ключ и модель, затем нажмите «Повторить AI».";
    fallback.retryable = true;
    fallback.appliedRules = [];
    fallback.availableRules = rules.map(({ name, description, globs, matchedPaths, truncated }) => ({ name, description, globs, matchedPaths, truncated }));
    return fallback;
  }
}
