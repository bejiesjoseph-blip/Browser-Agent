import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const EXECUTABLE =
  process.env.AGENT_BROWSER_PATH ||
  path.join(
    process.env.APPDATA || path.join("C:", "Users", "Default", "AppData", "Roaming"),
    "npm",
    "node_modules",
    "agent-browser",
    "bin",
    "agent-browser-win32-x64.exe"
  );

const SESSION = `ai-browser-agent-test-${Date.now()}`;

function run(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile(
      EXECUTABLE,
      ["--session", SESSION, ...args],
      {
        cwd: path.dirname(EXECUTABLE),
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" }
      },
      (error, stdout, stderr) => {
        const text = String(stdout || stderr || "").trim();
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          const start = text.indexOf("{");
          const end = text.lastIndexOf("}");
          if (start >= 0 && end > start) {
            try {
              parsed = JSON.parse(text.slice(start, end + 1));
            } catch {
              parsed = null;
            }
          }
        }

        if (error && !parsed) {
          reject(new Error(text || error.message));
          return;
        }
        resolve(parsed || { success: false, raw: text });
      }
    );
  });
}

test("browser integration: open example.com, snapshot, close", async (t) => {
  if (!fs.existsSync(EXECUTABLE)) {
    t.skip(`Agent Browser executable not found at ${EXECUTABLE}`);
    return;
  }

  try {
    const opened = await run(["open", "https://example.com", "--json"]);
    assert.equal(opened.success, true);
    assert.match(String(opened.data?.url || ""), /example\.com/);

    const snapshot = await run(["snapshot", "-c", "--json"]);
    assert.equal(snapshot.success, true);
    assert.equal(typeof snapshot.data?.snapshot, "string");
    // example.com content can vary by locale/render; assert on stable signals.
    assert.match(snapshot.data.snapshot, /documentation examples|Learn more|example/i);
    assert.ok(Object.keys(snapshot.data?.refs || {}).length > 0);

    const closed = await run(["close", "--json"]);
    assert.equal(closed.success, true);
  } finally {
    // Best-effort cleanup so the test session doesn't linger.
    try {
      await run(["close", "--json"], 15000);
    } catch {
      // ignore
    }
  }
});
