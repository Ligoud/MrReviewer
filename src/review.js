import path from "node:path";

const CATEGORY_ORDER = {
  entrypoint: 0,
  business: 1,
  integration: 2,
  data: 3,
  ui: 4,
  test: 6,
  config: 7,
  types: 8,
  docs: 9,
  generated: 10,
  other: 5
};

export const CATEGORY_LABELS = {
  entrypoint: "Точка входа",
  business: "Бизнес-логика",
  integration: "Интеграция",
  data: "Данные",
  ui: "Интерфейс",
  test: "Тесты",
  config: "Настройки",
  types: "Типы",
  docs: "Документация",
  generated: "Сгенерировано",
  other: "Прочее"
};

export function classifyFile(filePath) {
  const p = filePath.toLowerCase();
  if (/(^|\/)(generated|vendor|dist|build)(\/|$)|\.min\./.test(p)) return "generated";
  if (/\.(md|mdx|txt)$|(^|\/)docs?\//.test(p)) return "docs";
  if (/(^|\/)(__tests__|tests?|specs?)(\/|$)|\.(test|spec)\.[^.]+$/.test(p)) return "test";
  if (/(^|\/)(config|configs|settings)(\/|$)|(^|\/)(\.env|dockerfile)|\.(ya?ml|toml|ini|properties)$/.test(p)) return "config";
  if (/(^|\/)(types?|interfaces?|dto|schemas?)(\/|$)|\.d\.ts$/.test(p)) return "types";
  if (/(^|\/)(main|app|server|bootstrap)\.[^/]+$|(^|\/)(routes?|handlers?|app-event-handlers?|tasks?|jobs?|cron|consumers?|listeners?|commands?|endpoints?|api|cmd)(\/|$)|\.(route|handler|aeh|task|job|consumer|listener)\.[^/]+$/.test(p)) return "entrypoint";
  if (/(^|\/)(controllers?|domain|services?|use-?cases?|application|features?|core)(\/|$)/.test(p)) return "business";
  if (/(^|\/)(clients?|gateways?|adapters?|integrations?|transport|http)(\/|$)/.test(p)) return "integration";
  if (/(^|\/)(repositories?|database|db|persistence|migrations?|models?|entities)(\/|$)/.test(p)) return "data";
  if (/(^|\/)(components?|pages?|views?|screens?|ui|frontend)(\/|$)|\.(css|scss|sass|less)$/.test(p)) return "ui";
  return "other";
}

function resolveDependency(sourcePath, specifier, knownPaths) {
  let base;
  if (specifier.startsWith(".")) base = path.posix.normalize(path.posix.join(path.posix.dirname(sourcePath), specifier));
  else if (specifier === "@main") base = "src";
  else if (specifier.startsWith("@main/")) base = `src/${specifier.slice(6)}`;
  else if (specifier === "@app") base = "src/app";
  else if (specifier.startsWith("@app/")) base = `src/app/${specifier.slice(5)}`;
  else if (specifier.startsWith("@/")) base = `src/${specifier.slice(2)}`;
  else return null;
  const candidates = [base];
  for (const ext of [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".py", ".go", ".java", ".kt"])
    candidates.push(base + ext, `${base}/index${ext}`);
  return candidates.find((candidate) => knownPaths.has(candidate)) || null;
}

function codeFor(file) {
  return file.after.filter((line) => ["add", "context"].includes(line.kind)).map((line) => line.content).join("\n");
}

function directDependencyEdges(file, knownPaths) {
  const code = codeFor(file);
  const edges = new Map();
  const patterns = [
    /(?:import|export)\s+(?:[^"']+?\s+from\s+)?["']([^"']+)["']/g,
    /require\(\s*["']([^"']+)["']\s*\)/g,
    /(?:from|import)\s+([.][\w./]+)/g
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      const resolved = resolveDependency(file.path, match[1], knownPaths);
      if (resolved && !edges.has(resolved)) edges.set(resolved, { path: resolved, priority: 2, order: match.index, reason: "import" });
    }
  }
  return edges;
}

function camelCase(value) {
  return value.replace(/[-_.]+([a-zA-Z0-9])/g, (_match, char) => char.toUpperCase());
}

function symbolAliases(file) {
  const basename = path.posix.basename(file.path).replace(/\.(?:tsx?|jsx?|mjs|cjs|py|go|java|kt)$/i, "");
  const stem = basename.replace(/\.(?:c|controller|service|route|z\.route|aeh|handler|task|job|consumer|listener)$/i, "");
  const aliases = new Set([stem, camelCase(stem)]);
  const declaration = /\b(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  for (const match of codeFor(file).matchAll(declaration)) aliases.add(match[1]);
  return [...aliases].filter((alias) => alias.length >= 7 && !/^(default|controller|service|handler|index)$/i.test(alias));
}

function symbolPosition(code, alias) {
  let from = 0;
  while (from < code.length) {
    const index = code.indexOf(alias, from);
    if (index < 0) return null;
    const before = code[index - 1] || "";
    const after = code[index + alias.length] || "";
    if (!/[\w$]/.test(before) && !/[\w$]/.test(after)) {
      const invocation = /^\s*\(/.test(code.slice(index + alias.length));
      return { index, invocation };
    }
    from = index + alias.length;
  }
  return null;
}

function dependencyEdgesFor(file, allFiles, knownPaths) {
  const edges = directDependencyEdges(file, knownPaths);
  const executableCode = codeFor(file).split("\n")
    .filter((line) => !/^\s*(?:import\b|export\s+[^=]+\s+from\b)/.test(line))
    .join("\n");
  for (const candidate of allFiles) {
    if (candidate.path === file.path || ["config", "types", "test", "docs", "generated"].includes(candidate.category)) continue;
    let position = -1;
    let invocation = false;
    let matchedAlias = "";
    for (const alias of symbolAliases(candidate)) {
      const found = symbolPosition(executableCode, alias);
      if (found && (position < 0 || (found.invocation && !invocation) || found.invocation === invocation && found.index < position)) {
        position = found.index;
        invocation = found.invocation;
        matchedAlias = alias;
      }
    }
    if (position >= 0) edges.set(candidate.path, { path: candidate.path, priority: invocation ? 0 : 1, order: position, reason: `вызов ${matchedAlias}` });
  }
  return [...edges.values()].sort((a, b) => a.priority - b.priority || a.order - b.order || a.path.localeCompare(b.path));
}

function isExecutionEntrypoint(filePath) {
  const p = filePath.toLowerCase();
  return /(^|\/)(routes?|handlers?|app-event-handlers?|tasks?|jobs?|cron|consumers?|listeners?|commands?|endpoints?|api|cmd)(\/|$)|(^|\/)(main|app|server|bootstrap)\.[^/]+$|\.(route|handler|aeh|task|job|consumer|listener)\.[^/]+$/.test(p);
}

export function orderFiles(files) {
  const knownPaths = new Set(files.map((file) => file.path));
  let enriched = files.map((file, originalIndex) => ({
    ...file,
    category: classifyFile(file.path),
    originalIndex,
    dependencies: [],
    dependencyEdges: []
  }));
  enriched = enriched.map((file) => {
    const dependencyEdges = dependencyEdgesFor(file, enriched, knownPaths);
    return { ...file, dependencyEdges, dependencies: dependencyEdges.map((edge) => edge.path) };
  });
  const byPath = new Map(enriched.map((file) => [file.path, file]));
  const incoming = new Map(enriched.map((file) => [file.path, 0]));
  for (const file of enriched) {
    for (const dependency of file.dependencies) incoming.set(dependency, (incoming.get(dependency) || 0) + 1);
  }
  const supportCategories = ["config", "types", "test", "docs", "generated"];
  const explicitRoots = enriched.filter((file) => isExecutionEntrypoint(file.path) && !supportCategories.includes(file.category));
  let roots = explicitRoots.filter((file) => !incoming.get(file.path));
  if (!roots.length) roots = explicitRoots;
  if (!roots.length) {
    roots = enriched.filter((file) => !incoming.get(file.path) && !supportCategories.includes(file.category));
  }
  roots.sort(sortBase);
  const ordered = [];
  const visited = new Set();

  function visit(file, parent = null, depth = 0, reason = "") {
    if (!file || visited.has(file.path)) return;
    visited.add(file.path);
    ordered.push({ ...file, flowParent: parent?.path || null, flowDepth: depth, flowReason: reason });
    for (const edge of file.dependencyEdges) {
      const dependency = byPath.get(edge.path);
      if (dependency && !supportCategories.includes(dependency.category)) {
        visit(dependency, file, depth + 1, edge.reason);
      }
    }
  }
  for (const root of roots) visit(root);
  for (const file of [...enriched].sort(sortBase)) visit(file);
  return ordered.map((file, flowOrder) => ({ ...file, flowOrder }));
}

function sortBase(a, b) {
  return (CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category]) ||
    ((b.additions + b.deletions) - (a.additions + a.deletions)) ||
    a.originalIndex - b.originalIndex;
}

export function heuristicAnalysis(mr, files) {
  const ordered = orderFiles(files);
  const totalAdditions = files.reduce((sum, file) => sum + file.additions, 0);
  const totalDeletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const business = ordered.filter((file) => ["entrypoint", "business"].includes(file.category));
  return {
    source: "heuristic",
    summary: `MR «${mr.title}» меняет ${files.length} файлов: +${totalAdditions} / −${totalDeletions}. ` +
      (business.length ? `Поток ревью начинается с ${business.slice(0, 3).map((f) => f.path).join(", ")}.` : "Явная точка входа не найдена; файлы отсортированы по назначению и масштабу изменений."),
    focusAreas: business.length ? ["Проверить новый поток от точки входа", "Сверить граничные случаи бизнес-логики", "После логики проверить интеграции и данные"] : ["Проверить наиболее крупные изменения", "Сверить обратную совместимость"],
    orderedPaths: ordered.map((file) => file.path),
    files: ordered.map((file) => ({
      path: file.path,
      category: file.category,
      importance: Math.max(1, 10 - CATEGORY_ORDER[file.category]),
      rationale: file.flowParent
        ? `Уровень ${file.flowDepth}: ${file.flowReason || "переход"} из ${file.flowParent}.`
        : file.dependencies.length
          ? `Точка входа в изменённый поток; далее ${file.dependencies.join(", ")}.`
          : `Изменение категории «${CATEGORY_LABELS[file.category]}».`,
      summary: `${file.additions} добавлений и ${file.deletions} удалений в ${file.path}.`,
      risk: file.category === "entrypoint" || file.category === "business" ? "Проверьте влияние на основной пользовательский сценарий и обработку ошибок." : "Проверьте совместимость с вызывающим кодом.",
      comments: []
    }))
  };
}

export function mergeAiOrder(files, analysis) {
  const positions = new Map((analysis.orderedPaths || []).map((p, index) => [p, index]));
  const details = new Map((analysis.files || []).map((item) => [item.path, item]));
  return [...files].sort((a, b) => {
    const ap = positions.has(a.path) ? positions.get(a.path) : Number.MAX_SAFE_INTEGER;
    const bp = positions.has(b.path) ? positions.get(b.path) : Number.MAX_SAFE_INTEGER;
    return ap - bp || a.flowOrder - b.flowOrder;
  }).map((file, flowOrder) => ({ ...file, flowOrder, analysis: details.get(file.path) || null }));
}
