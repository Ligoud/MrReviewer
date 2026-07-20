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
  if (/(^|\/)(main|index|app|server|bootstrap)\.[^/]+$|(^|\/)(routes?|controllers?|handlers?|endpoints?|api|cmd)(\/|$)/.test(p)) return "entrypoint";
  if (/(^|\/)(domain|services?|use-?cases?|application|features?|core)(\/|$)/.test(p)) return "business";
  if (/(^|\/)(clients?|gateways?|adapters?|integrations?|transport|http)(\/|$)/.test(p)) return "integration";
  if (/(^|\/)(repositories?|database|db|persistence|migrations?|models?|entities)(\/|$)/.test(p)) return "data";
  if (/(^|\/)(components?|pages?|views?|screens?|ui|frontend)(\/|$)|\.(css|scss|sass|less)$/.test(p)) return "ui";
  return "other";
}

function resolveDependency(sourcePath, specifier, knownPaths) {
  if (!specifier.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(sourcePath), specifier));
  const candidates = [base];
  for (const ext of [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".py", ".go", ".java", ".kt"])
    candidates.push(base + ext, `${base}/index${ext}`);
  return candidates.find((candidate) => knownPaths.has(candidate)) || null;
}

function dependenciesFor(file, knownPaths) {
  const specs = new Set();
  const code = file.after.filter((line) => ["add", "context"].includes(line.kind)).map((line) => line.content).join("\n");
  const patterns = [
    /(?:import|export)\s+(?:[^"']+?\s+from\s+)?["']([^"']+)["']/g,
    /require\(\s*["']([^"']+)["']\s*\)/g,
    /(?:from|import)\s+([.][\w./]+)/g
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) specs.add(match[1]);
  }
  return [...specs].map((specifier) => resolveDependency(file.path, specifier, knownPaths)).filter(Boolean);
}

export function orderFiles(files) {
  const knownPaths = new Set(files.map((file) => file.path));
  const enriched = files.map((file, originalIndex) => ({
    ...file,
    category: classifyFile(file.path),
    originalIndex,
    dependencies: dependenciesFor(file, knownPaths)
  }));
  const byPath = new Map(enriched.map((file) => [file.path, file]));
  const roots = enriched
    .filter((file) => file.category === "entrypoint")
    .sort((a, b) => a.originalIndex - b.originalIndex);
  const ordered = [];
  const visited = new Set();

  function visit(file) {
    if (!file || visited.has(file.path)) return;
    visited.add(file.path);
    ordered.push(file);
    const deps = file.dependencies.map((dep) => byPath.get(dep)).filter(Boolean).sort(sortBase);
    for (const dependency of deps) {
      if (!["config", "types", "test", "docs", "generated"].includes(dependency.category)) visit(dependency);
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
      rationale: file.dependencies.length
        ? `Изменение категории «${CATEGORY_LABELS[file.category]}»; зависит от ${file.dependencies.join(", ")}.`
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

