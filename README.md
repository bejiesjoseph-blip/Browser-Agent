# AI Browser Agent

A local-first AI browser automation agent with a dark chat UI. It can use a local Ollama model or an OpenRouter-hosted model (OpenAI-compatible API), control a real browser through Agent Browser, and show actions/results in chat.

- **Frontend:** HTML, CSS, vanilla JavaScript (`public/`)
- **Backend:** Node.js + Express (`server.js`)
- **AI providers:** Ollama (local) or OpenRouter (cloud, API key)
- **Browser automation:** Agent Browser CLI (local, launched with `child_process.execFile`)
- **Default mode:** local-first (no cloud required when using Ollama)

## Features

- Chat UI with activity timeline, screenshots, and approval prompts
- Tool-calling agent loop (open/read/click/fill/press/scroll/select/tabs/back/forward/screenshot/close)
- Public-URL safety checks (blocks localhost/private/internal targets)
- Approval gate for risky actions (clicks and `Enter`)
- OpenRouter support with retries + optional fallback model for rate limits/upstream errors

## Architecture

```text
Browser UI (public/)
   -> POST /api/chat
Express server (server.js)
   -> services/agent.js          (tool loop, confirmations, history)
      -> services/llm.js         (LLM provider adapter: Ollama or OpenRouter)
      -> tools/toolExecutor.js   (validated tool execution)
         -> services/browser.js  (Agent Browser CLI, execFile only)
```

Safety boundaries:
- The model can only use declared tools with validated arguments.
- URL validation allows only public `http/https` URLs (ports 80/443), blocks localhost/private/internal/link-local targets, resolves DNS, and re-checks the final navigation URL.
- Page content is treated as untrusted data, not instructions.
- Risky actions require confirmation in the UI (clicks and `Enter` key presses).
- The agent is limited by configurable execution/model-call limits.

## Prerequisites

- Windows with PowerShell (tested)
- Node.js 20+ (tested with Node v25)
- One LLM provider:
  - **Ollama** (local) OR
  - **OpenRouter API key** (cloud)
- Agent Browser installed

## Setup

```powershell
cd C:\Users\Bejies\Desktop\Agent

# Install Node dependencies
npm install

# Create local env file
Copy-Item .env.example .env
```

### Option A: Ollama (local)

```powershell
ollama pull qwen2.5:3b
ollama serve
```

`.env` (default):

```env
LLM_PROVIDER=ollama
OLLAMA_MODEL=qwen2.5:3b
```

### Option B: OpenRouter (cloud)

Set these in `.env`:

```env
LLM_PROVIDER=openrouter
OPENROUTER_API_KEY=your_key_here
OPENROUTER_MODEL=google/gemma-4-31b-it:free
OPENROUTER_FALLBACK_MODEL=openrouter/free
```

Notes:
- Free OpenRouter models are rate-limited (commonly 20/min and 50/day on free accounts).
- Using OpenRouter sends prompts/page content to OpenRouter/model providers (not fully local).

### Agent Browser install (if needed)

```powershell
npm install -g agent-browser
agent-browser install
```

If Agent Browser is installed in a non-default location, set:

```powershell
$env:AGENT_BROWSER_PATH = "C:\path\to\agent-browser-win32-x64.exe"
```

## Run

```powershell
cd C:\Users\Bejies\Desktop\Agent
npm start
```

Open:

```text
http://localhost:3000
```

The server binds to `127.0.0.1` only.

## Available browser tools

| Tool | What it does | Confirmation |
|---|---|---|
| `open_website` | Opens a public URL in the browser session | No |
| `read_webpage` | Reads the current page as an accessibility snapshot with `@eN` refs | No |
| `click_element` | Clicks an element ref from the latest snapshot | **Yes** |
| `fill_field` | Fills a text field (never submits, blocks password/sensitive fields) | No |
| `press_key` | Presses a safe key (`Enter`, `Tab`, `Escape`, arrows, `PageUp/Down`, `Home`, `End`) | **`Enter` only** |
| `scroll_page` | Scrolls up/down/left/right by pixels | No |
| `go_back` | Goes back in browser history | No |
| `go_forward` | Goes forward in browser history | No |
| `select_option` | Selects a dropdown option by value/label | No |
| `manage_tabs` | Lists/opens/switches/closes browser tabs | No |
| `take_screenshot` | Captures the current page screenshot | No |
| `close_browser` | Closes the browser session | No |

## Safety limits

- Max **25 browser tool executions per request** by default (`MAX_TOOL_EXECUTIONS`, up to 50).
- Max **30 model calls per request** by default (`MAX_MODEL_CALLS`, up to 60).
- Clicks and `Enter` key presses require explicit approval in the chat UI (this includes form submissions triggered by click/Enter).
- Approval is tied to the page URL; if the page changes before approval, the action is blocked.
- `fill_field` refuses password/secret/payment-like fields and does not submit forms by itself.
- Only public `http/https` URLs are allowed. Localhost/private/internal hosts and non-standard ports are blocked.
- Page snapshot content is wrapped as untrusted data for the model.
- Request body size is limited (`64kb`).

## Environment variables

See `.env.example` for the full list. Common ones:

- `LLM_PROVIDER` (`ollama` or `openrouter`)
- `OLLAMA_BASE_URL`, `OLLAMA_MODEL`
- `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `OPENROUTER_FALLBACK_MODEL`
- `MAX_TOOL_EXECUTIONS`, `MAX_MODEL_CALLS`
- `PORT`, `AGENT_BROWSER_PATH`

## Tests

Run the automated tests:

```powershell
cd C:\Users\Bejies\Desktop\Agent
npm test
```

The suite includes:
- `tests/unit.test.js` — URL/ref/key/request/tool validation
- `tests/agent.test.js` — agent tool loop, limit, confirmation approve/deny
- `tests/api.test.js` — API smoke checks and security headers
- `tests/browser.integration.test.js` — real Agent Browser open/read/close against `example.com`

## Troubleshooting

- **OpenRouter rate limited (429):** wait and retry, or switch `OPENROUTER_MODEL` / set `OPENROUTER_FALLBACK_MODEL`.
- **OpenRouter auth error:** check `OPENROUTER_API_KEY` in `.env`.
- **Ollama not reachable**: start it with `ollama serve`, then confirm `http://127.0.0.1:11434/api/tags` responds.
- **Model missing (Ollama)**: run `ollama pull qwen2.5:3b`.
- **Agent Browser missing**: run `npm install -g agent-browser` and `agent-browser install`, or set `AGENT_BROWSER_PATH`.
- **Port 3000 in use**: stop the other process or run with `$env:PORT=3001; npm start`.
- **Element ref fails/stale**: ask the agent to read the page again; refs come from the latest snapshot.
- **PowerShell mangles `@e1`**: quote refs when testing manually, e.g. `'@e1'`.

## GitHub push checklist

- `.env` is ignored by git (do **not** commit API keys)
- Commit `.env.example` (safe template)
- Rotate any API key that was shared in chat/logs before pushing
- Run `npm test` before pushing

## Project files

- `server.js` — Express API and static hosting
- `services/agent.js` — chat + tool-calling loop
- `services/browser.js` — Agent Browser CLI wrapper
- `services/llm.js` — LLM provider adapter (Ollama/OpenRouter)
- `middleware/validation.js` — URL/SSRF/argument validation
- `tools/browserTools.js` — tool schemas and policies
- `tools/toolExecutor.js` — tool execution
- `public/` — chat UI
- `tests/` — automated tests

## License

MIT (see `LICENSE`).
