import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "../config/config.js";

export class BrowserError extends Error {
  constructor(message, { code = "browser_error", statusCode = 502, details = null } = {}) {
    super(message);
    this.name = "BrowserError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

const ANSI_PATTERN = /\u001B\[[0-?]*[ -/]*[@-~]/g;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function stripAnsi(text) {
  return String(text || "").replace(ANSI_PATTERN, "");
}

function tryParseJson(text) {
  const trimmed = stripAnsi(text).trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Some commands may print a warning before the final JSON object.
  }

  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim());
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // Keep looking.
    }
  }

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }

  return null;
}

function friendlyBrowserMessage(message) {
  const text = stripAnsi(message).trim();
  if (!text) return "The browser command failed.";
  if (/timeout|timed out/i.test(text)) return "The browser action timed out. The page may be slow or unresponsive.";
  if (/unknown ref|no longer loaded|stale ref/i.test(text)) {
    return "That element reference is stale. Read the webpage again to get fresh references.";
  }
  if (/element not found/i.test(text)) {
    return "The element was not found on the page. Read the webpage again and use a current reference.";
  }
  if (/target closed|browser has been closed|session.*closed/i.test(text)) {
    return "The browser session is closed. Open a website to start it again.";
  }
  if (/net::ERR|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION/i.test(text)) {
    return "The website could not be reached. Check the URL or your internet connection.";
  }
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}

class BrowserService {
  #queue = Promise.resolve();

  #enqueue(task) {
    // Every CLI call runs through one queue. This keeps navigation, snapshots,
    // status checks, and clicks from racing each other in the shared session.
    const run = this.#queue.then(task, task);
    this.#queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  isExecutableAvailable() {
    try {
      return fs.existsSync(config.browser.executablePath);
    } catch {
      return false;
    }
  }

  getInfo() {
    return {
      executablePath: config.browser.executablePath,
      executableFound: this.isExecutableAvailable(),
      session: config.browser.session,
      headed: config.browser.headed
    };
  }

  #buildArgs(args, { includeSession = true } = {}) {
    const fullArgs = [];
    if (includeSession) {
      fullArgs.push("--session", config.browser.session);
    }
    if (config.browser.headed) {
      fullArgs.push("--headed");
    }
    fullArgs.push(...args);
    return fullArgs;
  }

  async #runCli(args, options = {}) {
    const {
      includeSession = true,
      timeoutMs = config.browser.commandTimeoutMs,
      allowFailure = false
    } = options;

    if (!this.isExecutableAvailable()) {
      throw new BrowserError(
        "Agent Browser is not installed at the configured path:\n" +
          config.browser.executablePath +
          "\nInstall it with:  npm install -g agent-browser\nThen run:  agent-browser install",
        { code: "browser_missing", statusCode: 503 }
      );
    }

    const fullArgs = this.#buildArgs(args, { includeSession });

    return this.#enqueue(
      () =>
        new Promise((resolve, reject) => {
          execFile(
            config.browser.executablePath,
            fullArgs,
            {
              cwd: path.dirname(config.browser.executablePath),
              timeout: timeoutMs,
              windowsHide: true,
              maxBuffer: MAX_BUFFER_BYTES,
              encoding: "utf8",
              env: {
                ...process.env,
                NO_COLOR: "1",
                FORCE_COLOR: "0"
              }
            },
            (error, stdout, stderr) => {
              const cleanStdout = stripAnsi(stdout).trim();
              const cleanStderr = stripAnsi(stderr).trim();
              const parsed = tryParseJson(cleanStdout) || tryParseJson(cleanStderr);

              if (parsed && parsed.success === false) {
                if (allowFailure) {
                  resolve(parsed);
                  return;
                }
                reject(
                  new BrowserError(friendlyBrowserMessage(parsed.error), {
                    code: parsed.code || "browser_command_failed",
                    details: parsed
                  })
                );
                return;
              }

              if (parsed) {
                resolve(parsed);
                return;
              }

              if (error) {
                const timedOut =
                  error.killed ||
                  error.code === "ETIMEDOUT" ||
                  /timed out/i.test(error.message || "");

                reject(
                  new BrowserError(
                    timedOut
                      ? `The browser command timed out after ${Math.round(timeoutMs / 1000)} seconds.`
                      : friendlyBrowserMessage(cleanStderr || cleanStdout || error.message),
                    { code: timedOut ? "browser_timeout" : "browser_command_failed" }
                  )
                );
                return;
              }

              resolve({
                success: true,
                data: { raw: cleanStdout || cleanStderr }
              });
            }
          );
        })
    );
  }

  async #tryValue(args, timeoutMs = config.browser.statusTimeoutMs) {
    try {
      const result = await this.#runCli(args, { timeoutMs, allowFailure: true });
      if (result?.success === false) return null;
      return result?.data?.value ?? null;
    } catch {
      return null;
    }
  }

  async #tryDataField(args, field, timeoutMs = config.browser.statusTimeoutMs) {
    try {
      const result = await this.#runCli(args, { timeoutMs, allowFailure: true });
      if (result?.success === false) return null;
      const value = result?.data?.[field];
      return value === undefined ? null : value;
    } catch {
      return null;
    }
  }

  async status() {
    const info = this.getInfo();

    if (!info.executableFound) {
      return {
        ...info,
        connected: false,
        active: false,
        pages: 0,
        url: null,
        title: null,
        error: "Agent Browser executable was not found."
      };
    }

    try {
      const list = await this.#runCli(["session", "list", "--json"], {
        includeSession: false,
        timeoutMs: config.browser.statusTimeoutMs,
        allowFailure: true
      });

      const sessions = Array.isArray(list?.data?.sessions) ? list.data.sessions : [];
      if (!sessions.includes(config.browser.session)) {
        return { ...info, connected: false, active: false, pages: 0, url: null, title: null };
      }

      const sessionInfo = await this.#runCli(["session", "info", "--json"], {
        timeoutMs: config.browser.statusTimeoutMs,
        allowFailure: true
      });

      const data = sessionInfo?.data || {};
      const active = data.active === true;
      const pages = Number.isFinite(data?.runtime?.pageCount) ? data.runtime.pageCount : 0;
      let page = { url: null, title: null };

      if (active) {
        page = await this.pageInfo().catch(() => ({ url: null, title: null }));
      }

      return {
        ...info,
        connected: active,
        active,
        pages,
        url: page.url,
        title: page.title,
        version: data.version || null
      };
    } catch (error) {
      return {
        ...info,
        connected: false,
        active: false,
        pages: 0,
        url: null,
        title: null,
        error: error?.message || "Could not read browser status."
      };
    }
  }

  async pageInfo() {
    const url = await this.#tryDataField(["get", "url", "--json"], "url");
    const title = await this.#tryDataField(["get", "title", "--json"], "title");
    return {
      url: typeof url === "string" ? url : null,
      title: typeof title === "string" ? title : null
    };
  }

  async openWebsite(url) {
    const result = await this.#runCli(["open", url, "--json"], {
      timeoutMs: config.browser.commandTimeoutMs
    });

    const data = result?.data || {};
    return {
      url: typeof data.url === "string" ? data.url : url,
      title: typeof data.title === "string" ? data.title : "",
      launched: data?.lifecycle?.launched === true,
      reused: data?.lifecycle?.reused === true
    };
  }

  async snapshot() {
    const result = await this.#runCli(["snapshot", "-c", "--json"], {
      timeoutMs: config.browser.commandTimeoutMs
    });

    const data = result?.data || {};
    const rawSnapshot = typeof data.snapshot === "string" ? data.snapshot : "";
    const maxChars = config.browser.maxOutputChars;
    const truncated = rawSnapshot.length > maxChars;
    const content = truncated
      ? `${rawSnapshot.slice(0, maxChars)}\n… [page content truncated at ${maxChars} characters]`
      : rawSnapshot;

    const refs = data.refs && typeof data.refs === "object" && !Array.isArray(data.refs) ? data.refs : {};
    const linkEntries = Object.entries(refs)
      .filter(([, value]) => value && value.role === "link")
      .slice(0, 25)
      .map(([ref, value]) => ({
        ref: ref.startsWith("@") ? ref : `@${ref}`,
        name: String(value.name || "").slice(0, 160)
      }));

    const page = await this.pageInfo().catch(() => ({ url: null, title: null }));

    return {
      url: page.url || (typeof data.origin === "string" ? data.origin : null),
      title: page.title || null,
      content,
      characters: rawSnapshot.length,
      truncated,
      refCount: Object.keys(refs).length,
      links: linkEntries,
      linkCount: linkEntries.length
    };
  }

  async click(ref) {
    const result = await this.#runCli(["click", ref, "--json"], {
      timeoutMs: config.browser.commandTimeoutMs
    });

    const page = await this.pageInfo().catch(() => ({ url: null, title: null }));
    return {
      ref,
      clicked: result?.data?.clicked || ref,
      url: page.url,
      title: page.title
    };
  }

  async fill(ref, value) {
    await this.#runCli(["fill", ref, value, "--json"], {
      timeoutMs: config.browser.commandTimeoutMs
    });

    return { ref };
  }

  async press(key) {
    await this.#runCli(["press", key, "--json"], {
      timeoutMs: config.browser.commandTimeoutMs
    });

    const page = await this.pageInfo().catch(() => ({ url: null, title: null }));
    return { key, url: page.url, title: page.title };
  }

  async scroll(direction, amount = 500) {
    const args = ["scroll", direction, String(amount), "--json"];
    await this.#runCli(args, { timeoutMs: config.browser.commandTimeoutMs });
    const page = await this.pageInfo().catch(() => ({ url: null, title: null }));
    return { direction, amount, url: page.url, title: page.title };
  }

  async goBack() {
    const result = await this.#runCli(["back", "--json"], {
      timeoutMs: config.browser.commandTimeoutMs
    });
    const page = await this.pageInfo().catch(() => ({ url: null, title: null }));
    return {
      url: page.url || (typeof result?.data?.url === "string" ? result.data.url : null),
      title: page.title
    };
  }

  async goForward() {
    const result = await this.#runCli(["forward", "--json"], {
      timeoutMs: config.browser.commandTimeoutMs
    });
    const page = await this.pageInfo().catch(() => ({ url: null, title: null }));
    return {
      url: page.url || (typeof result?.data?.url === "string" ? result.data.url : null),
      title: page.title
    };
  }

  async selectOption(ref, value) {
    // Select by value or visible label; agent-browser accepts the value as positional arg.
    await this.#runCli(["select", ref, value, "--json"], {
      timeoutMs: config.browser.commandTimeoutMs
    });
    const page = await this.pageInfo().catch(() => ({ url: null, title: null }));
    return { ref, value, url: page.url, title: page.title };
  }

  async listTabs() {
    const result = await this.#runCli(["tab", "list", "--json"], {
      timeoutMs: config.browser.statusTimeoutMs,
      allowFailure: true
    });
    const tabs = Array.isArray(result?.data?.tabs) ? result.data.tabs : [];
    return tabs.map((tab) => ({
      tabId: tab.tabId || null,
      active: tab.active === true,
      title: typeof tab.title === "string" ? tab.title : null,
      url: typeof tab.url === "string" ? tab.url : null,
      type: typeof tab.type === "string" ? tab.type : null
    }));
  }

  async newTab(url = null) {
    const args = ["tab", "new"];
    if (url) args.push(url);
    args.push("--json");
    const result = await this.#runCli(args, { timeoutMs: config.browser.commandTimeoutMs });
    const page = await this.pageInfo().catch(() => ({ url: null, title: null }));
    return {
      url: page.url || (typeof result?.data?.url === "string" ? result.data.url : url),
      title: page.title || (typeof result?.data?.title === "string" ? result.data.title : null)
    };
  }

  async switchTab(tabRef) {
    await this.#runCli(["tab", tabRef, "--json"], {
      timeoutMs: config.browser.commandTimeoutMs
    });
    const page = await this.pageInfo().catch(() => ({ url: null, title: null }));
    return { tab: tabRef, url: page.url, title: page.title };
  }

  async closeTab(tabRef = null) {
    const args = ["tab", "close"];
    if (tabRef) args.push(tabRef);
    args.push("--json");
    const result = await this.#runCli(args, {
      timeoutMs: config.browser.statusTimeoutMs,
      allowFailure: true
    });
    return { closed: result?.success !== false, tab: tabRef };
  }

  async getAttribute(ref, attribute) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(attribute)) {
      throw new BrowserError("Invalid attribute name.", { code: "invalid_attribute" });
    }

    const value = await this.#tryValue(["get", "attr", ref, attribute, "--json"]);
    return value === null || value === undefined ? null : String(value);
  }

  async screenshot() {
    await fsp.mkdir(config.browser.screenshotDir, { recursive: true });

    const filename = `${Date.now()}-${randomUUID().slice(0, 8)}.png`;
    const absolutePath = path.join(config.browser.screenshotDir, filename);

    const result = await this.#runCli(["screenshot", absolutePath, "--json"], {
      timeoutMs: config.browser.commandTimeoutMs
    });

    const reportedPath = typeof result?.data?.path === "string" ? result.data.path : absolutePath;
    if (!fs.existsSync(reportedPath)) {
      throw new BrowserError("The screenshot command completed but no image file was created.", {
        code: "screenshot_failed"
      });
    }

    const stats = await fsp.stat(reportedPath);
    return {
      path: reportedPath,
      url: `/screenshots/${path.basename(reportedPath)}`,
      bytes: stats.size
    };
  }

  async close() {
    const result = await this.#runCli(["close", "--json"], {
      timeoutMs: config.browser.statusTimeoutMs,
      allowFailure: true
    });

    return {
      closed: result?.success !== false && result?.data?.closed !== false,
      alreadyClosed: result?.success === false
    };
  }

  async cleanupOldScreenshots() {
    try {
      const entries = await fsp.readdir(config.browser.screenshotDir, { withFileTypes: true });
      const cutoff = Date.now() - config.browser.screenshotTtlMs;

      await Promise.all(
        entries
          .filter((entry) => entry.isFile() && entry.name.endsWith(".png"))
          .map(async (entry) => {
            const filePath = path.join(config.browser.screenshotDir, entry.name);
            try {
              const stats = await fsp.stat(filePath);
              if (stats.mtimeMs < cutoff) await fsp.unlink(filePath);
            } catch {
              // A screenshot could be deleted concurrently; ignore it.
            }
          })
      );
    } catch {
      // Screenshot cleanup is best-effort only.
    }
  }
}

export const browserService = new BrowserService();
export { BrowserService };
