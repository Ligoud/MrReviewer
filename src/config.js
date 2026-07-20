import fs from "node:fs";
import path from "node:path";

const CONFIG_DIR = path.join(process.cwd(), ".mr-reviewer");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

const defaults = {
  gitlabUrl: process.env.GITLAB_URL || "",
  gitlabProject: process.env.GITLAB_PROJECT || "",
  gitlabToken: process.env.GITLAB_TOKEN || "",
  projectRulesMode: process.env.PROJECT_RULES_MODE || "auto",
  aiProvider: process.env.AI_PROVIDER || "cursor",
  cursorCommand: process.env.CURSOR_COMMAND || "cursor-agent",
  cursorModel: process.env.CURSOR_MODEL || "",
  openaiBaseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
  openaiModel: process.env.OPENAI_MODEL || "",
  openaiApiKey: process.env.OPENAI_API_KEY || ""
};

function readStoredConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Could not read local config:", error.message);
    return {};
  }
}

let config = { ...defaults, ...readStoredConfig() };

export function getConfig() {
  return { ...config };
}

export function getPublicConfig() {
  return {
    gitlabUrl: config.gitlabUrl,
    gitlabProject: config.gitlabProject,
    hasGitlabToken: Boolean(config.gitlabToken),
    projectRulesMode: config.projectRulesMode,
    aiProvider: config.aiProvider,
    cursorCommand: config.cursorCommand,
    cursorModel: config.cursorModel,
    openaiBaseUrl: config.openaiBaseUrl,
    openaiModel: config.openaiModel,
    hasOpenaiApiKey: Boolean(config.openaiApiKey)
  };
}

function cleanUrl(value) {
  if (!value) return "";
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error("URL must use http or https");
  return url.toString().replace(/\/$/, "");
}

export function updateConfig(input) {
  const allowed = [
    "gitlabUrl", "gitlabProject", "gitlabToken", "projectRulesMode", "aiProvider", "cursorCommand",
    "cursorModel", "openaiBaseUrl", "openaiModel", "openaiApiKey"
  ];
  const next = { ...config };
  for (const key of allowed) {
    if (Object.hasOwn(input, key) && input[key] !== undefined) next[key] = String(input[key]).trim();
  }
  if (Object.hasOwn(input, "gitlabUrl")) next.gitlabUrl = cleanUrl(next.gitlabUrl);
  if (Object.hasOwn(input, "openaiBaseUrl")) next.openaiBaseUrl = cleanUrl(next.openaiBaseUrl);
  if (!["cursor", "openai-compatible", "heuristic"].includes(next.aiProvider)) {
    throw new Error("Unknown AI provider");
  }
  if (!["auto", "off"].includes(next.projectRulesMode)) throw new Error("Unknown project rules mode");
  if (!next.cursorCommand) next.cursorCommand = "cursor-agent";

  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
  config = next;
  return getPublicConfig();
}
