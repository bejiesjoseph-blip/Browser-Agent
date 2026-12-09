import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");

// Load optional .env from project root (does not override existing env vars).
try {
  const envPath = path.join(ROOT_DIR, ".env");
  if (fs.existsSync(envPath)) {
    const parsed = fs.readFileSync(envPath, "utf8");
    for (const rawLine of parsed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      let value = m[2] ?? "";
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[m[1]] === undefined) process.env[m[1]] = value;
    }
  }
} catch {
  // .env is optional.
}

function intEnv(name, fallback, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;

  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < min || value > max) {
    console.warn(`[config] Ignoring invalid ${name}="${raw}". Using ${fallback}.`);
    return fallback;
  }
  return value;
}

function boolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

function strEnv(name, fallback = "") {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return String(raw).trim();
}

// On Windows, Agent Browser installs a known executable under %APPDATA%\npm.
// Set AGENT_BROWSER_PATH if your install lives somewhere else.
const defaultBrowserExecutable = path.join(
  process.env.APPDATA || path.join("C:", "Users", "Default", "AppData", "Roaming"),
  "npm",
  "node_modules",
  "agent-browser",
  "bin",
  "agent-browser-win32-x64.exe"
);

const provider = strEnv("LLM_PROVIDER", "ollama").toLowerCase();

export const config = Object.freeze({
  app: {
    name: "AI Browser Agent",
    version: "1.0.0"
  },

  server: {
    host: "127.0.0.1",
    port: intEnv("PORT", 3000, { min: 1, max: 65535 }),
    bodyLimit: "64kb"
  },

  // LLM provider: "ollama" (local) or "openrouter" (cloud, OpenAI-compatible).
  llm: {
    provider
  },

  ollama: {
    baseUrl: strEnv("OLLAMA_BASE_URL", "http://127.0.0.1:11434").replace(/\/+$/, ""),
    model: strEnv("OLLAMA_MODEL", "qwen2.5:3b"),
    requestTimeoutMs: intEnv("OLLAMA_TIMEOUT_MS", 120_000, { min: 10_000 }),
    healthTimeoutMs: intEnv("OLLAMA_HEALTH_TIMEOUT_MS", 5_000, { min: 1_000 }),
    // A larger context keeps a page snapshot + a short history usable.
    numCtx: intEnv("OLLAMA_NUM_CTX", 8_192, { min: 2_048, max: 131_072 }),
    temperature: 0.2
  },

  openrouter: {
    baseUrl: strEnv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1").replace(/\/+$/, ""),
    apiKey: strEnv("OPENROUTER_API_KEY", ""),
    model: strEnv("OPENROUTER_MODEL", "google/gemma-4-31b-it:free"),
    // Optional fallback used when the primary model is rate-limited/unavailable.
    fallbackModel: strEnv("OPENROUTER_FALLBACK_MODEL", "openrouter/free"),
    requestTimeoutMs: intEnv("OPENROUTER_TIMEOUT_MS", 120_000, { min: 10_000 }),
    healthTimeoutMs: intEnv("OPENROUTER_HEALTH_TIMEOUT_MS", 10_000, { min: 1_000 }),
    maxRetries: intEnv("OPENROUTER_MAX_RETRIES", 2, { min: 0, max: 5 }),
    temperature: 0.2,
    // Optional headers recommended by OpenRouter.
    siteUrl: strEnv("OPENROUTER_SITE_URL", "http://localhost:3000"),
    appName: strEnv("OPENROUTER_APP_NAME", "AI Browser Agent")
  },

  browser: {
    executablePath: process.env.AGENT_BROWSER_PATH || defaultBrowserExecutable,
    session: process.env.AGENT_BROWSER_SESSION || "ai-browser-agent",
    headed: boolEnv("AGENT_BROWSER_HEADED", false),
    commandTimeoutMs: intEnv("BROWSER_TIMEOUT_MS", 60_000, { min: 5_000 }),
    statusTimeoutMs: intEnv("BROWSER_STATUS_TIMEOUT_MS", 15_000, { min: 2_000 }),
    maxOutputChars: intEnv("BROWSER_MAX_OUTPUT_CHARS", 7_000, { min: 1_000, max: 40_000 }),
    screenshotDir: path.join(ROOT_DIR, "public", "screenshots"),
    screenshotTtlMs: intEnv("SCREENSHOT_TTL_MS", 7 * 24 * 60 * 60 * 1_000, { min: 60_000 }),
    // Port 80/443 only. Blocking odd ports removes an easy SSRF path.
    allowedPorts: [80, 443]
  },

  agent: {
    maxToolExecutions: intEnv("MAX_TOOL_EXECUTIONS", 25, { min: 1, max: 50 }),
    maxModelCalls: intEnv("MAX_MODEL_CALLS", 30, { min: 2, max: 60 }),
    maxMessageChars: intEnv("MAX_MESSAGE_CHARS", 4_000, { min: 100, max: 20_000 }),
    maxHistoryTurns: intEnv("MAX_HISTORY_TURNS", 8, { min: 1, max: 40 }),
    maxHistoryChars: intEnv("MAX_HISTORY_CHARS", 24_000, { min: 2_000, max: 200_000 }),
    confirmationTtlMs: intEnv("CONFIRMATION_TTL_MS", 10 * 60 * 1_000, { min: 30_000 }),
    maxReasonChars: 300
  }
});
