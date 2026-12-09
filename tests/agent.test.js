import test from "node:test";
import assert from "node:assert/strict";

import { Agent } from "../services/agent.js";

function fakeBrowser({ url = "https://example.com/", title = "Example Domain" } = {}) {
  return {
    async pageInfo() {
      return { url, title };
    }
  };
}

function fakeExecutor(calls = []) {
  return {
    async execute(name, args) {
      calls.push({ name, args });
      return {
        data: { ok: true, tool: name, args },
        activity: {
          id: `act_${calls.length}`,
          tool: name,
          status: "done",
          label: name,
          detail: `${name} completed`,
          screenshotUrl: null,
          at: new Date().toISOString()
        }
      };
    }
  };
}

test("agent returns plain text when no tools are requested", async () => {
  const agent = new Agent({
    ollama: {
      async chat() {
        return { content: "Hello there.", toolCalls: [], doneReason: "stop" };
      }
    },
    browser: fakeBrowser(),
    executor: fakeExecutor()
  });

  try {
    const result = await agent.chat({ conversationId: "conv_plain_1", message: "Hi" });
    assert.equal(result.status, "ok");
    assert.equal(result.reply, "Hello there.");
    assert.deepEqual(result.activities, []);
    assert.equal(result.meta.toolExecutions, 0);
    assert.equal(result.meta.modelCalls, 1);
  } finally {
    agent.stop();
  }
});

test("agent runs a tool loop and then returns the model summary", async () => {
  let modelCalls = 0;
  const executed = [];
  const agent = new Agent({
    ollama: {
      async chat({ messages }) {
        modelCalls += 1;
        if (modelCalls === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "call_1", name: "read_webpage", arguments: {}, parseError: null }
            ],
            doneReason: "tool_calls"
          };
        }

        // The tool result should be present in the conversation.
        const hasToolResult = messages.some(
          (message) => message.role === "tool" && message.tool_name === "read_webpage"
        );
        assert.equal(hasToolResult, true);

        return {
          content: "The page says Example Domain.",
          toolCalls: [],
          doneReason: "stop"
        };
      }
    },
    browser: fakeBrowser(),
    executor: fakeExecutor(executed)
  });

  try {
    const result = await agent.chat({ conversationId: "conv_loop_1", message: "Summarize it" });
    assert.equal(result.status, "ok");
    assert.equal(result.reply, "The page says Example Domain.");
    assert.equal(result.meta.toolExecutions, 1);
    assert.equal(result.meta.modelCalls, 2);
    assert.deepEqual(executed, [{ name: "read_webpage", args: {} }]);
    assert.equal(result.activities.length, 1);
    assert.equal(result.activities[0].tool, "read_webpage");
  } finally {
    agent.stop();
  }
});

test("agent records unknown tool calls as tool errors and continues", async () => {
  let modelCalls = 0;
  const agent = new Agent({
    ollama: {
      async chat({ messages }) {
        modelCalls += 1;
        if (modelCalls === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "call_bad", name: "delete_everything", arguments: {}, parseError: null }
            ],
            doneReason: "tool_calls"
          };
        }

        const toolMessage = messages.find((message) => message.role === "tool");
        assert.ok(toolMessage);
        const payload = JSON.parse(toolMessage.content);
        assert.equal(payload.success, false);
        assert.equal(payload.code, "unknown_tool");

        return { content: "I cannot do that.", toolCalls: [], doneReason: "stop" };
      }
    },
    browser: fakeBrowser(),
    executor: fakeExecutor()
  });

  try {
    const result = await agent.chat({ conversationId: "conv_unknown_1", message: "Do something weird" });
    assert.equal(result.status, "ok");
    assert.equal(result.reply, "I cannot do that.");
    assert.equal(result.activities[0].status, "error");
    assert.equal(result.meta.toolExecutions, 0);
  } finally {
    agent.stop();
  }
});

test("agent enforces the 5-execution limit", async () => {
  let modelCalls = 0;
  const executed = [];
  const agent = new Agent({
    ollama: {
      async chat() {
        modelCalls += 1;
        // Always ask for another safe tool; the agent should stop after 5 executions.
        return {
          content: "",
          toolCalls: [
            { id: `call_${modelCalls}`, name: "read_webpage", arguments: {}, parseError: null }
          ],
          doneReason: "tool_calls"
        };
      }
    },
    browser: fakeBrowser(),
    executor: fakeExecutor(executed),
    maxToolExecutions: 5,
    maxModelCalls: 20
  });

  try {
    const result = await agent.chat({ conversationId: "conv_limit_1", message: "Keep reading" });
    assert.equal(result.status, "ok");
    assert.equal(executed.length, 5);
    assert.equal(result.meta.toolExecutions, 5);
    assert.match(result.reply, /limit|stopped|browser actions/i);
    // It should have recorded limit-reached activity.
    assert.ok(result.activities.some((activity) => /limit/i.test(activity.label || activity.detail || "")));
  } finally {
    agent.stop();
  }
});

test("agent pauses for confirmation and resumes on approval", async () => {
  let modelCalls = 0;
  const executed = [];
  const agent = new Agent({
    ollama: {
      async chat() {
        modelCalls += 1;
        if (modelCalls === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_click_1",
                name: "click_element",
                arguments: { ref: "@e1", reason: "Open the first result" },
                parseError: null
              }
            ],
            doneReason: "tool_calls"
          };
        }
        return { content: "Clicked the element.", toolCalls: [], doneReason: "stop" };
      }
    },
    browser: fakeBrowser({ url: "https://example.com/", title: "Example Domain" }),
    executor: fakeExecutor(executed)
  });

  try {
    const first = await agent.chat({ conversationId: "conv_confirm_1", message: "Click it" });
    assert.equal(first.status, "confirmation_required");
    assert.equal(first.confirmation.tool, "click_element");
    assert.equal(first.confirmation.args.ref, "@e1");
    assert.equal(executed.length, 0);

    const resumed = await agent.confirm({
      confirmationId: first.confirmation.id,
      approved: true,
      conversationId: "conv_confirm_1"
    });

    assert.equal(resumed.status, "ok");
    assert.equal(resumed.reply, "Clicked the element.");
    assert.deepEqual(executed, [{ name: "click_element", args: { ref: "@e1", reason: "Open the first result" } }]);
  } finally {
    agent.stop();
  }
});

test("agent pauses for confirmation and handles denial", async () => {
  let modelCalls = 0;
  const executed = [];
  const agent = new Agent({
    ollama: {
      async chat({ messages }) {
        modelCalls += 1;
        if (modelCalls === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "call_click_2", name: "click_element", arguments: { ref: "e2" }, parseError: null }
            ],
            doneReason: "tool_calls"
          };
        }

        const toolMessage = messages.find((message) => message.role === "tool" && message.tool_name === "click_element");
        assert.ok(toolMessage);
        const payload = JSON.parse(toolMessage.content);
        assert.equal(payload.denied, true);
        assert.equal(payload.success, false);

        return { content: "Okay, I did not click it.", toolCalls: [], doneReason: "stop" };
      }
    },
    browser: fakeBrowser(),
    executor: fakeExecutor(executed)
  });

  try {
    const first = await agent.chat({ conversationId: "conv_confirm_2", message: "Click it" });
    assert.equal(first.status, "confirmation_required");

    const resumed = await agent.confirm({
      confirmationId: first.confirmation.id,
      approved: false,
      conversationId: "conv_confirm_2"
    });

    assert.equal(resumed.status, "ok");
    assert.equal(resumed.reply, "Okay, I did not click it.");
    assert.equal(executed.length, 0);
    assert.ok(resumed.activities.some((activity) => activity.status === "denied"));
  } finally {
    agent.stop();
  }
});

test("confirmation is rejected when the page changed", async () => {
  let pageInfoCalls = 0;
  const executed = [];
  const agent = new Agent({
    ollama: {
      async chat({ messages }) {
        // First call requests click; second call happens after confirmation denial due to page change.
        const sawTool = messages.some((message) => message.role === "tool");
        if (!sawTool) {
          return {
            content: "",
            toolCalls: [
              { id: "call_click_3", name: "click_element", arguments: { ref: "@e3" }, parseError: null }
            ],
            doneReason: "tool_calls"
          };
        }
        const toolMessage = messages.find((message) => message.role === "tool");
        const payload = JSON.parse(toolMessage.content);
        assert.equal(payload.success, false);
        assert.match(payload.error, /page changed/i);
        return { content: "The page changed, so I did not click.", toolCalls: [], doneReason: "stop" };
      }
    },
    browser: {
      async pageInfo() {
        pageInfoCalls += 1;
        // First call (when confirmation is created) returns original page.
        // Second call (when confirming) returns a different page.
        return pageInfoCalls === 1
          ? { url: "https://example.com/", title: "Example Domain" }
          : { url: "https://example.com/other", title: "Other page" };
      }
    },
    executor: fakeExecutor(executed)
  });

  try {
    const first = await agent.chat({ conversationId: "conv_confirm_3", message: "Click it" });
    assert.equal(first.status, "confirmation_required");
    const resumed = await agent.confirm({
      confirmationId: first.confirmation.id,
      approved: true,
      conversationId: "conv_confirm_3"
    });
    assert.equal(resumed.status, "ok");
    assert.equal(executed.length, 0);
    assert.match(resumed.reply, /page changed/i);
  } finally {
    agent.stop();
  }
});
