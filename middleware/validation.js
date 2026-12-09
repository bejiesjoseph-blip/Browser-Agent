import dns from "node:dns/promises";
import net from "node:net";
import ipaddr from "ipaddr.js";
import { config } from "../config/config.js";

export class ValidationError extends Error {
  constructor(message, { code = "invalid_request", statusCode = 400 } = {}) {
    super(message);
    this.name = "ValidationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "metadata",
  "metadata.google.internal",
  "instance-data",
  "host.docker.internal",
  "gateway.docker.internal"
]);

const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".intranet",
  ".lan",
  ".corp",
  ".home.arpa"
];

// IPv4 + IPv6 ranges that must never be reachable from the agent browser.
const BLOCKED_IP_RANGES = new Set([
  "unspecified",
  "broadcast",
  "multicast",
  "linkLocal",
  "loopback",
  "private",
  "reserved",
  "carrierGradeNat",
  "uniqueLocal",
  "ipv4Mapped",
  "rfc6145",
  "rfc6052",
  "6to4",
  "teredo"
]);

const SAFE_KEYS = new Map([
  ["enter", "Enter"],
  ["return", "Enter"],
  ["tab", "Tab"],
  ["escape", "Escape"],
  ["esc", "Escape"],
  ["arrowup", "ArrowUp"],
  ["up", "ArrowUp"],
  ["arrowdown", "ArrowDown"],
  ["down", "ArrowDown"],
  ["arrowleft", "ArrowLeft"],
  ["left", "ArrowLeft"],
  ["arrowright", "ArrowRight"],
  ["right", "ArrowRight"],
  ["pageup", "PageUp"],
  ["pagedown", "PageDown"],
  ["home", "Home"],
  ["end", "End"]
]);

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function stripDnsTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new ValidationError(message, { code: "dns_timeout" }));
    }, ms);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function cleanHostname(hostname) {
  const lower = String(hostname || "").trim().toLowerCase().replace(/\.+$/, "");
  if (lower.startsWith("[") && lower.endsWith("]")) return lower.slice(1, -1);
  return lower;
}

export function assertPublicIp(address) {
  let parsed;

  try {
    parsed = ipaddr.parse(address);
  } catch {
    throw new ValidationError(`Blocked address: "${address}" is not a valid IP address.`, {
      code: "blocked_address"
    });
  }

  // ::ffff:127.0.0.1 is still loopback. Check the embedded IPv4 address.
  if (parsed.kind() === "ipv6" && parsed.isIPv4MappedAddress()) {
    parsed = parsed.toIPv4Address();
  }

  const range = parsed.range();
  if (BLOCKED_IP_RANGES.has(range)) {
    throw new ValidationError(
      `Blocked destination: ${address} is a ${range} address. The agent may only visit public websites.`,
      { code: "blocked_address" }
    );
  }

  return true;
}

/**
 * Validates the URL itself (protocol, credentials, hostname, port, literal IPs).
 * DNS is checked separately in validatePublicUrl.
 */
export function validateUrlSyntax(rawUrl, { allowedPorts = config.browser.allowedPorts } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new ValidationError("A website URL is required.", { code: "invalid_url" });
  }

  if (rawUrl.length > 2_048) {
    throw new ValidationError("The URL is too long (maximum 2048 characters).", { code: "invalid_url" });
  }

  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new ValidationError("That is not a valid URL. Use a full address such as https://example.com.", {
      code: "invalid_url"
    });
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ValidationError("Only HTTP and HTTPS URLs are allowed.", { code: "invalid_protocol" });
  }

  if (url.username || url.password) {
    throw new ValidationError("URLs containing usernames or passwords are not allowed.", {
      code: "url_credentials"
    });
  }

  if (url.port && !allowedPorts.includes(Number(url.port))) {
    throw new ValidationError(
      `Port ${url.port} is not allowed. Use a standard HTTP/HTTPS URL (ports 80 or 443).`,
      { code: "blocked_port" }
    );
  }

  const hostname = cleanHostname(url.hostname);
  if (!hostname) {
    throw new ValidationError("The URL is missing a hostname.", { code: "invalid_url" });
  }

  if (net.isIP(hostname)) {
    assertPublicIp(hostname);
  } else {
    if (BLOCKED_HOSTNAMES.has(hostname)) {
      throw new ValidationError("Localhost and internal hostnames are blocked.", { code: "blocked_host" });
    }

    if (BLOCKED_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
      throw new ValidationError("Private and internal network hostnames are blocked.", { code: "blocked_host" });
    }

    // Single-label names such as "intranet" or "router" almost always resolve
    // to a private network. Require a public-looking DNS name.
    if (!hostname.includes(".")) {
      throw new ValidationError(
        "That hostname is not a public website. Use a full public domain such as example.com.",
        { code: "blocked_host" }
      );
    }
  }

  return { url: url.href, hostname, parsedUrl: url };
}

async function resolveHost(hostname) {
  if (net.isIP(hostname)) {
    assertPublicIp(hostname);
    return [hostname];
  }

  let records;
  try {
    records = await stripDnsTimeout(
      dns.lookup(hostname, { all: true, verbatim: true }),
      6_000,
      `DNS lookup for "${hostname}" timed out.`
    );
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError(`Could not resolve "${hostname}". Check the website name and try again.`, {
      code: "dns_error"
    });
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new ValidationError(`Could not resolve "${hostname}".`, { code: "dns_error" });
  }

  // If any answer points at a private address, reject the whole host.
  for (const record of records) {
    assertPublicIp(record.address);
  }

  return records.map((record) => record.address);
}

/**
 * Full URL policy: syntax + DNS resolution. Returns the normalized URL.
 */
export async function validatePublicUrl(rawUrl, options) {
  const { url, hostname } = validateUrlSyntax(rawUrl, options);
  const addresses = await resolveHost(hostname);
  return { url, hostname, addresses };
}

export function validateElementRef(rawRef) {
  if (typeof rawRef !== "string") {
    throw new ValidationError("An element reference such as @e1 is required.", { code: "invalid_ref" });
  }

  const ref = rawRef.trim();
  if (!/^@?e\d{1,5}$/.test(ref)) {
    throw new ValidationError(
      'Invalid element reference. Use the @ref shown by read_webpage, for example "@e12".',
      { code: "invalid_ref" }
    );
  }

  return ref.startsWith("@") ? ref : `@${ref}`;
}

export function validateSafeKey(rawKey) {
  if (typeof rawKey !== "string" || !rawKey.trim()) {
    throw new ValidationError("A key name is required.", { code: "invalid_key" });
  }

  const normalized = rawKey.trim();
  if (normalized.includes("+")) {
    throw new ValidationError("Keyboard shortcuts (such as Control+a) are not supported.", {
      code: "invalid_key"
    });
  }

  const key = SAFE_KEYS.get(normalized.toLowerCase());
  if (!key) {
    throw new ValidationError(
      "That key is not allowed. Safe keys: Enter, Tab, Escape, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, PageUp, PageDown, Home, End.",
      { code: "invalid_key" }
    );
  }

  return key;
}

export function validateFillValue(rawValue) {
  if (typeof rawValue !== "string") {
    throw new ValidationError("A text value is required for fill_field.", { code: "invalid_value" });
  }

  if (rawValue.length > 2_000) {
    throw new ValidationError("The text is too long (maximum 2000 characters).", { code: "invalid_value" });
  }

  if (/\u0000/.test(rawValue)) {
    throw new ValidationError("The text contains invalid characters.", { code: "invalid_value" });
  }

  return rawValue;
}

export function validateReason(rawReason) {
  if (rawReason === undefined || rawReason === null) return "";
  if (typeof rawReason !== "string") {
    throw new ValidationError("The reason must be text.", { code: "invalid_reason" });
  }
  return rawReason.trim().slice(0, config.agent.maxReasonChars);
}

const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

export function validateScrollDirection(rawDirection) {
  const direction = typeof rawDirection === "string" ? rawDirection.trim().toLowerCase() : "";
  if (!SCROLL_DIRECTIONS.has(direction)) {
    throw new ValidationError("Scroll direction must be one of: up, down, left, right.", {
      code: "invalid_scroll_direction"
    });
  }
  return direction;
}

export function validateScrollAmount(rawAmount) {
  if (rawAmount === undefined || rawAmount === null || rawAmount === "") return 500;
  const amount = Number(rawAmount);
  if (!Number.isInteger(amount) || amount < 100 || amount > 2000) {
    throw new ValidationError("Scroll amount must be an integer between 100 and 2000 pixels.", {
      code: "invalid_scroll_amount"
    });
  }
  return amount;
}

export function validateSelectValue(rawValue) {
  if (typeof rawValue !== "string") {
    throw new ValidationError("A select value is required.", { code: "invalid_select_value" });
  }
  if (rawValue.length > 500) {
    throw new ValidationError("The select value is too long (maximum 500 characters).", {
      code: "invalid_select_value"
    });
  }
  if (/\u0000/.test(rawValue)) {
    throw new ValidationError("The select value contains invalid characters.", {
      code: "invalid_select_value"
    });
  }
  const value = rawValue.trim();
  if (!value) {
    throw new ValidationError("A select value is required.", { code: "invalid_select_value" });
  }
  return value;
}

export function validateTabRef(rawRef) {
  if (typeof rawRef !== "string") {
    throw new ValidationError("A tab reference such as t1 is required.", { code: "invalid_tab_ref" });
  }
  const ref = rawRef.trim();
  // Accept stable tab ids like t1/t12. Also accept CDP-like target ids conservatively (hex).
  if (/^t\d{1,4}$/i.test(ref)) return ref.toLowerCase();
  if (/^[A-Fa-f0-9]{8,64}$/.test(ref)) return ref;
  throw new ValidationError('Invalid tab reference. Use a tab id like "t1" from manage_tabs list.', {
    code: "invalid_tab_ref"
  });
}

export function validateTabAction(rawAction) {
  const action = typeof rawAction === "string" ? rawAction.trim().toLowerCase() : "";
  const allowed = new Set(["list", "new", "switch", "close"]);
  if (!allowed.has(action)) {
    throw new ValidationError("Tab action must be one of: list, new, switch, close.", {
      code: "invalid_tab_action"
    });
  }
  return action;
}

export function validateChatRequest(body) {
  if (!body || typeof body !== "object") {
    throw new ValidationError("Request body must be a JSON object.");
  }

  if (typeof body.message !== "string" || !body.message.trim()) {
    throw new ValidationError("Please enter a message.", { code: "empty_message" });
  }

  let message = body.message.replace(CONTROL_CHARACTERS, "").trim();
  if (!message) {
    throw new ValidationError("Please enter a message.", { code: "empty_message" });
  }

  if (message.length > config.agent.maxMessageChars) {
    throw new ValidationError(
      `Your message is too long (maximum ${config.agent.maxMessageChars} characters).`,
      { code: "message_too_long" }
    );
  }

  let conversationId = null;
  if (body.conversationId !== undefined && body.conversationId !== null) {
    if (typeof body.conversationId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(body.conversationId)) {
      throw new ValidationError("Invalid conversation ID.", { code: "invalid_conversation_id" });
    }
    conversationId = body.conversationId;
  }

  return { message, conversationId };
}

export function validateConfirmationRequest(body) {
  if (!body || typeof body !== "object") {
    throw new ValidationError("Request body must be a JSON object.");
  }

  if (typeof body.confirmationId !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(body.confirmationId)) {
    throw new ValidationError("A valid confirmation ID is required.", { code: "invalid_confirmation_id" });
  }

  if (typeof body.approved !== "boolean") {
    throw new ValidationError("The approved field must be true or false.", {
      code: "invalid_confirmation_decision"
    });
  }

  let conversationId = null;
  if (body.conversationId !== undefined && body.conversationId !== null) {
    if (typeof body.conversationId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(body.conversationId)) {
      throw new ValidationError("Invalid conversation ID.", { code: "invalid_conversation_id" });
    }
    conversationId = body.conversationId;
  }

  return {
    confirmationId: body.confirmationId,
    approved: body.approved,
    conversationId
  };
}

export function validateConversationId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(value)) {
    throw new ValidationError("Invalid conversation ID.", { code: "invalid_conversation_id" });
  }
  return value;
}
