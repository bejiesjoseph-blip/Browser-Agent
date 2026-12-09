"use strict";

const STORAGE_KEY = "ai-browser-agent.conversations.v1";
const MAX_HISTORY_ENTRIES = 25;
const MAX_MESSAGES_PER_CHAT = 120;
const TYPING_LABELS = [
  "Thinking…",
  "Planning browser steps…",
  "Working with the page…",
  "Writing the answer…"
];

const dom = {
  sidebar: document.getElementById("sidebar"),
  sidebarScrim: document.getElementById("sidebarScrim"),
  menuBtn: document.getElementById("menuBtn"),
  newChatBtn: document.getElementById("newChatBtn"),
  historyList: document.getElementById("historyList"),
  closeBrowserBtn: document.getElementById("closeBrowserBtn"),
  statusCard: document.getElementById("statusCard"),
  browserDot: document.getElementById("browserDot"),
  browserStatusText: document.getElementById("browserStatusText"),
  browserStatusDetail: document.getElementById("browserStatusDetail"),
  engineNote: document.getElementById("engineNote"),
  chatTitle: document.getElementById("chatTitle"),
  modelBadge: document.getElementById("modelBadge"),
  browserPill: document.getElementById("browserPill"),
  browserPillText: document.getElementById("browserPillText"),
  clearBtn: document.getElementById("clearBtn"),
  chatScroll: document.getElementById("chatScroll"),
  messages: document.getElementById("messages"),
  welcome: document.getElementById("welcome"),
  suggestionGrid: document.getElementById("suggestionGrid"),
  composer: document.getElementById("composer"),
  messageInput: document.getElementById("messageInput"),
  sendBtn: document.getElementById("sendBtn"),
  stopBtn: document.getElementById("stopBtn"),
  toast: document.getElementById("toast")
};

const state = {
  conversationId: makeId(),
  messages: [],
  history: loadHistory(),
  busy: false,
  abortController: null,
  typingEl: null,
  typingTimer: null,
  statusInFlight: false,
  toastTimer: null
};

/* ------------------------------------------------------------------ */
/* Utilities                                                          */
/* ------------------------------------------------------------------ */

function makeId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function formatWhen(timestamp) {
  const date = new Date(Number(timestamp) || Date.now());
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();

  if (isYesterday) return "Yesterday";
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString([], { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
}

function showToast(message, isError = false) {
  dom.toast.textContent = message;
  dom.toast.classList.toggle("error", Boolean(isError));
  dom.toast.classList.add("show");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => dom.toast.classList.remove("show"), 4200);
}

function formatError(error) {
  if (error?.name === "TypeError") {
    return "Could not reach the local server. Check that the Node.js server is still running.";
  }
  return error?.message || "Something went wrong.";
}

async function api(path, { method = "GET", body, signal } = {}) {
  const response = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const error = new Error(data?.error || `Request failed (HTTP ${response.status}).`);
    error.code = data?.code || "request_failed";
    error.status = response.status;
    throw error;
  }

  return data;
}

/* ------------------------------------------------------------------ */
/* Local history                                                      */
/* ------------------------------------------------------------------ */

function loadHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter((entry) => entry && typeof entry.id === "string")
      .slice(0, MAX_HISTORY_ENTRIES)
      .map((entry) => ({
        id: entry.id,
        title: typeof entry.title === "string" ? entry.title.slice(0, 90) : "Conversation",
        updatedAt: Number(entry.updatedAt) || Date.now(),
        messages: Array.isArray(entry.messages)
          ? entry.messages.map(sanitizeMessage).filter(Boolean)
          : []
      }));
  } catch {
    return [];
  }
}

function sanitizeMessage(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!["user", "assistant", "error", "system"].includes(raw.role)) return null;

  const text = typeof raw.text === "string" ? raw.text.slice(0, 40_000) : "";
  const activities = Array.isArray(raw.activities)
    ? raw.activities
        .filter((item) => item && typeof item === "object")
        .map((item) => ({
          id: typeof item.id === "string" ? item.id : "",
          tool: typeof item.tool === "string" ? item.tool : "",
          status: ["done", "error", "denied", "running"].includes(item.status)
            ? item.status
            : "done",
          label: typeof item.label === "string" ? item.label.slice(0, 200) : "",
          detail: typeof item.detail === "string" ? item.detail.slice(0, 500) : "",
          screenshotUrl:
            typeof item.screenshotUrl === "string" ? item.screenshotUrl.slice(0, 300) : null
        }))
    : [];

  let confirmation = null;
  if (raw.confirmation && typeof raw.confirmation === "object") {
    const source = raw.confirmation;
    confirmation = {
      id: typeof source.id === "string" ? source.id : "",
      tool: typeof source.tool === "string" ? source.tool : "",
      args:
        source.args && typeof source.args === "object" && !Array.isArray(source.args)
          ? source.args
          : {},
      reason: typeof source.reason === "string" ? source.reason.slice(0, 500) : "",
      risk: typeof source.risk === "string" ? source.risk.slice(0, 500) : "",
      summary: typeof source.summary === "string" ? source.summary.slice(0, 300) : "",
      page:
        source.page && typeof source.page === "object"
          ? {
              url: typeof source.page.url === "string" ? source.page.url : null,
              title: typeof source.page.title === "string" ? source.page.title : null
            }
          : { url: null, title: null }
    };
  }

  const resolved = ["approved", "denied", "failed"].includes(raw.confirmationResolved)
    ? raw.confirmationResolved
    : null;

  return {
    role: raw.role,
    text,
    activities,
    confirmation,
    confirmationResolved: resolved,
    ts: Number(raw.ts) || Date.now()
  };
}

function saveHistory() {
  let list = state.history.slice(0, MAX_HISTORY_ENTRIES);

  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
      state.history = list;
      return;
    } catch {
      if (list.length <= 1) break;
      list = list.slice(0, -1);
    }
  }

  showToast("Could not save conversation history. Browser storage may be full.", true);
}

function deriveTitle() {
  const firstUser = state.messages.find((message) => message.role === "user");
  if (!firstUser) return "New conversation";
  const singleLine = firstUser.text.replace(/\s+/g, " ").trim();
  if (!singleLine) return "New conversation";
  return singleLine.length > 58 ? `${singleLine.slice(0, 58)}…` : singleLine;
}

function persistCurrentConversation() {
  if (state.messages.length === 0) {
    renderHistory();
    return;
  }

  const title = deriveTitle();
  const messages =
    state.messages.length > MAX_MESSAGES_PER_CHAT
      ? state.messages.slice(-MAX_MESSAGES_PER_CHAT)
      : state.messages;

  const entry = {
    id: state.conversationId,
    title,
    updatedAt: Date.now(),
    messages
  };

  state.history = [entry, ...state.history.filter((item) => item.id !== entry.id)].slice(
    0,
    MAX_HISTORY_ENTRIES
  );

  saveHistory();
  dom.chatTitle.textContent = title;
  renderHistory();
}

function renderHistory() {
  dom.historyList.textContent = "";

  if (state.history.length === 0) {
    const empty = el(
      "div",
      "history-empty",
      "Your conversations will appear here. Start with a question or a website."
    );
    dom.historyList.appendChild(empty);
    return;
  }

  const sorted = [...state.history].sort((left, right) => right.updatedAt - left.updatedAt);

  for (const entry of sorted) {
    const item = el("div", "history-item");
    if (entry.id === state.conversationId) item.classList.add("active");

    const main = el("button", "history-item-main");
    main.type = "button";
    main.title = entry.title;
    main.appendChild(el("span", "history-item-title", entry.title));
    main.appendChild(el("span", "history-item-time", formatWhen(entry.updatedAt)));
    main.addEventListener("click", () => {
      if (state.busy || state.conversationId === entry.id) {
        closeSidebar();
        return;
      }
      loadConversation(entry.id);
      closeSidebar();
    });

    const remove = el("button", "history-delete");
    remove.type = "button";
    remove.setAttribute("aria-label", `Delete ${entry.title}`);
    remove.title = "Delete conversation";
    remove.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 7h16M9 7V4.8h6V7M6.5 7l.8 12.2h9.4L17.5 7"></path></svg>';
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      deleteConversation(entry.id);
    });

    item.append(main, remove);
    dom.historyList.appendChild(item);
  }
}

function loadConversation(id) {
  const entry = state.history.find((item) => item.id === id);
  if (!entry) return;

  state.conversationId = entry.id;
  state.messages = entry.messages;
  dom.chatTitle.textContent = entry.title;
  dom.messageInput.value = "";
  autoGrowInput();
  renderAllMessages();
  renderHistory();
  scrollToBottom(false);
}

async function deleteConversation(id) {
  if (state.busy) {
    showToast("Wait for the current request to finish first.", true);
    return;
  }

  const deletingCurrent = id === state.conversationId;

  try {
    await api(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    // The conversation may only exist in the browser after a server restart.
  }

  state.history = state.history.filter((item) => item.id !== id);
  saveHistory();

  if (deletingCurrent) {
    newChat(false);
  } else {
    renderHistory();
  }

  showToast("Conversation deleted.");
}

/* ------------------------------------------------------------------ */
/* Markdown-like safe rendering                                       */
/* ------------------------------------------------------------------ */

function appendInline(parent, text) {
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/g;
  let lastIndex = 0;
  let match;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }

    const token = match[0];

    if (token.startsWith("**") && token.endsWith("**")) {
      parent.appendChild(el("strong", null, token.slice(2, -2)));
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parent.appendChild(el("code", null, token.slice(1, -1)));
    } else {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(token);
      if (linkMatch) {
        try {
          const url = new URL(linkMatch[2]);
          if (url.protocol === "http:" || url.protocol === "https:") {
            const link = document.createElement("a");
            link.textContent = linkMatch[1];
            link.href = url.href;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            parent.appendChild(link);
          } else {
            parent.appendChild(document.createTextNode(linkMatch[1]));
          }
        } catch {
          parent.appendChild(document.createTextNode(linkMatch[1]));
        }
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function renderRichText(container, text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  let index = 0;

  const isSpecial = (line) =>
    /^\s*```/.test(line) ||
    /^\s*#{1,6}\s+/.test(line) ||
    /^\s*[-*]\s+/.test(line) ||
    /^\s*\d+[.)]\s+/.test(line);

  while (index < lines.length) {
    const line = lines[index];

    if (!line.trim()) {
      index += 1;
      continue;
    }

    if (/^\s*```/.test(line)) {
      const codeLines = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index])) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      const pre = el("pre");
      pre.appendChild(el("code", null, codeLines.join("\n")));
      container.appendChild(pre);
      continue;
    }

    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      const h = el("h4");
      appendInline(h, heading[1]);
      container.appendChild(h);
      index += 1;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const list = el("ul");
      while (index < lines.length && /^\s*[-*]\s+/.test(lines[index])) {
        const content = lines[index].replace(/^\s*[-*]\s+/, "");
        const item = el("li");
        appendInline(item, content);
        list.appendChild(item);
        index += 1;
      }
      container.appendChild(list);
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const list = el("ol");
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) {
        const content = lines[index].replace(/^\s*\d+[.)]\s+/, "");
        const item = el("li");
        appendInline(item, content);
        list.appendChild(item);
        index += 1;
      }
      container.appendChild(list);
      continue;
    }

    const paragraphLines = [];
    while (
      index < lines.length &&
      lines[index].trim() &&
      !isSpecial(lines[index])
    ) {
      paragraphLines.push(lines[index]);
      index += 1;
    }

    const paragraph = el("p");
    paragraphLines.forEach((paragraphLine, lineIndex) => {
      if (lineIndex > 0) paragraph.appendChild(document.createElement("br"));
      appendInline(paragraph, paragraphLine);
    });
    container.appendChild(paragraph);
  }
}

/* ------------------------------------------------------------------ */
/* Message rendering                                                  */
/* ------------------------------------------------------------------ */

function safeScreenshotUrl(value) {
  if (typeof value !== "string") return null;
  return /^\/screenshots\/[A-Za-z0-9._-]+\.png$/.test(value) ? value : null;
}

function browserIconSvg() {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"></rect><path d="M3.5 9h17M7 6.8h.01M9.5 6.8h.01"></path></svg>';
}

function renderActivities(activities) {
  const card = el("div", "activity-card");
  const head = el("div", "activity-head");
  const icon = el("span");
  icon.innerHTML = browserIconSvg();
  head.appendChild(icon);
  head.appendChild(el("span", "activity-title", "Browser activity"));
  head.appendChild(el("span", "activity-count", String(activities.length).padStart(2, "0")));
  card.appendChild(head);

  const list = el("div", "activity-list");

  for (const activity of activities) {
    const status = ["done", "error", "denied", "running"].includes(activity.status)
      ? activity.status
      : "done";

    const item = el("div", `activity-item ${status}`);
    const statusIcon = el("span", "activity-icon");
    statusIcon.textContent =
      status === "error" ? "!" : status === "denied" ? "×" : status === "running" ? "…" : "✓";
    statusIcon.setAttribute("aria-hidden", "true");

    const main = el("div", "activity-main");
    main.appendChild(el("div", "activity-label", activity.label || activity.tool || "Browser action"));
    if (activity.detail) main.appendChild(el("div", "activity-detail", activity.detail));

    item.append(statusIcon, main);
    list.appendChild(item);

    const screenshotUrl = safeScreenshotUrl(activity.screenshotUrl);
    if (screenshotUrl) {
      const wrap = el("div", "activity-shot-wrap");
      const link = document.createElement("a");
      link.href = screenshotUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      const image = document.createElement("img");
      image.className = "activity-shot";
      image.src = screenshotUrl;
      image.alt = "Screenshot of the current browser page";
      image.loading = "lazy";
      link.appendChild(image);
      wrap.appendChild(link);
      list.appendChild(wrap);
    }
  }

  card.appendChild(list);
  return card;
}

function resolveConfirmationCard(card, status, text) {
  card.classList.add("resolved");
  if (status === "approved" || status === "denied") card.classList.add(status);

  const actions = card.querySelector(".confirm-actions");
  if (actions) actions.remove();

  const statusEl = el("div", "confirm-status", text);
  statusEl.dataset.role = "confirmation-status";
  card.appendChild(statusEl);
}

function renderConfirmation(confirmation, message) {
  const card = el("div", "confirm-card");

  const head = el("div", "confirm-head");
  const icon = el("span", "confirm-icon");
  icon.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M12 3.2 5.5 5.7v5.5c0 4.2 2.8 7.6 6.5 9.6 3.7-2 6.5-5.4 6.5-9.6V5.7L12 3.2Z"></path><path d="M12 8v4.2M12 15.6h.01"></path></svg>';
  const headText = el("div");
  headText.appendChild(el("div", "confirm-title", confirmation.summary || "Approval needed"));
  headText.appendChild(
    el(
      "div",
      "confirm-sub",
      confirmation.reason ? "The assistant gave a reason below." : "This action can have consequences."
    )
  );
  head.append(icon, headText);
  card.appendChild(head);

  if (confirmation.risk) {
    card.appendChild(el("p", "confirm-risk", confirmation.risk));
  }

  if (confirmation.reason) {
    card.appendChild(el("p", "confirm-reason", `“${confirmation.reason}”`));
  }

  const meta = el("div", "confirm-meta");
  meta.appendChild(el("span", "meta-chip", confirmation.tool || "browser action"));
  if (confirmation.args?.ref) meta.appendChild(el("span", "meta-chip", confirmation.args.ref));
  if (confirmation.args?.key) meta.appendChild(el("span", "meta-chip", confirmation.args.key));
  if (confirmation.page?.url) {
    meta.appendChild(el("span", "meta-chip", hostOf(confirmation.page.url) || "current page"));
  }
  card.appendChild(meta);

  try {
    card.appendChild(el("pre", "confirm-args", JSON.stringify(confirmation.args || {}, null, 2)));
  } catch {
    card.appendChild(el("pre", "confirm-args", "{ }"));
  }

  const actions = el("div", "confirm-actions");
  const approve = el("button", "btn btn-approve", "Approve");
  approve.type = "button";
  const deny = el("button", "btn btn-deny", "Deny");
  deny.type = "button";
  actions.append(approve, deny);

  const status = el("div", "confirm-status");
  status.hidden = true;
  status.dataset.role = "confirmation-status";
  card.append(actions, status);

  if (message.confirmationResolved) {
    const text =
      message.confirmationResolved === "approved"
        ? "Approved by you."
        : message.confirmationResolved === "denied"
          ? "Denied by you."
          : "This approval could not be completed.";
    resolveConfirmationCard(card, message.confirmationResolved, text);
    return card;
  }

  const decide = async (approved) => {
    if (state.busy) return;

    approve.disabled = true;
    deny.disabled = true;
    status.hidden = false;
    status.textContent = approved ? "Approving…" : "Denying…";

    state.abortController = new AbortController();
    setBusy(true);

    try {
      const data = await api("/api/browser/confirm", {
        method: "POST",
        signal: state.abortController.signal,
        body: {
          confirmationId: confirmation.id,
          approved,
          conversationId: state.conversationId
        }
      });

      message.confirmationResolved = approved ? "approved" : "denied";
      resolveConfirmationCard(
        card,
        message.confirmationResolved,
        approved ? "Approved by you." : "Denied by you."
      );
      persistCurrentConversation();
      await handleAgentResponse(data);
    } catch (error) {
      message.confirmationResolved = "failed";
      resolveConfirmationCard(card, "failed", "This approval could not be completed.");
      persistCurrentConversation();

      if (error?.name === "AbortError") {
        addSystemNote("Stopped waiting for the approval.");
      } else {
        addError(formatError(error));
      }
    } finally {
      state.abortController = null;
      setBusy(false);
      refreshBrowserStatus();
    }
  };

  approve.addEventListener("click", () => decide(true));
  deny.addEventListener("click", () => decide(false));

  return card;
}

function renderAssistantMessage(message) {
  const wrapper = el("div", "msg assistant");
  const avatar = el("div", "msg-avatar", "AI");
  avatar.setAttribute("aria-hidden", "true");

  const body = el("div", "msg-body");

  if (message.activities?.length) {
    body.appendChild(renderActivities(message.activities));
  }

  if (message.text) {
    const text = el("div", "assistant-text");
    renderRichText(text, message.text);
    body.appendChild(text);
  }

  if (message.confirmation) {
    body.appendChild(renderConfirmation(message.confirmation, message));
  }

  const actions = el("div", "msg-actions");
  const copy = el("button", "copy-btn");
  copy.type = "button";
  copy.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="8.5" y="8.5" width="10" height="10" rx="2"></rect><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"></path></svg>';
  copy.appendChild(document.createTextNode("Copy"));
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(message.text || "");
      showToast("Copied to clipboard.");
    } catch {
      showToast("Could not copy. Select the text manually.", true);
    }
  });
  actions.append(copy);

  if (message.ts) {
    actions.appendChild(el("span", null, formatWhen(message.ts)));
  }

  body.appendChild(actions);
  wrapper.append(avatar, body);
  return wrapper;
}

function renderMessage(message) {
  if (message.role === "user") {
    const wrapper = el("div", "msg user");
    const body = el("div", "msg-body");
    body.appendChild(el("div", "user-bubble", message.text));
    wrapper.appendChild(body);
    return wrapper;
  }

  if (message.role === "assistant") {
    return renderAssistantMessage(message);
  }

  if (message.role === "error") {
    const wrapper = el("div", "msg");
    const body = el("div", "msg-body");
    body.appendChild(el("div", "error-card", message.text));
    wrapper.appendChild(body);
    return wrapper;
  }

  const note = el("div", "system-note", message.text);
  return note;
}

function renderAllMessages() {
  dom.messages.textContent = "";
  dom.welcome.hidden = state.messages.length > 0;

  for (const message of state.messages) {
    dom.messages.appendChild(renderMessage(message));
  }

  scrollToBottom(false);
}

function appendMessage(message) {
  state.messages.push(message);
  dom.welcome.hidden = true;
  dom.messages.appendChild(renderMessage(message));
  persistCurrentConversation();
  scrollToBottom(true);
}

function addError(text) {
  appendMessage({ role: "error", text, ts: Date.now() });
}

function addSystemNote(text) {
  appendMessage({ role: "system", text, ts: Date.now() });
}

function scrollToBottom(smooth = true) {
  requestAnimationFrame(() => {
    dom.chatScroll.scrollTo({
      top: dom.chatScroll.scrollHeight,
      behavior: smooth ? "smooth" : "auto"
    });
  });
}

/* ------------------------------------------------------------------ */
/* Agent requests                                                     */
/* ------------------------------------------------------------------ */

async function handleAgentResponse(data) {
  const reply = typeof data?.reply === "string" ? data.reply : "";
  const activities = Array.isArray(data?.activities) ? data.activities : [];
  const confirmation =
    data?.confirmation && typeof data.confirmation === "object" ? data.confirmation : null;

  let text = reply;
  if (!text && !activities.length && !confirmation) {
    text = "The assistant returned an empty response. Please try again.";
  } else if (!text && confirmation) {
    text = "I need your approval before I continue.";
  }

  appendMessage({
    role: "assistant",
    text,
    activities,
    confirmation,
    confirmationResolved: null,
    ts: Date.now()
  });
}

async function sendMessage(rawText) {
  const text = String(rawText || "").trim();
  if (!text || state.busy) return;

  dom.messageInput.value = "";
  autoGrowInput();

  appendMessage({ role: "user", text, ts: Date.now() });

  state.abortController = new AbortController();
  setBusy(true);

  try {
    const data = await api("/api/chat", {
      method: "POST",
      signal: state.abortController.signal,
      body: {
        message: text,
        conversationId: state.conversationId
      }
    });

    await handleAgentResponse(data);
  } catch (error) {
    if (error?.name === "AbortError") {
      addSystemNote("Generation stopped. A browser action may still finish in the background.");
    } else {
      addError(formatError(error));
    }
  } finally {
    state.abortController = null;
    setBusy(false);
    refreshBrowserStatus();
    dom.messageInput.focus();
  }
}

function beginTyping() {
  const wrapper = el("div", "msg assistant");
  const avatar = el("div", "msg-avatar", "AI");
  avatar.setAttribute("aria-hidden", "true");
  const body = el("div", "msg-body");
  const typing = el("div", "typing");
  const dots = el("span", "typing-dots");
  dots.append(el("span"), el("span"), el("span"));
  const label = el("span", "typing-text", TYPING_LABELS[0]);
  typing.append(dots, label);
  body.appendChild(typing);
  wrapper.append(avatar, body);
  dom.messages.appendChild(wrapper);
  dom.welcome.hidden = true;

  let index = 0;
  state.typingTimer = setInterval(() => {
    index = (index + 1) % TYPING_LABELS.length;
    label.textContent = TYPING_LABELS[index];
  }, 2600);

  state.typingEl = wrapper;
  scrollToBottom(true);
}

function endTyping() {
  if (state.typingTimer) clearInterval(state.typingTimer);
  state.typingTimer = null;
  if (state.typingEl) state.typingEl.remove();
  state.typingEl = null;
}

function setBusy(isBusy) {
  state.busy = isBusy;
  dom.sendBtn.disabled = isBusy;
  dom.sendBtn.hidden = isBusy;
  dom.stopBtn.hidden = !isBusy;
  dom.stopBtn.disabled = false;

  if (isBusy) {
    beginTyping();
  } else {
    endTyping();
  }
}

/* ------------------------------------------------------------------ */
/* Browser status and health                                          */
/* ------------------------------------------------------------------ */

function updateBrowserUi(browser) {
  const connected = Boolean(browser?.connected);
  const executableFound = browser?.executableFound !== false;
  const pages = Number(browser?.pages) || 0;
  const host = browser?.url ? hostOf(browser.url) : "";

  dom.statusCard.classList.toggle("connected", connected);
  dom.statusCard.classList.toggle("error", !executableFound);
  dom.browserPill.classList.toggle("connected", connected);
  dom.browserPill.classList.toggle("error", !executableFound);

  if (connected) {
    dom.browserStatusText.textContent = "Browser connected";
    dom.browserStatusDetail.textContent = pages
      ? `${pages} page${pages === 1 ? "" : "s"}${host ? ` · ${host}` : ""}`
      : "Session active";
    dom.browserPillText.textContent = "Browser connected";
  } else if (!executableFound) {
    dom.browserStatusText.textContent = "Browser CLI missing";
    dom.browserStatusDetail.textContent = "Agent Browser was not found";
    dom.browserPillText.textContent = "Browser missing";
  } else {
    dom.browserStatusText.textContent = "Browser offline";
    dom.browserStatusDetail.textContent = "No active session";
    dom.browserPillText.textContent = "Browser offline";
  }

  dom.statusCard.title = browser?.error || (host ? browser.url : "Browser status");
}

async function refreshBrowserStatus() {
  if (state.statusInFlight) return;
  state.statusInFlight = true;

  try {
    const data = await api("/api/browser/status");
    updateBrowserUi(data);
  } catch {
    updateBrowserUi({ connected: false, executableFound: true });
  } finally {
    state.statusInFlight = false;
  }
}

async function loadHealth() {
  try {
    const health = await api("/api/health");
    updateBrowserUi(health.browser);

    const llm = health.llm || health.ollama || {};
    const model = llm.model || "model";
    const provider = llm.provider || "ollama";
    const providerLabel = provider === "openrouter" ? "OpenRouter" : "Ollama";

    dom.modelBadge.textContent = model;
    const aiReady = Boolean(llm.connected && llm.modelAvailable);
    dom.modelBadge.classList.toggle("offline", !aiReady);

    if (llm.connected && llm.modelAvailable) {
      dom.engineNote.textContent = `${providerLabel} ready · ${model}`;
    } else if (llm.connected) {
      dom.engineNote.textContent = `${providerLabel} connected · model unavailable`;
      showToast(`Model unavailable: ${model}`, true);
    } else {
      dom.engineNote.textContent = `${providerLabel} offline`;
      const hint = provider === "openrouter"
        ? "Check OPENROUTER_API_KEY and internet connection."
        : "Ollama is not running. Start it with: ollama serve";
      showToast(llm.error || hint, true);
    }
  } catch {
    dom.modelBadge.classList.add("offline");
    showToast("Could not load local AI status. Is the server running?", true);
  }
}

/* ------------------------------------------------------------------ */
/* Conversation controls                                              */
/* ------------------------------------------------------------------ */

function newChat(announce = true) {
  if (state.busy) {
    showToast("Wait for the current request to finish first.", true);
    return;
  }

  endTyping();
  state.conversationId = makeId();
  state.messages = [];
  dom.messages.textContent = "";
  dom.welcome.hidden = false;
  dom.chatTitle.textContent = "New conversation";
  dom.messageInput.value = "";
  autoGrowInput();
  renderHistory();
  closeSidebar();
  scrollToBottom(false);

  if (announce) dom.messageInput.focus();
}

async function clearCurrentConversation() {
  if (state.busy) {
    showToast("Wait for the current request to finish first.", true);
    return;
  }

  const id = state.conversationId;

  try {
    await api(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    // The conversation may not exist on the server yet.
  }

  state.history = state.history.filter((item) => item.id !== id);
  saveHistory();
  newChat(false);
  showToast("Conversation cleared.");
}

async function closeBrowser() {
  if (state.busy) {
    showToast("Wait for the current browser action to finish first.", true);
    return;
  }

  dom.closeBrowserBtn.disabled = true;
  try {
    const result = await api("/api/browser/close", { method: "POST" });
    showToast(result.message || "Browser closed.");
  } catch (error) {
    showToast(formatError(error), true);
  } finally {
    dom.closeBrowserBtn.disabled = false;
    refreshBrowserStatus();
  }
}

/* ------------------------------------------------------------------ */
/* Layout helpers                                                     */
/* ------------------------------------------------------------------ */

function openSidebar() {
  dom.sidebar.classList.add("open");
  dom.sidebarScrim.hidden = false;
}

function closeSidebar() {
  dom.sidebar.classList.remove("open");
  dom.sidebarScrim.hidden = true;
}

function autoGrowInput() {
  const input = dom.messageInput;
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 190)}px`;
}

/* ------------------------------------------------------------------ */
/* Event wiring                                                       */
/* ------------------------------------------------------------------ */

dom.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  if (state.busy) return;
  const text = dom.messageInput.value;
  if (!text.trim()) return;
  sendMessage(text);
});

dom.messageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    dom.composer.requestSubmit();
  }
});

dom.messageInput.addEventListener("input", autoGrowInput);

dom.stopBtn.addEventListener("click", () => {
  if (!state.busy || !state.abortController) return;
  dom.stopBtn.disabled = true;
  state.abortController.abort();
});

dom.suggestionGrid.addEventListener("click", (event) => {
  const button = event.target.closest(".suggestion");
  if (!button || state.busy) return;
  sendMessage(button.dataset.prompt || button.textContent);
});

dom.newChatBtn.addEventListener("click", () => newChat(true));
dom.clearBtn.addEventListener("click", clearCurrentConversation);
dom.closeBrowserBtn.addEventListener("click", closeBrowser);
dom.menuBtn.addEventListener("click", openSidebar);
dom.sidebarScrim.addEventListener("click", closeSidebar);
dom.browserPill.addEventListener("click", refreshBrowserStatus);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeSidebar();
    if (state.busy && state.abortController) {
      state.abortController.abort();
    }
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshBrowserStatus();
});

window.addEventListener("focus", refreshBrowserStatus);

/* ------------------------------------------------------------------ */
/* Start                                                              */
/* ------------------------------------------------------------------ */

function init() {
  renderHistory();
  renderAllMessages();
  autoGrowInput();
  dom.messageInput.focus();

  refreshBrowserStatus();
  loadHealth();

  setInterval(() => {
    if (!document.hidden) refreshBrowserStatus();
  }, 8_000);
}

init();
