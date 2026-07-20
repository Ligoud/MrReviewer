const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const state = {
  settings: null,
  session: null,
  drafts: [],
  fixes: [],
  views: loadViewPreferences(),
  analyzing: false,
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
  if (!response.ok && response.status !== 207) throw new Error(payload.error || `HTTP ${response.status}`);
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
    state.analyzing = false;
    $("#summaryCard")?.classList.remove("is-analyzing");
  }
}

async function refreshReview() {
  if (!state.session || state.analyzing) return;
  setScreen("loading");
  $("#loadingTitle").textContent = "Обновляем Merge Request";
  $("#loadingText").textContent = "Забираем свежий diff из GitLab…";
  try {
    state.session = await request(`/api/reviews/${state.session.id}/refresh`, { method: "POST", body: "{}" });
    restoreDrafts();
    renderReview();
    setScreen("review");
    await analyzeCurrent();
  } catch (error) {
    setScreen("review");
    toast(`Не удалось обновить MR: ${error.message}`, "error");
  }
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
    ${renderRulesPanel(analysis)}
    ${(analysis.focusAreas || []).length ? `<div class="focus-section"><div class="focus-title"><b>Чек-лист ревью</b><small>Это подсказки, а не разделы кода</small></div><div class="focus-list">${analysis.focusAreas.map((area) => `<span>${esc(area)}</span>`).join("")}</div></div>` : ""}`
  : `<span class="eyebrow">Первичная сортировка</span><h3>Читаем изменения…</h3><p>Файлы уже выстроены локально. AI уточняет бизнес-поток и готовит пояснения.</p>`;
  $("#fileCount").textContent = `${files.length} файлов`;
  $("#feed").innerHTML = files.map(renderFile).join("");
  wireFileEvents();
  applyViews();
  renderDrafts();
  $("#refreshMrButton")?.addEventListener("click", refreshReview);
  $("#retryAiButton")?.addEventListener("click", analyzeCurrent);
  $("#openAiSettingsButton")?.addEventListener("click", () => { fillSettingsForm(); openModal("settingsModal"); });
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

function renderFile(file, index) {
  const insight = file.analysis;
  const category = insight?.category || file.category;
  const aiComments = insight?.comments || [];
  const aiFixes = insight?.fixes || [];
  const fileRules = insight?.rulesApplied || (state.session.rules || []).filter((rule) => rule.reviewRule || rule.alwaysApply || rule.matchedPaths.includes(file.path)).map((rule) => rule.name);
  return `<article class="file-card" data-path="${esc(file.path)}">
    <header class="file-head">
      <span class="flow-number">${String(index + 1).padStart(2, "0")}</span>
      <div class="file-title"><strong>${esc(file.path)}</strong><small>${esc(insight?.rationale || "Позиция рассчитана по роли файла и зависимостям")}</small></div>
      <div class="file-meta"><span class="category">${esc(categoryLabels[category] || category)}</span><span class="plus">+${file.additions}</span><span class="minus">−${file.deletions}</span><span class="chevron">⌄</span></div>
    </header>
    <div class="file-body">
      ${insight ? `<div class="file-insight"><div><b>Что изменилось</b>${esc(insight.summary)}</div><div class="risk"><b>На что смотреть</b>${esc(insight.risk)}</div></div>` : ""}
      ${fileRules.length ? `<div class="file-rules"><b>Rules для файла</b>${fileRules.map((rule) => `<span>${esc(rule.replace(/\.mdc$/, ""))}</span>`).join("")}</div>` : ""}
      ${aiComments.length ? `<div class="ai-comments">${aiComments.map((comment, i) => `<div class="ai-comment" data-ai-index="${i}"><i class="severity ${comment.severity}"></i><span><b>AI · ${comment.side === "old" ? "старая" : "новая"} строка ${comment.line || "—"}${comment.rule ? ` · <em>${esc(comment.rule)}</em>` : ""}</b><br>${esc(comment.body)}</span><button>В черновик</button></div>`).join("")}</div>` : ""}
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
      return `<div class="code-line ${line.kind}" data-line="${number || ""}" data-old-line="${line.oldLine || ""}" data-new-line="${line.newLine || ""}" data-side="${side}" data-original="${esc(line.content)}"><span class="line-no">${number || ""}</span><span class="line-code">${esc(mark + line.content)}</span>${number ? `<span class="line-actions"><button class="line-comment" title="Добавить комментарий">＋</button>${canFix ? `<button class="line-fix" title="Предложить исправление">✎</button>` : ""}</span>` : "<span></span>"}</div>`;
    }).join("")}
  </div></section>`;
}

function wireFileEvents() {
  for (const card of $$(".file-card")) {
    const path = card.dataset.path;
    const file = state.session.files.find((item) => item.path === path);
    $(".file-head", card).addEventListener("click", () => card.classList.toggle("collapsed"));
    $(".add-file-comment", card).addEventListener("click", () => addDraft({ path, oldPath: file.oldPath, newPath: file.newPath }));
    for (const button of $$(".line-comment", card)) button.addEventListener("click", (event) => {
      event.stopPropagation();
      const line = event.currentTarget.closest(".code-line");
      addDraft({
        path, oldPath: file.oldPath, newPath: file.newPath,
        line: Number(line.dataset.line), side: line.dataset.side,
        oldLine: Number(line.dataset.oldLine) || null, newLine: Number(line.dataset.newLine) || null
      });
    });
    for (const button of $$(".line-fix", card)) button.addEventListener("click", (event) => {
      event.stopPropagation();
      const line = event.currentTarget.closest(".code-line");
      addFix({
        path: file.newPath || file.path,
        startLine: Number(line.dataset.newLine), endLine: Number(line.dataset.newLine),
        original: line.dataset.original || "", replacement: line.dataset.original || "",
        title: "Ручное исправление", explanation: "", source: "manual"
      }, true);
    });
    for (const comment of $$(".ai-comment", card)) comment.querySelector("button").addEventListener("click", () => {
      const suggestion = file.analysis.comments[Number(comment.dataset.aiIndex)];
      addDraft({ path, oldPath: file.oldPath, newPath: file.newPath, line: suggestion.line, side: suggestion.side, body: suggestion.body });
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
  const card = $(`.file-card[data-path="${CSS.escape(input.path)}"]`);
  card?.scrollIntoView({ behavior: "smooth", block: "center" });
  setTimeout(() => card?.querySelector(`textarea[data-draft-id="${draft.id}"]`)?.focus(), 350);
}

function addFix(input, focusEditor = false) {
  const startLine = Number(input.startLine);
  const endLine = Number(input.endLine || startLine);
  const overlapping = state.fixes.find((fix) => fix.path === input.path && startLine <= fix.endLine && endLine >= fix.startLine);
  if (overlapping) {
    if (overlapping.replacement === input.replacement) return toast("Это исправление уже добавлено в коммит", "success");
    return toast(`На ${input.path}:${startLine} уже есть другое исправление`, "error");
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
  const card = $(`.file-card[data-path="${CSS.escape(input.path)}"]`);
  card?.scrollIntoView({ behavior: "smooth", block: "center" });
  if (focusEditor) setTimeout(() => card?.querySelector(`textarea[data-fix-id="${fix.id}"]`)?.focus(), 350);
  else toast("AI-исправление добавлено в черновик коммита", "success");
}

function removeFix(id) {
  state.fixes = state.fixes.filter((fix) => fix.id !== id);
  saveFixes();
  renderFixes();
  updateTray();
  refreshAiFixButtons();
  if (!$("#commitModal").classList.contains("hidden")) renderCommitModal();
}

function renderFixes() {
  for (const card of $$(".file-card")) {
    const container = $(".file-fixes", card);
    const fixes = state.fixes.filter((fix) => fix.path === card.dataset.path);
    container.classList.toggle("hidden", !fixes.length);
    container.innerHTML = fixes.map((fix) => `<div class="inline-fix ${fix.source}">
      <header><div><span>${fix.source === "ai" ? "✦ AI-исправление" : "✎ Ручное исправление"}</span><b>${esc(fix.title)}</b><small>${esc(fix.path)}:${fix.startLine}${fix.endLine !== fix.startLine ? `–${fix.endLine}` : ""}</small></div><button data-remove-fix="${fix.id}" title="Убрать из коммита">×</button></header>
      ${fix.explanation ? `<p>${esc(fix.explanation)}</p>` : ""}
      <label>Код для коммита<textarea data-fix-id="${fix.id}" spellcheck="false">${esc(fix.replacement)}</textarea></label>
      ${fix.replacement === fix.original ? `<small class="fix-needs-edit">Измените код — исходный текст пока не отличается.</small>` : ""}
    </div>`).join("");
  }
  for (const textarea of $$(".file-fixes textarea[data-fix-id]")) textarea.addEventListener("input", (event) => {
    const fix = state.fixes.find((item) => item.id === event.target.dataset.fixId);
    if (!fix) return;
    fix.replacement = event.target.value;
    saveFixes();
    updateTray();
  });
  for (const button of $$(".file-fixes [data-remove-fix]")) button.addEventListener("click", () => removeFix(button.dataset.removeFix));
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
  }
}

function renderDrafts() {
  for (const card of $$(".file-card")) {
    const container = $(".file-drafts", card);
    const drafts = state.drafts.filter((draft) => draft.path === card.dataset.path);
    container.classList.toggle("hidden", !drafts.length);
    container.innerHTML = drafts.map((draft) => `<div class="inline-draft"><div><div class="draft-anchor">${draft.line ? `${draft.side === "old" ? "старая" : draft.side === "both" ? "контекстная" : "новая"} строка ${draft.line}` : "комментарий к файлу"}</div><textarea data-draft-id="${draft.id}" placeholder="Напишите комментарий…">${esc(draft.body)}</textarea></div><button data-remove="${draft.id}" title="Удалить">×</button></div>`).join("");
  }
  const valid = state.drafts.filter((draft) => draft.body.trim()).length;
  $("#draftCount").textContent = `${state.drafts.length} ${plural(state.drafts.length, "комментарий", "комментария", "комментариев")}`;
  $("#publishButton").disabled = !valid || state.session?.demo;
  $("#publishButton").textContent = state.session?.demo ? "Демо: отправка выключена" : "Подтвердить ревью →";
  for (const textarea of $$(".inline-draft textarea")) textarea.addEventListener("input", updateDraftText);
  for (const button of $$(".file-drafts [data-remove]")) button.addEventListener("click", () => removeDraft(button.dataset.remove));
  renderFixes();
  updateTray();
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
  if (draft) { draft.body = event.target.value; saveDrafts(); }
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
function fixesKey() { return state.session ? `mr-reviewer:fixes:${state.session.mr.iid}:${state.session.mr.title}` : ""; }
function saveFixes() { if (fixesKey()) localStorage.setItem(fixesKey(), JSON.stringify(state.fixes)); }
function restoreDrafts() {
  try { state.drafts = JSON.parse(localStorage.getItem(draftsKey()) || "[]"); } catch { state.drafts = []; }
  try { state.fixes = JSON.parse(localStorage.getItem(fixesKey()) || "[]"); } catch { state.fixes = []; }
}

function renderDraftsModal() {
  const list = $("#draftsList");
  list.innerHTML = state.drafts.length ? state.drafts.map((draft) => `<div class="draft-edit" data-id="${draft.id}"><header><span>${esc(draft.path)}${draft.line ? ` · ${draft.side === "old" ? "old" : draft.side === "both" ? "context" : "new"}:${draft.line}` : ""}</span><button data-remove="${draft.id}">Удалить</button></header><textarea data-field="body">${esc(draft.body)}</textarea>${draft.line ? `<input data-field="suggestion" value="${esc(draft.suggestion || "")}" placeholder="Необязательно: код для GitLab suggestion">` : ""}</div>`).join("") : `<div class="empty-state">Комментариев пока нет</div>`;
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
    <header><div><span>${fix.source === "ai" ? "✦ AI" : "✎ Вручную"}</span><b>${esc(fix.title)}</b><small>${esc(fix.path)}:${fix.startLine}${fix.endLine !== fix.startLine ? `–${fix.endLine}` : ""}</small></div><button data-remove-fix="${fix.id}">Удалить</button></header>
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
    toast(`Commit не создан: ${error.message}`, "error");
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

$("#loadForm").addEventListener("submit", (event) => { event.preventDefault(); loadReview($("#mrReference").value); });
$("#demoButton").addEventListener("click", () => loadReview("", true));
$("#settingsButton").addEventListener("click", () => { fillSettingsForm(); openModal("settingsModal"); });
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
});
$("#collapseAll").addEventListener("click", () => {
  state.collapseAll = !state.collapseAll;
  for (const card of $$(".file-card")) card.classList.toggle("collapsed", state.collapseAll);
  $("#collapseAll").textContent = state.collapseAll ? "Развернуть всё" : "Свернуть всё";
});
window.addEventListener("keydown", (event) => { if (event.key === "Escape") closeModal(); });

loadSettings().catch((error) => toast(error.message, "error"));
