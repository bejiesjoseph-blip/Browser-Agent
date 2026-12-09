import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, ROOT_DIR } from "./config/config.js";
import { Agent } from "./services/agent.js";
import { browserService } from "./services/browser.js";
import { checkHealth } from "./services/llm.js";
import {
  ValidationError,
  validateChatRequest,
  validateConfirmationRequest,
  validateConversationId
} from "./middleware/validation.js";

const __filename = fileURLToPath(import.meta.url);

export const app = express();
export const agent = new Agent();

app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "img-src 'self' data:",
      "style-src 'self'",
      "script-src 'self'",
      "connect-src 'self'",
      "font-src 'self'"
    ].join("; ")
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

app.use(express.json({ limit: config.server.bodyLimit }));
app.use(
  express.static(path.join(ROOT_DIR, "public"), {
    index: "index.html",
    dotfiles: "deny",
    maxAge: 0
  })
);

const asyncHandler = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

app.get(
  "/api/health",
  asyncHandler(async (req, res) => {
    const [llm, browser] = await Promise.all([
      checkHealth(),
      browserService.status().catch((error) => ({
        connected: false,
        executableFound: browserService.isExecutableAvailable(),
        error: error?.message || "Could not read browser status."
      }))
    ]);

    const aiReady = llm.connected && llm.modelAvailable;
    const browserReady = browser.executableFound !== false;

    res.json({
      status: "ok",
      ok: aiReady && browserReady,
      app: config.app,
      llm,
      ollama: llm, // backward-compatible key
      browser,
      timestamp: new Date().toISOString()
    });
  })
);

app.post(
  "/api/chat",
  asyncHandler(async (req, res) => {
    const { message, conversationId } = validateChatRequest(req.body);
    const result = await agent.chat({ conversationId, message });
    res.json(result);
  })
);

app.get(
  "/api/browser/status",
  asyncHandler(async (req, res) => {
    const status = await browserService.status();
    res.json({ status: "ok", ...status });
  })
);

app.post(
  "/api/browser/confirm",
  asyncHandler(async (req, res) => {
    const input = validateConfirmationRequest(req.body);
    const result = await agent.confirm(input);
    res.json(result);
  })
);

app.post(
  "/api/browser/close",
  asyncHandler(async (req, res) => {
    const result = await browserService.close();
    res.json({
      status: "ok",
      closed: result.closed,
      alreadyClosed: result.alreadyClosed,
      message: result.alreadyClosed ? "The browser was already closed." : "Browser session closed."
    });
  })
);

app.delete(
  "/api/conversations/:conversationId",
  asyncHandler(async (req, res) => {
    const conversationId = validateConversationId(req.params.conversationId);
    const result = agent.clearConversation(conversationId);
    res.json({ status: "ok", ...result });
  })
);

app.use("/api", (req, res) => {
  res.status(404).json({
    status: "error",
    error: "API endpoint not found.",
    code: "not_found"
  });
});

app.use((req, res) => {
  res.status(404).type("text/plain").send("Not found");
});

app.use((error, req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  let status = 500;
  let code = "internal_error";
  let message = "An unexpected server error occurred. Check the server console for details.";

  if (error?.type === "entity.parse.failed") {
    status = 400;
    code = "invalid_json";
    message = "The request body is not valid JSON.";
  } else if (error?.type === "entity.too.large") {
    status = 413;
    code = "body_too_large";
    message = "The request body is too large.";
  } else if (error instanceof ValidationError) {
    status = error.statusCode || 400;
    code = error.code || "invalid_request";
    message = error.message;
  } else if (typeof error?.statusCode === "number") {
    status = error.statusCode;
    code = error.code || "request_failed";
    message = error.message;
  }

  if (status >= 500) {
    // Do not log message bodies or tool arguments: they can contain page text.
    console.error(`[server] ${req.method} ${req.path}:`, error?.message || error);
  }

  res.status(status).json({
    status: "error",
    error: message,
    code
  });
});

export function startServer() {
  const provider = (config.llm?.provider || "ollama").toLowerCase();
  const model = provider === "openrouter" ? config.openrouter.model : config.ollama.model;
  const endpoint = provider === "openrouter" ? config.openrouter.baseUrl : config.ollama.baseUrl;

  const server = app.listen(config.server.port, config.server.host, () => {
    console.log("");
    console.log(`  ${config.app.name} v${config.app.version}`);
    console.log(`  Open:   http://localhost:${config.server.port}`);
    console.log(`  LLM:    ${provider} (${model})`);
    console.log(`  API:    ${endpoint}`);
    console.log(
      `  Browser: ${browserService.isExecutableAvailable() ? "found" : "MISSING"}  (session: ${config.browser.session})`
    );
    console.log("");
  });

  browserService.cleanupOldScreenshots().catch(() => {});

  checkHealth()
    .then((health) => {
      if (health.connected && health.modelAvailable) {
        console.log(`[startup] ${provider} is ready with ${model}.`);
      } else if (health.connected) {
        console.warn(`[startup] ${provider} is reachable, but model "${model}" is not available.`);
      } else {
        const hint =
          provider === "openrouter"
            ? "Check OPENROUTER_API_KEY and internet access."
            : "Start it with: ollama serve";
        console.warn(`[startup] ${provider} is not ready. ${hint}`);
      }
    })
    .catch(() => {});

  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.error(
        `Port ${config.server.port} is already in use. Stop the other process or run with a different PORT.`
      );
      process.exit(1);
    }
    console.error("[server] Failed to start:", error.message);
    process.exit(1);
  });

  return server;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  startServer();
}

