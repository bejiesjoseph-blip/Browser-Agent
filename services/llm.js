import { randomUUID } from "node:crypto";
import { config } from "../config/config.js";

export class OllamaError extends Error {
  constructor(message, { code = "llm_error", statusCode = 503, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "OllamaError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function getProvider() {
  return (config.llm?.provider || "ollama").toLowerCase();
}

function getActiveModel() {
  return getProvider() === "openrouter" ? config.openrouter.model : config.ollama.model;
}

function getBaseUrl() {
  return getProvider() === "openrouter" ? config.openrouter.baseUrl : config.ollama.baseUrl;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === "AbortError" || controller.signal.aborted) {
      throw new OllamaError(
        `The AI model took too long to respond (${Math.round(timeoutMs / 1000)}s). Try a shorter request.`,
        { code: "llm_timeout" }
      );
    }

    const code = error?.cause?.code || error?.code;
    if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EACCES") {
      const provider = getProvider();
      const hint =
        provider === "openrouter"
          ? "Check your internet connection and OPENROUTER_BASE_URL."
          : `Ollama is not reachable at ${config.ollama.baseUrl}. Start it with:  ollama serve`;
      throw new OllamaError(hint, { code: "llm_unavailable", cause: error });
    }

    throw new OllamaError("Could not contact the AI provider: " + (error?.message || "unknown network error"), {
      code: "llm_unavailable",
      cause: error
    });
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonResponse(response) {
  const text = await response.text();
  let data = null;

  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!response.ok) {
    const upstreamMessage =
      data?.error?.message || data?.error || text?.slice(0, 400) || response.statusText;
    const provider = getProvider();

    if (response.status === 401 || response.status === 403) {
      throw new OllamaError(
        provider === "openrouter"
          ? "OpenRouter rejected the request (missing/invalid API key). Set OPENROUTER_API_KEY."
          : `The AI provider rejected the request: ${upstreamMessage}`,
        { code: "llm_auth_error", statusCode: 502 }
      );
    }

    if (response.status === 404 || /model.*not found|not found.*model/i.test(String(upstreamMessage))) {
      throw new OllamaError(
        provider === "openrouter"
          ? `The OpenRouter model "${getActiveModel()}" was not found or unavailable. Check OPENROUTER_MODEL.`
          : `The model "${config.ollama.model}" is not installed. Run:  ollama pull ${config.ollama.model}`,
        { code: "model_unavailable", statusCode: 502 }
      );
    }

    if (response.status === 429) {
      throw new OllamaError(
        `The AI provider rate-limited the request: ${upstreamMessage}`,
        { code: "llm_rate_limited", statusCode: 502 }
      );
    }

    throw new OllamaError(`AI provider returned HTTP ${response.status}: ${upstreamMessage}`, {
      code: "llm_http_error",
      statusCode: 502
    });
  }

  if (!data || typeof data !== "object") {
    throw new OllamaError("The AI provider returned an empty or invalid response.", {
      code: "llm_invalid_response",
      statusCode: 502
    });
  }

  return data;
}

/**
 * Converts provider tool_calls into a stable internal shape.
 * OpenAI/OpenRouter: arguments is usually a JSON string.
 * Ollama: arguments may be an object.
 */
export function normalizeToolCalls(rawCalls) {
  if (!Array.isArray(rawCalls)) return [];

  return rawCalls.map((call, index) => {
    const fn = call?.function && typeof call.function === "object" ? call.function : {};
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    let args = fn.arguments;
    let parseError = null;

    if (typeof args === "string") {
      if (!args.trim()) {
        args = {};
      } else {
        try {
          args = JSON.parse(args);
        } catch {
          parseError = "The tool arguments were not valid JSON.";
          args = {};
        }
      }
    }

    if (args === undefined || args === null) {
      args = {};
    } else if (typeof args !== "object" || Array.isArray(args)) {
      parseError = "The tool arguments must be a JSON object.";
      args = {};
    }

    if (!name) {
      parseError = parseError || "The tool call is missing a tool name.";
    }

    const id =
      typeof call?.id === "string" && call.id.trim()
        ? call.id
        : `call_${randomUUID().replace(/-/g, "").slice(0, 12)}_${index}`;

    return { id, name, arguments: args, parseError };
  });
}

function toOpenAiMessages(messages) {
  return messages.map((message) => {
    if (!message || typeof message !== "object") {
      return { role: "user", content: "" };
    }

    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      return {
        role: "assistant",
        content: typeof message.content === "string" ? message.content : "",
        tool_calls: message.tool_calls.map((call, index) => ({
          id: call?.id || `call_${index}`,
          type: "function",
          function: {
            name: call?.function?.name || call?.name || "unknown_tool",
            arguments:
              typeof call?.function?.arguments === "string"
                ? call.function.arguments
                : JSON.stringify(call?.function?.arguments ?? call?.arguments ?? {})
          }
        }))
      };
    }

    if (message.role === "tool") {
      return {
        role: "tool",
        tool_call_id: message.tool_call_id || message.id || "unknown_tool_call",
        content: typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")
      };
    }

    return {
      role: message.role || "user",
      content: typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")
    };
  });
}

function toOllamaMessages(messages) {
  // Ollama accepts role/content and tool_calls; tool results use role "tool" + tool_name/content.
  return messages.map((message) => {
    if (!message || typeof message !== "object") return { role: "user", content: "" };

    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      return {
        role: "assistant",
        content: typeof message.content === "string" ? message.content : "",
        tool_calls: message.tool_calls.map((call) => ({
          id: call?.id,
          type: "function",
          function: {
            name: call?.function?.name || call?.name || "unknown_tool",
            arguments:
              call?.function?.arguments && typeof call.function.arguments === "object"
                ? call.function.arguments
                : call?.arguments && typeof call.arguments === "object"
                  ? call.arguments
                  : {}
          }
        }))
      };
    }

    if (message.role === "tool") {
      return {
        role: "tool",
        tool_name: message.tool_name || message.name || "unknown_tool",
        content: typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")
      };
    }

    return {
      role: message.role || "user",
      content: typeof message.content === "string" ? message.content : ""
    };
  });
}

async function chatOllama({ messages, tools, timeoutMs }) {
  const body = {
    model: config.ollama.model,
    messages: toOllamaMessages(messages),
    stream: false,
    options: {
      temperature: config.ollama.temperature,
      num_ctx: config.ollama.numCtx
    }
  };

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
  }

  const response = await fetchWithTimeout(
    `${config.ollama.baseUrl}/api/chat`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    },
    timeoutMs
  );

  const data = await readJsonResponse(response);
  if (!data.message || typeof data.message !== "object") {
    throw new OllamaError("Ollama returned a response without a message.", {
      code: "llm_invalid_response",
      statusCode: 502
    });
  }

  const content = typeof data.message.content === "string" ? data.message.content : "";
  const toolCalls = normalizeToolCalls(data.message.tool_calls);

  return {
    content,
    toolCalls,
    doneReason: typeof data.done_reason === "string" ? data.done_reason : null,
    raw: data
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldRetryOpenRouterError(error) {
  const code = error?.code;
  const message = String(error?.message || "");
  if (code === "llm_rate_limited") return true;
  if (code === "llm_timeout" || code === "llm_unavailable") return true;
  // Transient upstream/provider issues.
  if (code === "llm_http_error" && /HTTP (5\d\d|408)/.test(message)) return true;
  return false;
}

async function chatOpenRouterOnce({ messages, tools, timeoutMs, model }) {
  if (!config.openrouter.apiKey) {
    throw new OllamaError(
      "OPENROUTER_API_KEY is not set. Add it to .env or your environment before starting the server.",
      { code: "llm_auth_error", statusCode: 502 }
    );
  }

  const body = {
    model,
    messages: toOpenAiMessages(messages),
    temperature: config.openrouter.temperature,
    stream: false
  };

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  const response = await fetchWithTimeout(
    `${config.openrouter.baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.openrouter.apiKey}`,
        "HTTP-Referer": config.openrouter.siteUrl || "http://localhost:3000",
        "X-Title": config.openrouter.appName || "AI Browser Agent"
      },
      body: JSON.stringify(body)
    },
    timeoutMs
  );

  const data = await readJsonResponse(response);
  const choice = data?.choices?.[0];
  const message = choice?.message;

  if (!message || typeof message !== "object") {
    throw new OllamaError("OpenRouter returned a response without a message.", {
      code: "llm_invalid_response",
      statusCode: 502
    });
  }

  const content = typeof message.content === "string" ? message.content : "";
  const toolCalls = normalizeToolCalls(message.tool_calls);

  return {
    content,
    toolCalls,
    doneReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : null,
    raw: data,
    model
  };
}

async function chatOpenRouter({ messages, tools, timeoutMs }) {
  const primary = config.openrouter.model;
  const fallback = config.openrouter.fallbackModel;
  const maxRetries = Number.isFinite(config.openrouter.maxRetries) ? config.openrouter.maxRetries : 2;
  const modelsToTry = [primary];
  if (fallback && fallback !== primary) modelsToTry.push(fallback);

  let lastError = null;

  for (let modelIndex = 0; modelIndex < modelsToTry.length; modelIndex += 1) {
    const model = modelsToTry[modelIndex];
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const result = await chatOpenRouterOnce({ messages, tools, timeoutMs, model });
        if (model !== primary) {
          console.warn(`[llm] OpenRouter fell back to model "${model}" after primary model issue.`);
        }
        return result;
      } catch (error) {
        lastError = error;
        const retryable = shouldRetryOpenRouterError(error);
        const hasMoreAttempts = attempt < maxRetries;
        const hasFallback = modelIndex < modelsToTry.length - 1;

        if (retryable && hasMoreAttempts) {
          const delayMs = Math.min(1000 * 2 ** attempt, 4000) + Math.floor(Math.random() * 250);
          console.warn(
            `[llm] OpenRouter ${error?.code || "error"} on "${model}" (attempt ${attempt + 1}/${maxRetries + 1}); retrying in ${delayMs}ms`
          );
          await sleep(delayMs);
          continue;
        }

        if (hasFallback && (retryable || error?.code === "model_unavailable")) {
          console.warn(`[llm] OpenRouter model "${model}" failed (${error?.code || "error"}); trying fallback "${modelsToTry[modelIndex + 1]}".`);
          break;
        }

        // Make rate-limit message more actionable.
        if (error?.code === "llm_rate_limited") {
          throw new OllamaError(
            `OpenRouter rate-limited the request for "${model}". Free models are limited (often 20/min, 50/day). Wait a bit or switch OPENROUTER_MODEL in .env.`,
            { code: "llm_rate_limited", statusCode: 502, cause: error }
          );
        }

        throw error;
      }
    }
  }

  throw lastError || new OllamaError("OpenRouter request failed.", { code: "llm_http_error", statusCode: 502 });
}

export async function chat({ messages, tools = null, timeoutMs } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new OllamaError("No messages were provided to the AI model.", {
      code: "invalid_messages",
      statusCode: 400
    });
  }

  const provider = getProvider();
  const effectiveTimeout =
    typeof timeoutMs === "number"
      ? timeoutMs
      : provider === "openrouter"
        ? config.openrouter.requestTimeoutMs
        : config.ollama.requestTimeoutMs;

  if (provider === "openrouter") {
    return chatOpenRouter({ messages, tools, timeoutMs: effectiveTimeout });
  }

  return chatOllama({ messages, tools, timeoutMs: effectiveTimeout });
}

async function checkOllamaHealth() {
  try {
    const response = await fetchWithTimeout(
      `${config.ollama.baseUrl}/api/tags`,
      { method: "GET", headers: { Accept: "application/json" } },
      config.ollama.healthTimeoutMs
    );

    const data = await readJsonResponse(response);
    const models = Array.isArray(data.models) ? data.models : [];
    const names = models
      .map((model) => model?.name || model?.model)
      .filter((name) => typeof name === "string");

    const requested = config.ollama.model;
    const modelAvailable = names.some(
      (name) => name === requested || name.split(":")[0] === requested.split(":")[0]
    );

    return {
      provider: "ollama",
      connected: true,
      model: requested,
      modelAvailable,
      models: names,
      url: config.ollama.baseUrl
    };
  } catch (error) {
    return {
      provider: "ollama",
      connected: false,
      model: config.ollama.model,
      modelAvailable: false,
      error: error?.message || "Ollama is not reachable.",
      code: error?.code || "llm_unavailable",
      url: config.ollama.baseUrl
    };
  }
}

async function checkOpenRouterHealth() {
  const base = {
    provider: "openrouter",
    model: config.openrouter.model,
    url: config.openrouter.baseUrl
  };

  if (!config.openrouter.apiKey) {
    return {
      ...base,
      connected: false,
      modelAvailable: false,
      error: "OPENROUTER_API_KEY is not set.",
      code: "llm_auth_error"
    };
  }

  try {
    // Lightweight auth/model reachability check.
    const response = await fetchWithTimeout(
      `${config.openrouter.baseUrl}/models`,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${config.openrouter.apiKey}`
        }
      },
      config.openrouter.healthTimeoutMs
    );

    const data = await readJsonResponse(response);
    const models = Array.isArray(data?.data) ? data.data : [];
    const names = models.map((m) => m?.id).filter((id) => typeof id === "string");
    const modelAvailable = names.length === 0 ? true : names.includes(config.openrouter.model);

    return {
      ...base,
      connected: true,
      modelAvailable,
      models: names.slice(0, 50)
    };
  } catch (error) {
    return {
      ...base,
      connected: false,
      modelAvailable: false,
      error: error?.message || "OpenRouter is not reachable.",
      code: error?.code || "llm_unavailable"
    };
  }
}

export async function checkHealth() {
  return getProvider() === "openrouter" ? checkOpenRouterHealth() : checkOllamaHealth();
}

export const ollamaService = { chat, checkHealth, normalizeToolCalls };
