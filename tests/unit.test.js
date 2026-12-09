import test from "node:test";
import assert from "node:assert/strict";

import {
  ValidationError,
  assertPublicIp,
  validateChatRequest,
  validateConfirmationRequest,
  validateConversationId,
  validateElementRef,
  validateFillValue,
  validateReason,
  validateSafeKey,
  validateScrollAmount,
  validateScrollDirection,
  validateSelectValue,
  validateTabAction,
  validateTabRef,
  validateUrlSyntax
} from "../middleware/validation.js";
import { getConfirmationPolicy, validateToolCall } from "../tools/browserTools.js";
import { normalizeToolCalls } from "../services/llm.js";

function expectValidation(fn, { code, messageIncludes } = {}) {
  let error;
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return result.then(
        () => assert.fail("Expected validation error"),
        (err) => {
          assert.ok(err instanceof ValidationError, `Expected ValidationError, got ${err?.name}`);
          if (code) assert.equal(err.code, code);
          if (messageIncludes) assert.match(err.message, messageIncludes);
        }
      );
    }
    assert.fail("Expected validation error");
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof ValidationError, `Expected ValidationError, got ${error?.name}`);
  if (code) assert.equal(error.code, code);
  if (messageIncludes) assert.match(error.message, messageIncludes);
}

test("validateUrlSyntax accepts public https URLs", () => {
  const result = validateUrlSyntax("https://example.com/path?q=1");
  assert.equal(result.url, "https://example.com/path?q=1");
  assert.equal(result.hostname, "example.com");
});

test("validateUrlSyntax blocks localhost and local/private hosts", () => {
  // localhost:3000 is caught by the port policy before hostname checks.
  expectValidation(() => validateUrlSyntax("http://localhost:3000"), { code: "blocked_port" });
  expectValidation(() => validateUrlSyntax("http://localhost/"), { code: "blocked_host" });
  expectValidation(() => validateUrlSyntax("http://127.0.0.1:3000"), { code: "blocked_port" });
  expectValidation(() => validateUrlSyntax("http://127.0.0.1/"), { code: "blocked_address" });
  expectValidation(() => validateUrlSyntax("http://[::1]/"), { code: "blocked_address" });
  expectValidation(() => validateUrlSyntax("http://myrouter.local/"), { code: "blocked_host" });
  expectValidation(() => validateUrlSyntax("http://intranet/"), { code: "blocked_host" });
  expectValidation(() => validateUrlSyntax("http://169.254.169.254/latest/meta-data"), { code: "blocked_address" });
});

test("validateUrlSyntax enforces protocol, credentials, and port policy", () => {
  expectValidation(() => validateUrlSyntax("file:///etc/passwd"), { code: "invalid_protocol" });
  expectValidation(() => validateUrlSyntax("ftp://example.com"), { code: "invalid_protocol" });
  expectValidation(() => validateUrlSyntax("https://user:pass@example.com"), { code: "url_credentials" });
  expectValidation(() => validateUrlSyntax("https://example.com:8080"), { code: "blocked_port" });
});

test("assertPublicIp blocks private/reserved ranges and allows public IPs", () => {
  expectValidation(() => assertPublicIp("10.0.0.1"), { code: "blocked_address" });
  expectValidation(() => assertPublicIp("192.168.1.5"), { code: "blocked_address" });
  expectValidation(() => assertPublicIp("172.16.0.1"), { code: "blocked_address" });
  expectValidation(() => assertPublicIp("::ffff:127.0.0.1"), { code: "blocked_address" });
  assert.equal(assertPublicIp("93.184.216.34"), true);
  assert.equal(assertPublicIp("2606:2800:220:1:248:1893:25c8:1946"), true);
});

test("validateElementRef normalizes and rejects bad refs", () => {
  assert.equal(validateElementRef("e12"), "@e12");
  assert.equal(validateElementRef("@e12"), "@e12");
  assert.equal(validateElementRef("  @e0001  "), "@e0001");
  expectValidation(() => validateElementRef("@e"), { code: "invalid_ref" });
  expectValidation(() => validateElementRef("e123456"), { code: "invalid_ref" });
  expectValidation(() => validateElementRef("body"), { code: "invalid_ref" });
});

test("validateSafeKey normalizes safe keys and rejects shortcuts", () => {
  assert.equal(validateSafeKey("enter"), "Enter");
  assert.equal(validateSafeKey("Esc"), "Escape");
  assert.equal(validateSafeKey("ArrowDown"), "ArrowDown");
  expectValidation(() => validateSafeKey("Control+A"), { code: "invalid_key" });
  expectValidation(() => validateSafeKey("Backspace"), { code: "invalid_key" });
});

test("validateFillValue rejects bad values", () => {
  assert.equal(validateFillValue("hello"), "hello");
  expectValidation(() => validateFillValue(123), { code: "invalid_value" });
  expectValidation(() => validateFillValue("a".repeat(2001)), { code: "invalid_value" });
  expectValidation(() => validateFillValue("bad\u0000value"), { code: "invalid_value" });
});

test("validateReason trims and bounds", () => {
  assert.equal(validateReason("  hi  "), "hi");
  assert.equal(validateReason(undefined), "");
  assert.equal(validateReason(null), "");
  assert.equal(validateReason("x".repeat(500)).length, 300);
});

test("validateChatRequest validates message and conversationId", () => {
  const ok = validateChatRequest({ message: "  hello  ", conversationId: "conv_12345" });
  assert.deepEqual(ok, { message: "hello", conversationId: "conv_12345" });

  expectValidation(() => validateChatRequest({ message: "   " }), { code: "empty_message" });
  expectValidation(() => validateChatRequest({ message: "hello", conversationId: "bad id" }), {
    code: "invalid_conversation_id"
  });
  expectValidation(() => validateChatRequest({ message: "x".repeat(5000) }), { code: "message_too_long" });
});

test("validateConfirmationRequest validates confirmation payload", () => {
  const ok = validateConfirmationRequest({
    confirmationId: "confirm_12345",
    approved: true,
    conversationId: "conv_12345"
  });
  assert.deepEqual(ok, { confirmationId: "confirm_12345", approved: true, conversationId: "conv_12345" });

  expectValidation(() => validateConfirmationRequest({ confirmationId: "x", approved: true }), {
    code: "invalid_confirmation_id"
  });
  expectValidation(() => validateConfirmationRequest({ confirmationId: "confirm_12345", approved: "yes" }), {
    code: "invalid_confirmation_decision"
  });
});

test("validateConversationId enforces safe ids", () => {
  assert.equal(validateConversationId("abc_12345"), "abc_12345");
  expectValidation(() => validateConversationId("../bad"), { code: "invalid_conversation_id" });
});

test("validateToolCall validates supported tools and rejects unknown ones", async () => {
  await assert.rejects(() => validateToolCall("hack_browser", {}), (err) => {
    assert.equal(err.code, "unknown_tool");
    return true;
  });

  const open = await validateToolCall("open_website", { url: "https://example.com" });
  assert.equal(open.url, "https://example.com/");

  await assert.rejects(() => validateToolCall("open_website", { url: "http://127.0.0.1" }), (err) => {
    assert.equal(err.code, "blocked_address");
    return true;
  });

  const click = await validateToolCall("click_element", { ref: "e5", reason: "  submit  " });
  assert.deepEqual(click, { ref: "@e5", reason: "submit" });

  const fill = await validateToolCall("fill_field", { ref: "@e2", value: "hello" });
  assert.deepEqual(fill, { ref: "@e2", value: "hello" });

  const press = await validateToolCall("press_key", { key: "enter" });
  assert.deepEqual(press, { key: "Enter", reason: "" });

  const read = await validateToolCall("read_webpage", { ignored: true });
  assert.deepEqual(read, {});
});

test("getConfirmationPolicy requires approval for clicks and Enter only", () => {
  assert.equal(getConfirmationPolicy("click_element", { ref: "@e1" }).required, true);
  assert.equal(getConfirmationPolicy("press_key", { key: "Enter" }).required, true);
  assert.equal(getConfirmationPolicy("press_key", { key: "Tab" }).required, false);
  assert.equal(getConfirmationPolicy("open_website", { url: "https://example.com" }).required, false);
});

test("normalizeToolCalls accepts object args and catches malformed JSON args", () => {
  const calls = normalizeToolCalls([
    { function: { name: "open_website", arguments: { url: "https://example.com" } } },
    { function: { name: "read_webpage", arguments: "{\"oops\":" } },
    { function: { name: "", arguments: {} } }
  ]);

  assert.equal(calls.length, 3);
  assert.equal(calls[0].name, "open_website");
  assert.deepEqual(calls[0].arguments, { url: "https://example.com" });
  assert.equal(calls[0].parseError, null);
  assert.equal(calls[1].name, "read_webpage");
  assert.match(calls[1].parseError, /not valid JSON/);
  assert.match(calls[2].parseError, /missing a tool name/);
});

test("validateScrollDirection/Amount validate scroll inputs", () => {
  assert.equal(validateScrollDirection("down"), "down");
  assert.equal(validateScrollDirection(" UP "), "up");
  expectValidation(() => validateScrollDirection("diagonal"), { code: "invalid_scroll_direction" });
  assert.equal(validateScrollAmount(undefined), 500);
  assert.equal(validateScrollAmount(800), 800);
  expectValidation(() => validateScrollAmount(10), { code: "invalid_scroll_amount" });
  expectValidation(() => validateScrollAmount(99999), { code: "invalid_scroll_amount" });
});

test("validateSelectValue and tab validators accept safe values", () => {
  assert.equal(validateSelectValue(" Option A "), "Option A");
  expectValidation(() => validateSelectValue(""), { code: "invalid_select_value" });
  expectValidation(() => validateSelectValue("a\u0000b"), { code: "invalid_select_value" });

  assert.equal(validateTabAction("list"), "list");
  assert.equal(validateTabAction("NEW"), "new");
  expectValidation(() => validateTabAction("delete"), { code: "invalid_tab_action" });

  assert.equal(validateTabRef("t1"), "t1");
  assert.equal(validateTabRef("T12"), "t12");
  expectValidation(() => validateTabRef("1"), { code: "invalid_tab_ref" });
  expectValidation(() => validateTabRef("current"), { code: "invalid_tab_ref" });
});

test("validateToolCall validates new browser tools", async () => {
  assert.deepEqual(await validateToolCall("scroll_page", { direction: "down", amount: 600 }), { direction: "down", amount: 600 });
  assert.deepEqual(await validateToolCall("go_back", {}), {});
  assert.deepEqual(await validateToolCall("go_forward", {}), {});
  assert.deepEqual(await validateToolCall("select_option", { ref: "e3", value: "Blue" }), { ref: "@e3", value: "Blue" });
  assert.deepEqual(await validateToolCall("manage_tabs", { action: "list" }), { action: "list" });
  assert.deepEqual(await validateToolCall("manage_tabs", { action: "switch", tab_ref: "t2" }), { action: "switch", tab_ref: "t2" });
  assert.deepEqual(await validateToolCall("manage_tabs", { action: "close" }), { action: "close", tab_ref: null });
  const newTab = await validateToolCall("manage_tabs", { action: "new", url: "https://example.com" });
  assert.deepEqual(newTab, { action: "new", url: "https://example.com/" });
  await assert.rejects(() => validateToolCall("manage_tabs", { action: "new", url: "http://127.0.0.1" }), (err) => {
    assert.equal(err.code, "blocked_address");
    return true;
  });
});

