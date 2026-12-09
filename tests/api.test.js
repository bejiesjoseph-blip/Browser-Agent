import test from "node:test";
import assert from "node:assert/strict";

import { app, agent } from "../server.js";

let server;
let baseUrl;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const address = server.address();
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  agent.stop();
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

test("GET /api/health returns status payload and security headers", async () => {
  const response = await fetch(`${baseUrl}/api/health`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.ok(response.headers.get("content-security-policy"));

  const body = await response.json();
  assert.equal(body.status, "ok");
  assert.equal(typeof body.ok, "boolean");
  assert.ok(body.ollama && typeof body.ollama === "object");
  assert.ok(body.browser && typeof body.browser === "object");
});

test("GET / serves the homepage", async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /AI Browser Agent/);
  assert.match(html, /id="messageInput"/);
});

test("POST /api/chat rejects bad bodies with 400", async () => {
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "" })
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.status, "error");
  assert.equal(body.code, "empty_message");
});

test("POST /api/chat rejects invalid JSON", async () => {
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not json"
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.code, "invalid_json");
});

test("unknown API routes return JSON 404", async () => {
  const response = await fetch(`${baseUrl}/api/nope`);
  assert.equal(response.status, 404);
  const body = await response.json();
  assert.equal(body.status, "error");
  assert.equal(body.code, "not_found");
});

test("unknown pages return 404", async () => {
  const response = await fetch(`${baseUrl}/does-not-exist`);
  assert.equal(response.status, 404);
  const text = await response.text();
  assert.match(text, /Not found/);
});
