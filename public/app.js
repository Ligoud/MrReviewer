const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const state = {
  settings: null,
  session: null,
  drafts: [],
  fixes: [],
  views: loadViewPreferences(),
  analyzing: false,
  suggesting: false,
  improving: false,
  improvement: null,
  fileEditor: null,
  activeWorkspace: "review",
  searchMatches: [],
  searchIndex: -1,
  collapseAll: false
};

const categoryLabels = {
  entrypoint: "Точка входа", business: "Бизнес-логика", integration: "Интеграция", data: "Данные",
  ui: "Интерфейс", test: "Тесты", config: "Настройки", types: "Типы", docs: "Документация",
  generated: "Сгенерировано", other: "Прочее"
};

function esc(value = "") {
  return String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]);
}

function loadViewPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem("mr-reviewer:views") || "null");
    if (saved && ["before", "after", "diff"].some((key) => saved[key])) {
      return { before: Boolean(saved.before), after: Boolean(saved.after), diff: Boolean(saved.diff) };
    }
  } catch {}
  return { before: true, after: true, diff: true };
}

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { "Content-Type": "application/json", ...options.headers } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 207) {
    const error = new Error(payload.error || `HTTP ${response.status}`);
    error.code = payload.code || "";
    error.path = payload.path || "";
    error.line = Number(payload.line) || null;
    throw error;
  }
  return payload;
}

function toast(message, type = "") {
  const node = $("#toast");
  node.textContent = message;
  node.className = `toast ${type}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add("hidden"), 5200);
}

function setScreen(name) {
  for (const id of ["landing", "loading", "review"]) $(`#${id}`).classList.toggle("hidden", id !== name);
}

function openModal(id) {
  $("#modalBackdrop").classList.remove("hidden");
  for (const modal of $$(".modal")) modal.classList.toggle("hidden", modal.id !== id);
}

function closeModal() {
  $("#modalBackdrop").classList.add("hidden");
  for (const modal of $$(".modal")) modal.classList.add("hidden");
}

async function loadSettings() {
  const health = await request("/api/health");
  state.settings = health.settings;
  const ready = health.settings.gitlabUrl && health.settings.hasGitlabToken;
  const status = $("#connectionStatus");
  status.classList.toggle("ready", ready);
  status.innerHTML = `<i></i>${ready ? "GitLab подключён" : "Нужна настройка GitLab"}`;
  $("#projectHint").textContent = health.settings.gitlabProject
    ? `Проект по умолчанию: ${health.settings.gitlabProject}`
    : "Можно вставить полную ссылку на MR";
  fillSettingsForm();
}

function fillSettingsForm() {
  if (!state.settings) return;
  const form = $("#settingsForm");
  for (const [key, value] of Object.entries(state.settings)) {
    if (key.startsWith("has")) continue;
    if (form.elements[key]) form.elements[key].value = value || "";
  }
  form.elements.gitlabToken.value = "";
  form.elements.openaiApiKey.value = "";
  updateProviderFields();
}

function updateProviderFields() {
  const provider = $("#settingsForm").elements.aiProvider.value;
  for (const block of $$("[data-provider]")) block.classList.toggle("hidden", block.dataset.provider !== provider);
}

async function saveSettings(event) {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const data = Object.fromEntries(form.entries());
  if (!data.gitlabToken) delete data.gitlabToken;
  if (!data.openaiApiKey) delete data.openaiApiKey;
  try {
    state.settings = await request("/api/settings", { method: "PUT", body: JSON.stringify(data) });
    await loadSettings();
    closeModal();
    toast("Настройки сохранены локально", "success");
  } catch (error) { toast(error.message, "error"); }
}

async function loadReview(reference, demo = false) {
  setScreen("loading");
  $("#loadingTitle").textContent = demo ? "Готовим демонстрацию" : "Загружаем Merge Request";
  $("#loadingText").textContent = demo ? "Собираем пример потока ревью…" : "Получаем изменения из GitLab…";
  try {
    let session = await request(demo ? "/api/reviews/demo" : "/api/reviews/load", {
      method: "POST", body: JSON.stringify(demo ? {} : { reference })
    });
    state.session = session;
    state.improvement = null;
    state.fileEditor = null;
    state.activeWorkspace = "review";
    restoreDrafts();
    renderReview();
    setScreen("review");
    await analyzeCurrent();
  } catch (error) {
    setScreen("landing");
    toast(error.message, "error");
    if (/настрой|PAT|GitLab URL/i.test(error.message)) openModal("settingsModal");
  }
}

async function analyzeCurrent() {
  if (!state.session || state.analyzing) return;
  state.analyzing = true;
  state.aiStartedAt = Date.now();
  clearInterval(state.aiTimer);
  const updateAiProgress = () => {
    const elapsed = Math.floor((Date.now() - state.aiStartedAt) / 1000);
    const progress = $("#aiProgress em");
    if (progress) progress.textContent = `${elapsed} сек`;
  };
  state.aiTimer = setInterval(updateAiProgress, 1000);
  updateAiProgress();
  const retry = $("#retryAiButton");
  if (retry) { retry.disabled = true; retry.textContent = "AI анализирует…"; }
  $("#summaryCard")?.classList.add("is-analyzing");
  try {
    const session = await request(`/api/reviews/${state.session.id}/analyze`, { method: "POST", body: "{}" });
    state.session = session;
    renderReview();
    if (session.analysis?.warning) toast("AI не запустился — оставил локальную сортировку", "error");
    else if (session.analysis?.notice) toast(session.analysis.notice, "success");
    else toast("AI-анализ и порядок файлов обновлены", "success");
  } catch (error) {
    toast(`Не удалось повторить AI-анализ: ${error.message}`, "error");
  } finally {
    clearInterval(state.aiTimer);
    state.aiTimer = null;
    state.analyzing = false;
    $("#summaryCard")?.classList.remove("is-analyzing");
  }
}

async function requestSuggestions(path = "") {
  if (!state.session || state.analyzing || state.suggesting) return;
  state.suggesting = true;
  const buttons = path
    ? $$(`.file-suggestions-button[data-path="${CSS.escape(path)}"]`)
    : [$("#globalSuggestionsButton")].filter(Boolean);
  for (const button of buttons) { button.disabled = true; button.textContent = "✦ AI думает…"; }
  try {
    const payload = await request(`/api/reviews/${state.session.id}/suggestions`, { method: "POST", body: JSON.stringify(path ? { path } : {}) });
    state.session = payload.session;
    renderReview();
    const total = payload.added.commentsAdded + payload.added.fixesAdded;
    if (total) toast(`AI добавил: ${payload.added.commentsAdded} замечаний, ${payload.added.fixesAdded} исправлений`, "success");
    else toast(path ? "AI не нашёл дополнительных предложений для файла" : "AI не нашёл дополнительных предложений для MR", "success");
  } catch (error) {
    toast(`Не удалось получить предложения AI: ${error.message}`, "error");
  } finally {
    state.suggesting = false;
    for (const button of buttons) { button.disabled = false; button.textContent = "✦ Идеи AI"; }
  }
}

async function refreshReview() {
  if (!state.session || state.analyzing) return;
  setScreen("loading");
  $("#loadingTitle").textContent = "Обновляем Merge Request";
  $("#loadingText").textContent = "Забираем свежий diff из GitLab…";
  try {
    const previousFixes = [...state.fixes];
    state.session = await request(`/api/reviews/${state.session.id}/refresh`, { method: "POST", body: "{}" });
    restoreDrafts();
    const reconciled = reconcileFixes(previousFixes.length ? previousFixes : state.fixes, state.session);
    state.fixes = reconciled.fixes;
    saveFixes();
    state.improvement = null;
    state.fileEditor = null;
    state.activeWorkspace = "review";
    renderReview();
    setScreen("review");
    await analyzeCurrent();
    if (reconciled.removed) toast(`${reconciled.removed} устаревших исправлений убрано после обновления MR`, "error");
    else if (reconciled.reanchored) toast(`${reconciled.reanchored} исправлений привязано к свежим строкам MR`, "success");
  } catch (error) {
    setScreen("review");
    toast(`Не удалось обновить MR: ${error.message}`, "error");
  }
}

function reconcileFixes(fixes, session) {
  const result = [];
  let removed = 0;
  let reanchored = 0;
  for (const fix of fixes) {
    const file = session.files.find((item) => (item.newPath || item.path) === fix.path && !item.deleted);
    if (!file) { removed += 1; continue; }
    const lines = (file.after || []).filter((line) => line.newLine).sort((a, b) => a.newLine - b.newLine);
    const originalLines = String(fix.original || "").replace(/\r\n/g, "\n").split("\n");
    const candidates = [];
    for (let index = 0; index <= lines.length - originalLines.length; index += 1) {
      const slice = lines.slice(index, index + originalLines.length);
      if (slice.some((line, offset) => offset && line.newLine !== slice[0].newLine + offset)) continue;
      const actual = slice.map((line) => line.content);
      const exact = actual.every((line, offset) => line === originalLines[offset]);
      const indentOnly = actual.every((line, offset) => line.trim() === originalLines[offset].trim());
      if (exact || indentOnly) candidates.push({ line: slice[0].newLine, actual: actual.join("\n"), indentOnly });
    }
    const atSameLine = candidates.find((candidate) => candidate.line === fix.startLine);
    const candidate = atSameLine || (candidates.length === 1 ? candidates[0] : null);
    if (!candidate) { removed += 1; continue; }
    const next = { ...fix, startLine: candidate.line, endLine: candidate.line + originalLines.length - 1, original: candidate.actual };
    if (candidate.indentOnly && candidate.actual !== fix.original) {
      const fromIndent = originalLines.find((line) => line.trim())?.match(/^\s*/)?.[0] || "";
      const toIndent = candidate.actual.split("\n").find((line) => line.trim())?.match(/^\s*/)?.[0] || "";
      next.replacement = String(fix.replacement).split(/\r?\n/).map((line) => !line.trim() ? line : `${toIndent}${line.startsWith(fromIndent) ? line.slice(fromIndent.length) : line.trimStart()}`).join("\n");
    }
    if (next.startLine !== fix.startLine || next.original !== fix.original) reanchored += 1;
    result.push(next);
  }
  return { fixes: result, removed, reanchored };
}

function renderWorkspaceTabs() {
  const improvementTab = $("#improvementWorkspaceTab");
  const editorTab = $("#fileEditorWorkspaceTab");
  improvementTab.classList.toggle("hidden", !state.improvement);
  $("span", improvementTab).textContent = state.improvement?.title || "✦ AI-улучшение";
  editorTab.classList.toggle("hidden", !state.fileEditor);
  $("span", editorTab).textContent = state.fileEditor ? `⌘ ${state.fileEditor.path}` : "⌘ Редактор файла";
  $("#mainWorkspaceTab").classList.toggle("active", state.activeWorkspace === "review");
  improvementTab.classList.toggle("active", state.activeWorkspace === "improvement");
  editorTab.classList.toggle("active", state.activeWorkspace === "editor");
}

function showWorkspace(name) {
  state.activeWorkspace = name === "improvement" && state.improvement
    ? "improvement"
    : name === "editor" && state.fileEditor
      ? "editor"
      : "review";
  $("#mainReviewWorkspace").classList.toggle("hidden", state.activeWorkspace !== "review");
  $("#improvementWorkspace").classList.toggle("hidden", state.activeWorkspace !== "improvement");
  $("#fileEditorWorkspace").classList.toggle("hidden", state.activeWorkspace !== "editor");
  renderWorkspaceTabs();
}

function closeImprovement() {
  state.improvement = null;
  $("#improvementWorkspace").innerHTML = "";
  showWorkspace("review");
}

function closeFileEditor() {
  state.fileEditor = null;
  $("#fileEditorWorkspace").innerHTML = "";
  showWorkspace("review");
}

function splitEditorContent(content) {
  const normalized = String(content || "").replace(/\r\n/g, "\n");
  const endsWithNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (endsWithNewline) lines.pop();
  return { lines, endsWithNewline };
}

function applyQueuedFixesToContent(content, fixes) {
  const parsed = splitEditorContent(content);
  const lines = [...parsed.lines];
  for (const fix of [...fixes].sort((left, right) => right.startLine - left.startLine)) {
    const replacement = String(fix.replacement ?? "");
    lines.splice(fix.startLine - 1, fix.endLine - fix.startLine + 1, ...(replacement ? replacement.split(/\r?\n/) : []));
  }
  return lines.join("\n") + (parsed.endsWithNewline ? "\n" : "");
}

function buildFullFileFix(baseContent, editedContent, path) {
  const base = splitEditorContent(baseContent).lines;
  const edited = splitEditorContent(editedContent).lines;
  let prefix = 0;
  while (prefix < base.length && prefix < edited.length && base[prefix] === edited[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < base.length - prefix && suffix < edited.length - prefix && base[base.length - 1 - suffix] === edited[edited.length - 1 - suffix]) suffix += 1;
  if (prefix === base.length && prefix === edited.length) return null;
  const originalLines = base.slice(prefix, base.length - suffix);
  const replacementLines = edited.slice(prefix, edited.length - suffix);
  if (originalLines.length) return {
    path,
    startLine: prefix + 1,
    endLine: base.length - suffix,
    original: originalLines.join("\n"),
    replacement: replacementLines.join("\n")
  };
  if (!base.length) return null;
  if (prefix > 0) return {
    path,
    startLine: prefix,
    endLine: prefix,
    original: base[prefix - 1],
    replacement: [base[prefix - 1], ...replacementLines].join("\n")
  };
  return {
    path,
    startLine: 1,
    endLine: 1,
    original: base[0],
    replacement: [...replacementLines, base[0]].join("\n")
  };
}

async function openFileEditor(path, focusLine = 1, options = {}) {
  if (state.fileEditor?.path === path && !state.fileEditor.loading && !state.fileEditor.error) {
    state.fileEditor.focusLine = focusLine;
    state.fileEditor.conflict = state.fileEditor.conflict || Boolean(options.conflict);
    renderFileEditor();
    return showWorkspace("editor");
  }
  state.fileEditor = { path, focusLine, loading: true, content: "", baseContent: "", conflict: Boolean(options.conflict) };
  renderFileEditor();
  showWorkspace("editor");
  try {
    const payload = await request(`/api/reviews/${state.session.id}/file-content`, {
      method: "POST",
      body: JSON.stringify({ path })
    });
    const queued = state.fixes.filter((fix) => fix.path === path);
    state.fileEditor = {
      path,
      focusLine,
      loading: false,
      baseContent: payload.file.content,
      content: applyQueuedFixesToContent(payload.file.content, queued),
      initialContent: applyQueuedFixesToContent(payload.file.content, queued),
      ref: payload.file.ref,
      conflict: Boolean(options.conflict)
    };
  } catch (error) {
    state.fileEditor = { ...state.fileEditor, loading: false, error: error.message };
  }
  renderFileEditor();
  renderWorkspaceTabs();
}

function updateEditorChrome() {
  const editor = state.fileEditor;
  const textarea = $("#fullFileEditor");
  if (!editor || !textarea) return;
  editor.content = textarea.value;
  const lineCount = textarea.value.split("\n").length;
  $("#fileEditorGutter").textContent = Array.from({ length: lineCount }, (_, index) => index + 1).join("\n");
  const before = textarea.value.slice(0, textarea.selectionStart).split("\n");
  $("#editorCursorStatus").textContent = `Строка ${before.length}, столбец ${before.at(-1).length + 1}`;
  const dirty = editor.content !== editor.initialContent;
  $("#editorDirtyState").textContent = dirty ? "● Есть несохранённые изменения" : "Без несохранённых изменений";
  $("#editorDirtyState").classList.toggle("dirty", dirty);
}

function focusFileEditorLine(lineNumber) {
  const textarea = $("#fullFileEditor");
  if (!textarea) return;
  const lines = textarea.value.split("\n");
  const line = Math.max(1, Math.min(Number(lineNumber) || 1, lines.length));
  const offset = lines.slice(0, line - 1).reduce((total, value) => total + value.length + 1, 0);
  textarea.focus();
  textarea.setSelectionRange(offset, offset + (lines[line - 1]?.length || 0));
  textarea.scrollTop = Math.max(0, ((line - 1) / Math.max(1, lines.length - 1)) * (textarea.scrollHeight - textarea.clientHeight));
  $("#fileEditorGutter").scrollTop = textarea.scrollTop;
  updateEditorChrome();
}

function saveFileEditor() {
  const editor = state.fileEditor;
  if (!editor || editor.loading || editor.error) return;
  const textarea = $("#fullFileEditor");
  editor.content = textarea.value;
  const fix = buildFullFileFix(editor.baseContent, editor.content, editor.path);
  state.fixes = state.fixes.filter((item) => item.path !== editor.path);
  if (fix) {
    addFix({ ...fix, title: `Редактирование файла ${editor.path}`, explanation: "Изменено в полнофайловом редакторе", source: "manual" }, false, true);
  } else {
    saveFixes();
    renderFixes();
    updateTray();
  }
  editor.initialContent = editor.content;
  closeFileEditor();
  renderFixes();
  toast(fix ? "Изменения файла добавлены в черновик коммита" : "Изменений в файле нет", fix ? "success" : "");
}

function renderFileEditor() {
  const workspace = $("#fileEditorWorkspace");
  const editor = state.fileEditor;
  if (!editor) { workspace.innerHTML = ""; return; }
  if (editor.loading) {
    workspace.innerHTML = `<div class="improvement-loading"><div class="loader-orbit"><i></i><i></i><i></i></div><span class="eyebrow">IDE-редактор</span><h2>Загружаем полный файл</h2><p>${esc(editor.path)}</p></div>`;
    return;
  }
  if (editor.error) {
    workspace.innerHTML = `<div class="improvement-empty"><span class="eyebrow">IDE-редактор</span><h2>Файл не открылся</h2><p>${esc(editor.error)}</p><button data-editor-close class="secondary-button">Вернуться к ревью</button></div>`;
    $("[data-editor-close]", workspace).addEventListener("click", closeFileEditor);
    return;
  }
  const lineCount = editor.content.split("\n").length;
  workspace.innerHTML = `<header class="file-editor-header"><div><span class="eyebrow">Полный файл · ${esc(editor.ref || state.session.mr.sourceBranch)}</span><h2>${esc(editor.path)}</h2><p>Редактируйте файл как в IDE. Сохранение вычислит минимальный изменённый диапазон и добавит его в следующий коммит.</p></div><div class="editor-header-actions"><span id="editorDirtyState">Без несохранённых изменений</span><button data-editor-close class="text-button">Закрыть</button><button id="saveFullFileEditor" class="commit-button">${editor.conflict ? "Пересохранить исправление" : "Сохранить изменения"}</button></div></header>
    ${editor.conflict ? `<div class="editor-conflict-banner"><b>Файл изменился после первоначального исправления</b><span>Ниже открыта свежая версия файла с наложенным вариантом из вашей очереди. Проверьте код и нажмите «Пересохранить исправление» — после этого commit будет собран относительно актуального файла.</span></div>` : ""}
    <div class="ide-breadcrumbs"><button data-editor-main>MR !${state.session.mr.iid}</button><span>›</span><b>${esc(editor.path)}</b><small>${lineCount} ${plural(lineCount, "строка", "строки", "строк")}</small></div>
    <div class="ide-shell"><div class="ide-tabs"><span class="active"><i></i>${esc(editor.path.split("/").at(-1))}<b>×</b></span></div><div class="ide-editor-frame"><pre id="fileEditorGutter" aria-hidden="true"></pre><textarea id="fullFileEditor" aria-label="Редактор полного файла ${esc(editor.path)}" spellcheck="false">${esc(editor.content)}</textarea></div><footer><span>UTF-8</span><span>LF</span><span id="editorCursorStatus">Строка 1, столбец 1</span><span>⌘S — сохранить · Tab — 2 пробела</span></footer></div>`;
  const textarea = $("#fullFileEditor", workspace);
  const gutter = $("#fileEditorGutter", workspace);
  const onInput = () => updateEditorChrome();
  textarea.addEventListener("input", onInput);
  textarea.addEventListener("click", onInput);
  textarea.addEventListener("keyup", onInput);
  textarea.addEventListener("scroll", () => { gutter.scrollTop = textarea.scrollTop; });
  textarea.addEventListener("keydown", (event) => {
    if (event.key === "Tab") {
      event.preventDefault();
      const start = textarea.selectionStart;
      textarea.setRangeText("  ", start, textarea.selectionEnd, "end");
      updateEditorChrome();
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") { event.preventDefault(); saveFileEditor(); }
  });
  $("#saveFullFileEditor", workspace).addEventListener("click", saveFileEditor);
  for (const button of $$('[data-editor-close]', workspace)) button.addEventListener("click", closeFileEditor);
  $("[data-editor-main]", workspace).addEventListener("click", () => showWorkspace("review"));
  updateEditorChrome();
  requestAnimationFrame(() => focusFileEditorLine(editor.focusLine));
}

async function openImprovement(path, commentIndex) {
  if (state.improving) return;
  const file = state.session.analysis.files.find((item) => item.path === path);
  const comment = file?.comments?.[commentIndex];
  if (!comment) return toast("AI-предложение больше не найдено — обновите анализ", "error");
  state.improving = true;
  state.improvement = { title: "✦ AI готовит улучшение…", path, commentIndex, comment, loading: true, fixes: [] };
  renderImprovementWorkspace();
  showWorkspace("improvement");
  try {
    const payload = await request(`/api/reviews/${state.session.id}/improve`, {
      method: "POST",
      body: JSON.stringify({ path, commentIndex })
    });
    state.improvement = {
      ...state.improvement,
      ...payload.proposal,
      loading: false,
      fixes: (payload.proposal.fixes || []).map((fix) => ({ ...fix, id: crypto.randomUUID(), selected: true }))
    };
  } catch (error) {
    state.improvement = { ...state.improvement, loading: false, error: error.message };
  } finally {
    state.improving = false;
    renderImprovementWorkspace();
    renderWorkspaceTabs();
  }
}

function renderImprovementWorkspace() {
  const workspace = $("#improvementWorkspace");
  const proposal = state.improvement;
  if (!proposal) { workspace.innerHTML = ""; return; }
  if (proposal.loading) {
    workspace.innerHTML = `<div class="improvement-loading"><div class="loader-orbit"><i></i><i></i><i></i></div><span class="eyebrow">Отдельное рабочее пространство</span><h2>AI проектирует улучшение</h2><p>${esc(proposal.comment.body)}</p><small>Проверяем связанные изменённые файлы и собираем применимый patch.</small></div>`;
    return;
  }
  if (proposal.error) {
    workspace.innerHTML = `<div class="improvement-empty"><span class="eyebrow">AI-улучшение</span><h2>Не удалось подготовить patch</h2><p>${esc(proposal.error)}</p><button data-improvement-close class="secondary-button">Вернуться к ревью</button></div>`;
    $("[data-improvement-close]", workspace).addEventListener("click", closeImprovement);
    return;
  }
  const fixes = proposal.fixes || [];
  const fileCount = new Set(fixes.map((fix) => fix.path)).size;
  workspace.innerHTML = `<header class="improvement-header"><div><span class="eyebrow">Отдельное рабочее пространство · AI</span><h2>${esc(proposal.title || "AI-улучшение")}</h2><p>${esc(proposal.summary || proposal.comment.body)}</p></div><div class="improvement-summary"><b>${fixes.length}</b><span>${plural(fixes.length, "изменение", "изменения", "изменений")} · ${fileCount} ${plural(fileCount, "файл", "файла", "файлов")}</span></div></header>
    <div class="improvement-origin"><b>Исходная идея</b><span>${esc(proposal.comment.body)}</span></div>
    <div class="improvement-files">${fixes.length ? fixes.map((fix) => `<article class="improvement-fix ${fix.selected ? "selected" : ""}" data-improvement-fix="${fix.id}">
      <header><label><input type="checkbox" data-improvement-select ${fix.selected ? "checked" : ""}><i>✓</i></label><div><b>${esc(fix.title)}</b><small>${esc(fix.path)}:${fix.startLine}${fix.endLine !== fix.startLine ? `–${fix.endLine}` : ""}</small></div><span>${fix.rule ? `По правилу ${esc(fix.rule)}` : "AI patch"}</span></header>
      ${fix.explanation ? `<p>${esc(fix.explanation)}</p>` : ""}
      <div class="improvement-code"><div><label>Сейчас</label><pre>${esc(fix.original)}</pre></div><div><label>Предложенное изменение</label><textarea data-improvement-replacement spellcheck="false">${esc(fix.replacement)}</textarea></div></div>
    </article>`).join("") : `<div class="improvement-empty"><h3>Безопасный patch не получился</h3><p>Идея остаётся рекомендацией: доступного diff недостаточно, чтобы автоматически менять код.</p></div>`}</div>
    <footer class="improvement-actions"><button data-improvement-close class="text-button">Закрыть вкладку</button><span>Выбранные изменения появятся прямо в основном редакторе и попадут в черновик коммита.</span><button data-improvement-apply class="commit-button" ${fixes.some((fix) => fix.selected) ? "" : "disabled"}>Применить ${fixes.filter((fix) => fix.selected).length} →</button></footer>`;
  for (const card of $$("[data-improvement-fix]", workspace)) {
    const fix = fixes.find((item) => item.id === card.dataset.improvementFix);
    $("[data-improvement-select]", card).addEventListener("change", (event) => {
      fix.selected = event.target.checked;
      renderImprovementWorkspace();
    });
    $("[data-improvement-replacement]", card).addEventListener("input", (event) => { fix.replacement = event.target.value; });
  }
  $("[data-improvement-close]", workspace).addEventListener("click", closeImprovement);
  $("[data-improvement-apply]", workspace)?.addEventListener("click", applyImprovement);
}

function applyImprovement() {
  const selected = (state.improvement?.fixes || []).filter((fix) => fix.selected && fix.replacement !== fix.original);
  if (!selected.length) return toast("Выберите хотя бы одно изменение", "error");
  let applied = 0;
  for (const fix of selected) {
    if (addFix({ ...fix, source: "ai-improvement" }, false, true)) applied += 1;
  }
  if (!applied) return;
  closeImprovement();
  renderFixes();
  toast(`${applied} ${plural(applied, "изменение добавлено", "изменения добавлены", "изменений добавлено")} в черновик коммита`, "success");
}

function renderReview() {
  const { mr, files, analysis, demo } = state.session;
  $("#mrHeader").innerHTML = `
    <div><span class="mr-number">MR !${mr.iid}${demo ? " · DEMO" : ""}</span><h2>${esc(mr.title)}</h2><p>Автор: ${esc(mr.author)} · ${esc(mr.state)}${mr.draft ? " · draft" : ""}${mr.webUrl && mr.webUrl !== "#" ? ` · <a href="${esc(mr.webUrl)}" target="_blank" rel="noreferrer">Открыть в GitLab ↗</a>` : ""}</p></div>
    <div class="mr-header-actions"><div class="branch-flow"><span>${esc(mr.sourceBranch)}</span><b>→</b><span>${esc(mr.targetBranch)}</span></div><button id="refreshMrButton" class="secondary-button refresh-button">↻ Обновить MR</button></div>`;
  $("#summaryCard").innerHTML = analysis ? `
    <span class="eyebrow">Общее AI-резюме · ${analysis.source === "ai" ? "model" : "local"}</span>
    <h3>Что происходит в этом MR</h3><p>${esc(analysis.summary)}</p>
    ${analysis.warning ? `<div class="analysis-message warning"><div><b>AI не применён</b><span>${esc(analysis.warning)} ${esc(analysis.warningHint || "")}</span></div><button id="retryAiButton" class="secondary-button">↻ Повторить AI</button></div>` : ""}
    ${analysis.notice ? `<div class="analysis-message notice"><div><b>Модель заменена автоматически</b><span>${esc(analysis.notice)}</span></div><button id="openAiSettingsButton" class="text-button">Настройки</button></div>` : ""}
    ${analysis.source === "heuristic" && !analysis.warning && state.settings?.aiProvider !== "heuristic" ? `<div id="aiProgress" class="analysis-message notice"><div><b>Локальный граф уже готов — можно начинать ревью</b><span>AI готовит пояснения, комментарии и fixes в фоне · <em>0 сек</em> · большой MR может занять до 3 минут</span></div></div>` : ""}
    ${renderRulesPanel(analysis)}
    ${(analysis.focusAreas || []).length ? `<div class="focus-section"><div class="focus-title"><b>Чек-лист ревью</b><small>Это подсказки, а не разделы кода</small></div><div class="focus-list">${analysis.focusAreas.map((area) => `<span>${esc(area)}</span>`).join("")}</div></div>` : ""}`
  : `<span class="eyebrow">Первичная сортировка</span><h3>Читаем изменения…</h3><p>Файлы уже выстроены локально. AI уточняет бизнес-поток и готовит пояснения.</p>`;
  $("#fileCount").textContent = `${files.length} файлов`;
  $("#feed").innerHTML = files.map(renderFile).join("");
  wireFileEvents();
  applyViews();
  renderDrafts();
  if (!$("#reviewSearch").classList.contains("hidden")) updateSearch();
  $("#refreshMrButton")?.addEventListener("click", refreshReview);
  $("#retryAiButton")?.addEventListener("click", analyzeCurrent);
  $("#openAiSettingsButton")?.addEventListener("click", () => { fillSettingsForm(); openModal("settingsModal"); });
  renderWorkspaceTabs();
  showWorkspace(state.activeWorkspace);
}

function renderRulesPanel(analysis) {
  const rules = state.session.rules || [];
  const warning = state.session.rulesWarning;
  if (!rules.length && !warning) return "";
  const applied = analysis?.source === "ai" && (analysis.appliedRules || []).length;
  const status = applied ? `${rules.length} ${plural(rules.length, "правило передано", "правила переданы", "правил передано")} AI`
    : `${rules.length} ${plural(rules.length, "правило загружено", "правила загружены", "правил загружено")}; AI сейчас не использовал их`;
  return `<div class="project-rules ${applied ? "applied" : "loaded"}"><div class="project-rules-head"><span class="rules-icon">R</span><div><b>Project rules · .cursor/rules</b><small>${esc(warning || status)}</small></div></div>${rules.length ? `<div class="rule-chips">${rules.map((rule) => `<span title="${esc(rule.description || rule.globs.join(", ") || "Для ревью MR")}">${esc(rule.name.replace(/\.mdc$/, ""))}${rule.truncated ? "…" : ""}</span>`).join("")}</div>` : ""}</div>`;
}

function renderAiComment(file, comment, index, fixes) {
  const fixIndex = fixes.findIndex((fix) => fix.startLine === comment.line && (fix.explanation === comment.body || fix.title === comment.body));
  const fix = fixIndex >= 0 ? fixes[fixIndex] : null;
  const queued = fix && state.fixes.some((item) => item.source === "ai" && item.path === file.newPath && item.startLine === fix.startLine && item.replacement === fix.replacement);
  const idea = comment.kind === "idea";
  return `<div class="ai-comment ${idea ? "idea" : ""}" data-ai-index="${index}"><i class="severity ${comment.severity}"></i><span><b>${idea ? "Идея AI · на подумать" : "AI"} · ${comment.side === "old" ? "старая" : "новая"} строка ${comment.line || "—"}${comment.rule ? ` · <em>${esc(comment.rule)}</em>` : ""}</b><br>${esc(comment.body)}${idea ? `<small class="idea-confidence">Уверенность ${Math.round((comment.confidence || .6) * 100)}%</small>` : ""}</span><div class="ai-comment-actions"><button data-ai-draft>В черновик</button>${fix ? `<button data-ai-commit-index="${fixIndex}" class="ai-comment-commit ${queued ? "queued" : ""}" ${queued ? "disabled" : ""}>${queued ? "В коммите ✓" : "Добавить исправление в коммит"}</button>` : `<button data-ai-improve class="ai-improve-button">✦ Улучши</button>`}</div></div>`;
}

function renderFile(file, index) {
  const insight = file.analysis;
  const category = insight?.category || file.category;
  const aiComments = insight?.comments || [];
  const aiFixes = insight?.fixes || [];
  const hasAiSuggestions = aiComments.length || aiFixes.length;
  const fileRules = insight?.rulesApplied || (state.session.rules || []).filter((rule) => rule.reviewRule || rule.alwaysApply || rule.matchedPaths.includes(file.path)).map((rule) => rule.name);
  const flowContext = file.flowParent
    ? `↳ уровень ${file.flowDepth} · вызывается из ${file.flowParent}`
    : category === "entrypoint"
      ? "Старт изменённого потока"
      : ["config", "types", "test", "docs", "generated"].includes(category)
        ? "Сопутствующее изменение · после бизнес-логики"
        : "Отдельная ветка изменений";
  return `<article class="file-card" data-path="${esc(file.path)}" data-flow-depth="${file.flowDepth || 0}">
    <header class="file-head">
      <span class="flow-number">${String(index + 1).padStart(2, "0")}</span>
      <div class="file-title"><strong>${esc(file.path)}</strong><span class="flow-context">${esc(flowContext)}</span>${hasAiSuggestions ? `<span class="ai-present-badge">✦ Есть предложения AI</span>` : ""}<small>${esc(insight?.rationale || "Позиция рассчитана по графу вызовов")}</small></div>
      <div class="file-meta">${file.deleted ? "" : `<button class="file-editor-button" data-path="${esc(file.path)}" title="Открыть полный файл в IDE-редакторе">⌘ Редактировать файл</button>`}<button class="file-suggestions-button" data-path="${esc(file.path)}" title="Найти дополнительные идеи с более мягким порогом">✦ Идеи AI</button><span class="category">${esc(categoryLabels[category] || category)}</span><span class="plus">+${file.additions}</span><span class="minus">−${file.deletions}</span><span class="chevron">⌄</span></div>
    </header>
    <div class="file-body">
      ${insight ? `<div class="file-insight"><div><b>Что изменилось</b>${esc(insight.summary)}</div><div class="risk"><b>На что смотреть</b>${esc(insight.risk)}</div></div>` : ""}
      ${fileRules.length ? `<div class="file-rules"><b>Rules для файла</b>${fileRules.map((rule) => `<span>${esc(rule.replace(/\.mdc$/, ""))}</span>`).join("")}</div>` : ""}
      ${aiComments.length ? `<div class="ai-comments">${aiComments.map((comment, i) => renderAiComment(file, comment, i, aiFixes)).join("")}</div>` : ""}
      ${aiFixes.length ? `<div class="ai-fixes"><div class="ai-fixes-title"><b>AI предлагает очевидные исправления</b><span>Добавляются в черновик коммита только после вашего подтверждения</span></div>${aiFixes.map((fix, i) => renderAiFix(file, fix, i)).join("")}</div>` : ""}
      <div class="code-grid">
        ${renderPanel(file, "before", "Было", file.before)}
        ${renderPanel(file, "after", "Стало", file.after)}
        ${renderPanel(file, "diff", "Изменения", file.lines)}
      </div>
      <button class="add-file-comment">＋ Комментарий к файлу</button>
      <div class="file-drafts hidden"></div>
      <div class="file-fixes hidden"></div>
    </div>
  </article>`;
}

function renderAiFix(file, fix, index) {
  const queued = state.fixes.some((item) => item.source === "ai" && item.path === file.newPath && item.startLine === fix.startLine && item.replacement === fix.replacement);
  return `<article class="ai-fix" data-ai-fix-index="${index}">
    <div class="ai-fix-head"><span class="fix-spark">✦</span><div><b>${esc(fix.title)}</b><small>${esc(file.newPath)}:${fix.startLine}${fix.endLine !== fix.startLine ? `–${fix.endLine}` : ""}</small></div><button class="${queued ? "queued" : ""}" ${queued ? "disabled" : ""}>${queued ? "В коммите ✓" : "Добавить в коммит"}</button></div>
    ${fix.explanation ? `<p>${esc(fix.explanation)}</p>` : ""}
    ${fix.rule ? `<div class="fix-rule">По правилу ${esc(fix.rule)}</div>` : ""}
    <div class="fix-diff"><pre class="fix-old">${esc(fix.original)}</pre><pre class="fix-new">${esc(fix.replacement)}</pre></div>
  </article>`;
}

function renderPanel(file, view, title, lines) {
  return `<section class="code-panel" data-view-panel="${view}"><div class="panel-title"><span>${title}</span><span>${view === "before" ? file.oldPath : file.newPath}</span></div><div class="code-lines">
    ${lines.map((line) => {
      const number = view === "before" ? line.oldLine : view === "after" ? line.newLine : (line.newLine || line.oldLine);
      const side = line.kind === "context" ? "both" : view === "before" || (view === "diff" && line.kind === "remove") ? "old" : "new";
      const mark = view === "diff" ? (line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " ") : "";
      const canFix = view !== "before" && line.newLine && line.kind !== "remove";
      return `<div class="code-line ${line.kind}" data-line="${number || ""}" data-old-line="${line.oldLine || ""}" data-new-line="${line.newLine || ""}" data-side="${side}" data-original="${esc(line.content)}"><span class="line-no">${number || ""}</span><span class="line-code">${esc(mark + line.content)}</span>${number ? `<span class="line-actions"><button class="line-comment" title="Добавить комментарий">＋</button>${canFix ? `<button class="line-fix" title="Открыть файл в редакторе на этой строке">✎</button>` : ""}</span>` : "<span></span>"}</div>`;
    }).join("")}
  </div></section>`;
}

function wireFileEvents() {
  for (const card of $$(".file-card")) {
    const path = card.dataset.path;
    const file = state.session.files.find((item) => item.path === path);
    $(".file-head", card).addEventListener("click", (event) => {
      if (event.target.closest("button")) return;
      card.classList.toggle("collapsed");
    });
    $(".file-suggestions-button", card).addEventListener("click", (event) => {
      event.stopPropagation();
      requestSuggestions(path);
    });
    $(".file-editor-button", card)?.addEventListener("click", (event) => {
      event.stopPropagation();
      openFileEditor(file.newPath || file.path, 1);
    });
    $(".add-file-comment", card).addEventListener("click", () => addDraft({ path, oldPath: file.oldPath, newPath: file.newPath }));
    $(".code-grid", card).addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      const line = button.closest(".code-line");
      if (!line) return;
      event.stopPropagation();
      if (button.classList.contains("line-comment")) addDraft({
        path, oldPath: file.oldPath, newPath: file.newPath,
        line: Number(line.dataset.line), side: line.dataset.side,
        oldLine: Number(line.dataset.oldLine) || null, newLine: Number(line.dataset.newLine) || null
      });
      if (button.classList.contains("line-fix")) openFileEditor(file.newPath || file.path, Number(line.dataset.newLine) || 1);
      if (button.dataset.removeLocalFix) removeFix(button.dataset.removeLocalFix);
    });
    for (const comment of $$(".ai-comment", card)) $("[data-ai-draft]", comment).addEventListener("click", () => {
      const suggestion = file.analysis.comments[Number(comment.dataset.aiIndex)];
      addDraft({ path, oldPath: file.oldPath, newPath: file.newPath, line: suggestion.line, side: suggestion.side, body: suggestion.body });
    });
    for (const comment of $$(".ai-comment", card)) $("[data-ai-improve]", comment)?.addEventListener("click", () => {
      openImprovement(path, Number(comment.dataset.aiIndex));
    });
    for (const button of $$("[data-ai-commit-index]", card)) button.addEventListener("click", () => {
      const fix = file.analysis.fixes[Number(button.dataset.aiCommitIndex)];
      addFix({ path: file.newPath || file.path, ...fix, source: "ai" });
    });
    for (const fixNode of $$(".ai-fix", card)) fixNode.querySelector("button").addEventListener("click", () => {
      const fix = file.analysis.fixes[Number(fixNode.dataset.aiFixIndex)];
      addFix({ path: file.newPath || file.path, ...fix, source: "ai" });
    });
  }
}

function addDraft(input) {
  const draft = { id: crypto.randomUUID(), body: input.body || "", suggestion: "", ...input };
  state.drafts.push(draft);
  saveDrafts();
  renderDrafts();
  setTimeout(() => {
    const editor = $(`textarea[data-draft-id="${draft.id}"]`);
    editor?.scrollIntoView({ behavior: "smooth", block: "center" });
    editor?.focus();
  }, 100);
}

function addFix(input, focusEditor = false, silent = false) {
  const startLine = Number(input.startLine);
  const endLine = Number(input.endLine || startLine);
  const overlapping = state.fixes.find((fix) => fix.path === input.path && startLine <= fix.endLine && endLine >= fix.startLine);
  if (overlapping) {
    if (overlapping.replacement === input.replacement) { if (!silent) toast("Это исправление уже добавлено в коммит", "success"); return false; }
    if (!silent) toast(`На ${input.path}:${startLine} уже есть другое исправление`, "error");
    return false;
  }
  const fix = {
    id: crypto.randomUUID(), path: input.path, startLine, endLine,
    original: String(input.original || ""), replacement: String(input.replacement ?? ""),
    title: input.title || "Исправление", explanation: input.explanation || "", source: input.source || "manual"
  };
  state.fixes.push(fix);
  saveFixes();
  renderFixes();
  updateTray();
  refreshAiFixButtons();
  if (focusEditor) setTimeout(() => lineEditorAnchor($(`.file-card[data-path="${CSS.escape(fix.path)}"]`), fix.startLine)?.querySelector(".line-fix")?.click(), 100);
  else if (!silent) toast(input.source?.startsWith("ai") ? "AI-исправление добавлено в черновик коммита" : "Ручное изменение добавлено в черновик коммита", "success");
  return true;
}

function removeFix(id) {
  state.fixes = state.fixes.filter((fix) => fix.id !== id);
  saveFixes();
  renderFixes();
  updateTray();
  refreshAiFixButtons();
  if (!$("#commitModal").classList.contains("hidden")) renderCommitModal();
}

function lineEditorAnchor(card, line, side = "new") {
  const preferred = side === "old" ? ["before", "diff"] : ["after", "diff"];
  const view = preferred.find((item) => state.views[item]) || preferred[0];
  const attribute = side === "old" ? "data-old-line" : "data-new-line";
  return $(`[data-view-panel="${view}"] .code-line[${attribute}="${line}"]`, card);
}

function renderFixes() {
  for (const card of $$(".file-card")) {
    const container = $(".file-fixes", card);
    const fixes = state.fixes.filter((fix) => fix.path === card.dataset.path);
    container.classList.add("hidden");
    container.innerHTML = "";
    for (const line of $$("[data-view-panel='after'] .code-line,[data-view-panel='diff'] .code-line", card)) {
      line.classList.remove("is-editing", "has-local-edit", "local-edit-covered", "ai-local-edit", "manual-local-edit");
      const view = line.closest("[data-view-panel]")?.dataset.viewPanel;
      const mark = view === "diff" ? (line.classList.contains("add") ? "+" : line.classList.contains("remove") ? "−" : " ") : "";
      $(".line-code", line).textContent = `${mark}${line.dataset.original || ""}`;
      $(".line-code", line).removeAttribute("title");
      const actions = $(".line-actions", line);
      if (actions && line.dataset.line) actions.innerHTML = `<button class="line-comment" title="Добавить комментарий">＋</button>${line.dataset.newLine && !line.classList.contains("remove") ? `<button class="line-fix" title="Редактировать код">✎</button>` : ""}`;
    }
    for (const fix of fixes) {
      for (const view of ["after", "diff"]) {
        const anchor = $(`[data-view-panel="${view}"] .code-line[data-new-line="${fix.startLine}"]`, card);
        if (!anchor) continue;
        anchor.classList.add("has-local-edit", fix.source?.startsWith("ai") ? "ai-local-edit" : "manual-local-edit");
        const mark = view === "diff" ? "+" : "";
        $(".line-code", anchor).textContent = `${mark}${fix.replacement}`;
        $(".line-code", anchor).title = `${fix.source?.startsWith("ai") ? "AI" : "Ручное"} изменение для следующего коммита`;
        const actions = $(".line-actions", anchor);
        actions.innerHTML = `<button class="line-comment" title="Добавить комментарий">＋</button><button class="line-fix" title="Редактировать код">✎</button><button data-remove-local-fix="${fix.id}" title="Отменить локальное изменение">×</button>`;
        for (let number = fix.startLine + 1; number <= fix.endLine; number += 1) {
          const covered = $(`[data-view-panel="${view}"] .code-line[data-new-line="${number}"]`, card);
          if (covered) covered.classList.add("local-edit-covered");
        }
      }
    }
  }
}

function refreshAiFixButtons() {
  for (const card of $$(".file-card")) {
    const file = state.session.files.find((item) => item.path === card.dataset.path);
    if (!file?.analysis?.fixes) continue;
    for (const node of $$(".ai-fix", card)) {
      const suggestion = file.analysis.fixes[Number(node.dataset.aiFixIndex)];
      const queued = state.fixes.some((fix) => fix.source === "ai" && fix.path === file.newPath && fix.startLine === suggestion.startLine && fix.replacement === suggestion.replacement);
      const button = $("button", node);
      button.disabled = queued;
      button.classList.toggle("queued", queued);
      button.textContent = queued ? "В коммите ✓" : "Добавить в коммит";
    }
    for (const button of $$("[data-ai-commit-index]", card)) {
      const suggestion = file.analysis.fixes[Number(button.dataset.aiCommitIndex)];
      const queued = state.fixes.some((fix) => fix.source === "ai" && fix.path === file.newPath && fix.startLine === suggestion.startLine && fix.replacement === suggestion.replacement);
      button.disabled = queued;
      button.classList.toggle("queued", queued);
      button.textContent = queued ? "В коммите ✓" : "Добавить исправление в коммит";
    }
  }
}

function renderDrafts() {
  for (const card of $$(".file-card")) {
    for (const editor of $$(".inline-draft", card)) editor.remove();
    const container = $(".file-drafts", card);
    const drafts = state.drafts.filter((draft) => draft.path === card.dataset.path);
    container.classList.add("hidden");
    container.innerHTML = "";
    for (const draft of drafts) {
      const html = `<div class="inline-draft ${draft.line ? "inline-line-editor" : ""}"><div><div class="draft-anchor">${draft.line ? `${draft.side === "old" ? "старая" : draft.side === "both" ? "контекстная" : "новая"} строка ${draft.line}` : "комментарий к файлу"}</div><textarea data-draft-id="${draft.id}" placeholder="Напишите комментарий…">${esc(draft.body)}</textarea>${draft.line ? `<label class="inline-suggestion"><span>GitLab code suggestion <small>необязательно</small></span><textarea data-draft-suggestion="${draft.id}" spellcheck="false" placeholder="Код, которым предлагаете заменить строку">${esc(draft.suggestion || "")}</textarea></label>` : ""}</div><button data-remove="${draft.id}" title="Удалить">×</button></div>`;
      const anchor = draft.line ? lineEditorAnchor(card, draft.line, draft.side === "old" ? "old" : "new") : null;
      if (anchor) anchor.insertAdjacentHTML("afterend", html);
      else {
        container.classList.remove("hidden");
        container.insertAdjacentHTML("beforeend", html);
      }
    }
  }
  $("#draftCount").textContent = `${state.drafts.length} ${plural(state.drafts.length, "комментарий", "комментария", "комментариев")}`;
  updatePublishState();
  for (const textarea of $$(".inline-draft textarea[data-draft-id]")) textarea.addEventListener("input", updateDraftText);
  for (const textarea of $$(".inline-draft textarea[data-draft-suggestion]")) textarea.addEventListener("input", updateDraftSuggestion);
  for (const button of $$(".inline-draft [data-remove]")) button.addEventListener("click", () => removeDraft(button.dataset.remove));
  renderFixes();
  updateTray();
}

function updatePublishState() {
  const valid = state.drafts.some((draft) => draft.body.trim());
  $("#publishButton").disabled = !valid || state.session?.demo;
  $("#publishButton").textContent = state.session?.demo ? "Демо: отправка выключена" : "Подтвердить ревью →";
}

function updateTray() {
  const validFixes = state.fixes.filter((fix) => fix.replacement !== fix.original);
  $("#draftTray").classList.toggle("hidden", !state.drafts.length && !state.fixes.length);
  $("#fixCount").textContent = `${state.fixes.length} ${plural(state.fixes.length, "исправление", "исправления", "исправлений")}`;
  $("#openCommitButton").disabled = !validFixes.length;
  $("#openCommitButton").textContent = state.session?.demo ? "Посмотреть коммит →" : "Собрать коммит →";
}

function updateDraftText(event) {
  const draft = state.drafts.find((item) => item.id === event.target.dataset.draftId);
  if (draft) { draft.body = event.target.value; saveDrafts(); updatePublishState(); }
}

function updateDraftSuggestion(event) {
  const draft = state.drafts.find((item) => item.id === event.target.dataset.draftSuggestion);
  if (draft) { draft.suggestion = event.target.value; saveDrafts(); }
}

function removeDraft(id) {
  state.drafts = state.drafts.filter((draft) => draft.id !== id);
  saveDrafts();
  renderDrafts();
  if (!$("#draftsModal").classList.contains("hidden")) renderDraftsModal();
}

function plural(number, one, few, many) {
  const mod10 = number % 10, mod100 = number % 100;
  return mod10 === 1 && mod100 !== 11 ? one : mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14) ? few : many;
}

function draftsKey() { return state.session ? `mr-reviewer:drafts:${state.session.mr.iid}:${state.session.mr.title}` : ""; }
function saveDrafts() { if (draftsKey()) localStorage.setItem(draftsKey(), JSON.stringify(state.drafts)); }
function fixesKey() {
  if (!state.session) return "";
  const revision = state.session.mr.diffRefs?.head_sha || state.session.mr.sourceBranch || "unknown";
  return `mr-reviewer:fixes:${state.session.mr.iid}:${revision}`;
}
function saveFixes() { if (fixesKey()) localStorage.setItem(fixesKey(), JSON.stringify(state.fixes)); }
function restoreDrafts() {
  try { state.drafts = JSON.parse(localStorage.getItem(draftsKey()) || "[]"); } catch { state.drafts = []; }
  try { state.fixes = JSON.parse(localStorage.getItem(fixesKey()) || "[]"); } catch { state.fixes = []; }
  localStorage.removeItem(`mr-reviewer:fixes:${state.session.mr.iid}:${state.session.mr.title}`);
}

function renderDraftsModal() {
  const list = $("#draftsList");
  list.innerHTML = state.drafts.length ? state.drafts.map((draft) => `<div class="draft-edit" data-id="${draft.id}"><header><span>${esc(draft.path)}${draft.line ? ` · ${draft.side === "old" ? "old" : draft.side === "both" ? "context" : "new"}:${draft.line}` : ""}</span><button data-remove="${draft.id}">Удалить</button></header><textarea data-field="body">${esc(draft.body)}</textarea>${draft.line ? `<textarea data-field="suggestion" spellcheck="false" placeholder="Необязательно: код для GitLab suggestion">${esc(draft.suggestion || "")}</textarea>` : ""}</div>`).join("") : `<div class="empty-state">Комментариев пока нет</div>`;
  for (const edit of $$(".draft-edit", list)) {
    for (const input of $$('[data-field]', edit)) input.addEventListener("input", () => {
      const draft = state.drafts.find((item) => item.id === edit.dataset.id);
      draft[input.dataset.field] = input.value;
      saveDrafts();
    });
  }
  for (const button of $$('[data-remove]', list)) button.addEventListener("click", () => removeDraft(button.dataset.remove));
}

function openDrafts() {
  renderDraftsModal();
  openModal("draftsModal");
}

function renderCommitModal() {
  const validFixes = state.fixes.filter((fix) => fix.replacement !== fix.original);
  const fileCount = new Set(validFixes.map((fix) => fix.path)).size;
  $("#commitBranch").innerHTML = `<span>Ветка назначения</span><b>${esc(state.session.mr.sourceBranch)}</b><small>${validFixes.length} ${plural(validFixes.length, "исправление", "исправления", "исправлений")} в ${fileCount} ${plural(fileCount, "файле", "файлах", "файлах")}</small>`;
  $("#commitFixesList").innerHTML = state.fixes.length ? state.fixes.map((fix) => `<article class="commit-fix ${fix.replacement === fix.original ? "invalid" : ""}" data-commit-fix-id="${fix.id}">
    <header><div><span>${fix.source?.startsWith("ai") ? "✦ AI" : "✎ Вручную"}</span><b>${esc(fix.title)}</b><small>${esc(fix.path)}:${fix.startLine}${fix.endLine !== fix.startLine ? `–${fix.endLine}` : ""}</small></div><button data-remove-fix="${fix.id}">Удалить</button></header>
    ${fix.explanation ? `<p>${esc(fix.explanation)}</p>` : ""}
    <div class="commit-code-pair"><div><label>Было</label><pre>${esc(fix.original)}</pre></div><div><label>Станет</label><textarea data-commit-replacement="${fix.id}" spellcheck="false">${esc(fix.replacement)}</textarea></div></div>
    ${fix.replacement === fix.original ? `<small class="fix-needs-edit">Это исправление не меняет код и не попадёт в commit.</small>` : ""}
  </article>`).join("") : `<div class="empty-state">Исправлений пока нет</div>`;
  const message = $("#commitMessage");
  if (!message.value) message.value = `fix: address review suggestions for !${state.session.mr.iid}`;
  $("#confirmCommit").disabled = !validFixes.length || state.session.demo;
  for (const textarea of $$("[data-commit-replacement]", $("#commitFixesList"))) textarea.addEventListener("input", (event) => {
    const fix = state.fixes.find((item) => item.id === event.target.dataset.commitReplacement);
    if (!fix) return;
    fix.replacement = event.target.value;
    saveFixes();
    renderFixes();
    event.target.closest(".commit-fix")?.classList.toggle("invalid", fix.replacement === fix.original);
    $("#confirmCommit").disabled = !state.fixes.some((item) => item.replacement !== item.original) || state.session.demo;
    updateTray();
  });
  for (const button of $$("[data-remove-fix]", $("#commitFixesList"))) button.addEventListener("click", () => removeFix(button.dataset.removeFix));
}

function openCommit() {
  renderCommitModal();
  openModal("commitModal");
}

async function createCommit() {
  const fixes = state.fixes.filter((fix) => fix.replacement !== fix.original);
  const message = $("#commitMessage").value.trim();
  if (!fixes.length) return toast("Добавьте хотя бы одно готовое исправление", "error");
  if (!message) return toast("Введите сообщение коммита", "error");
  const button = $("#confirmCommit");
  button.disabled = true;
  button.textContent = "Создаём commit…";
  try {
    const payload = await request(`/api/reviews/${state.session.id}/commit`, {
      method: "POST",
      body: JSON.stringify({
        message,
        fixes: fixes.map(({ path, startLine, endLine, original, replacement }) => ({ path, startLine, endLine, original, replacement }))
      })
    });
    state.fixes = [];
    saveFixes();
    closeModal();
    renderFixes();
    updateTray();
    await refreshReview();
    toast(`Commit ${payload.commit.shortId || payload.commit.id.slice(0, 8)} создан в ${state.session.mr.sourceBranch}`, "success");
  } catch (error) {
    if (error.code === "FIX_CONFLICT" && error.path) {
      closeModal();
      await openFileEditor(error.path, error.line || 1, { conflict: true });
      toast("Файл изменился. Открыта свежая версия с вашей правкой — проверьте и пересохраните её.", "error");
    } else {
      toast(`Commit не создан: ${error.message}`, "error");
    }
  } finally {
    button.disabled = false;
    button.textContent = "Создать и запушить коммит";
  }
}

async function publish() {
  const drafts = state.drafts.filter((draft) => draft.body.trim());
  if (!drafts.length) return toast("Добавьте хотя бы один комментарий", "error");
  const button = $("#confirmPublish");
  button.disabled = true;
  button.textContent = "Отправляем…";
  try {
    const payload = await request(`/api/reviews/${state.session.id}/publish`, { method: "POST", body: JSON.stringify({ drafts, includeSummary: $("#includeSummary").checked }) });
    const failed = payload.results.filter((item) => !item.ok);
    if (failed.length) {
      toast(`Отправлено ${payload.results.length - failed.length}, ошибок: ${failed.length}. ${failed[0].error}`, "error");
    } else {
      state.drafts = [];
      saveDrafts();
      renderDrafts();
      closeModal();
      toast(`Ревью отправлено: ${payload.results.length} комментариев`, "success");
    }
  } catch (error) { toast(error.message, "error"); }
  finally { button.disabled = false; button.textContent = "Отправить в GitLab"; }
}

function applyViews() {
  const active = Object.values(state.views).filter(Boolean).length || 1;
  document.documentElement.style.setProperty("--columns", active);
  for (const toggle of $$('[data-view]')) toggle.checked = state.views[toggle.dataset.view];
  for (const panel of $$('[data-view-panel]')) panel.classList.toggle("hidden-view", !state.views[panel.dataset.viewPanel]);
}

function clearSearchMatches() {
  for (const node of $$(".search-match,.search-current")) node.classList.remove("search-match", "search-current");
  state.searchMatches = [];
  state.searchIndex = -1;
}

function openSearch() {
  if (!state.session) return;
  $("#reviewSearch").classList.remove("hidden");
  const input = $("#reviewSearchInput");
  input.focus();
  input.select();
  updateSearch();
}

function closeSearch() {
  clearSearchMatches();
  $("#reviewSearch").classList.add("hidden");
}

function focusSearchMatch(index) {
  if (!state.searchMatches.length) return;
  state.searchIndex = (index + state.searchMatches.length) % state.searchMatches.length;
  for (const node of state.searchMatches) node.classList.remove("search-current");
  const current = state.searchMatches[state.searchIndex];
  current.classList.add("search-current");
  current.closest(".file-card")?.classList.remove("collapsed");
  current.scrollIntoView({ behavior: "smooth", block: "center" });
  $("#reviewSearchCount").textContent = `${state.searchIndex + 1} / ${state.searchMatches.length}`;
}

function updateSearch() {
  clearSearchMatches();
  const query = $("#reviewSearchInput").value.trim().toLocaleLowerCase("ru");
  if (!query) { $("#reviewSearchCount").textContent = "0 совпадений"; return; }
  const seen = new Set();
  for (const candidate of $$(".file-title strong,.file-insight > div,.ai-comment span,.ai-fix p,.fix-rule,.line-code")) {
    const panel = candidate.closest("[data-view-panel]");
    if (panel?.classList.contains("hidden-view")) continue;
    if (!candidate.textContent.toLocaleLowerCase("ru").includes(query)) continue;
    const target = candidate.closest(".code-line,.ai-comment,.ai-fix") || candidate;
    if (seen.has(target)) continue;
    seen.add(target);
    target.classList.add("search-match");
    state.searchMatches.push(target);
  }
  if (state.searchMatches.length) focusSearchMatch(0);
  else $("#reviewSearchCount").textContent = "0 совпадений";
}

$("#loadForm").addEventListener("submit", (event) => { event.preventDefault(); loadReview($("#mrReference").value); });
$("#demoButton").addEventListener("click", () => loadReview("", true));
$("#settingsButton").addEventListener("click", () => { fillSettingsForm(); openModal("settingsModal"); });
$("#globalSuggestionsButton").addEventListener("click", () => requestSuggestions());
$("#mainWorkspaceTab").addEventListener("click", () => showWorkspace("review"));
$("#improvementWorkspaceTab").addEventListener("click", (event) => { if (!event.target.closest("i")) showWorkspace("improvement"); });
$("#closeImprovementTab").addEventListener("click", (event) => { event.stopPropagation(); closeImprovement(); });
$("#fileEditorWorkspaceTab").addEventListener("click", (event) => { if (!event.target.closest("i")) showWorkspace("editor"); });
$("#closeFileEditorTab").addEventListener("click", (event) => { event.stopPropagation(); closeFileEditor(); });
$("#openSearchButton").addEventListener("click", openSearch);
$("#reviewSearchInput").addEventListener("input", updateSearch);
$("#reviewSearchInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); focusSearchMatch(state.searchIndex + (event.shiftKey ? -1 : 1)); }
  if (event.key === "Escape") { event.preventDefault(); closeSearch(); }
});
$("#searchPrevious").addEventListener("click", () => focusSearchMatch(state.searchIndex - 1));
$("#searchNext").addEventListener("click", () => focusSearchMatch(state.searchIndex + 1));
$("#closeSearch").addEventListener("click", closeSearch);
$("#settingsForm").addEventListener("submit", saveSettings);
$("#settingsForm").elements.aiProvider.addEventListener("change", updateProviderFields);
for (const close of $$('[data-close]')) close.addEventListener("click", closeModal);
$("#modalBackdrop").addEventListener("click", (event) => { if (event.target === event.currentTarget) closeModal(); });
$("#reviewDraftsButton").addEventListener("click", openDrafts);
$("#publishButton").addEventListener("click", openDrafts);
$("#confirmPublish").addEventListener("click", publish);
$("#openCommitButton").addEventListener("click", openCommit);
$("#confirmCommit").addEventListener("click", createCommit);
for (const toggle of $$('[data-view]')) toggle.addEventListener("change", () => {
  state.views[toggle.dataset.view] = toggle.checked;
  if (!Object.values(state.views).some(Boolean)) { toggle.checked = true; state.views[toggle.dataset.view] = true; }
  localStorage.setItem("mr-reviewer:views", JSON.stringify(state.views));
  applyViews();
  renderDrafts();
});
$("#collapseAll").addEventListener("click", () => {
  state.collapseAll = !state.collapseAll;
  for (const card of $$(".file-card")) card.classList.toggle("collapsed", state.collapseAll);
  $("#collapseAll").textContent = state.collapseAll ? "Развернуть всё" : "Свернуть всё";
});
window.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" && state.session && state.activeWorkspace === "review") {
    event.preventDefault();
    openSearch();
    return;
  }
  if (event.key === "Escape") {
    if (!$("#reviewSearch").classList.contains("hidden")) closeSearch();
    else closeModal();
  }
});

loadSettings().catch((error) => toast(error.message, "error"));
