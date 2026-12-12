# gemini-web-mcp

MCP (Model Context Protocol) server that lets AI coding agents (T3 Code, Claude Code, Claude Desktop, Cursor, OpenCode, etc.) control **Gemini Web (`gemini.google.com`)** directly — including selecting models such as **Neon / Carbon** and invoking custom Gemini apps like **`@Desktop Commander`**.

## Why Browser Automation (Playwright / CDP)?

Reverse-engineered HTTP cookie clients cannot reliably trigger Gemini Web's Custom MCP Apps (`@Desktop Commander`) or rapidly changing preview models (`Neon`, `Carbon`). Driving the real Gemini Web UI via Playwright or Chrome DevTools Protocol (CDP) gives you:

- **Native `@Desktop Commander` (and any `@App`) support**: triggers Gemini Web's official extension autocomplete and waits through multi-step tool-execution loops until the final response stabilizes.
- **Dynamic Model Switching**: detects and selects any model shown in Gemini Web's model picker (`Neon`, `Carbon`, `Pro`, `Flash`, `Thinking`, Japanese & English UI).
- **Dual Browser Modes (Cross-Platform: Linux / macOS / Windows)**:
  1. **Persistent Playwright Profile (Default)** — runs headless (or headed) locally, with built-in cookie/session import (`gemini_import_cookies`) and interactive login (`node dist/index.js login`).
  2. **Chrome CDP Connection (`GEMINI_CDP_URL`)** — attaches to your already-logged-in Chrome / Edge / Brave locally or over Tailscale (`--remote-debugging-port=9222`) without ever closing your browser.

---

## Architecture

```mermaid
flowchart LR
    A["AI Agent (T3 Code / Claude / Cursor / OpenCode)"] -->|MCP stdio| M["gemini-web-mcp"]
    M -->|Persistent Profile OR CDP| B["Chromium / Chrome (gemini.google.com)"]
    B -->|Model: Neon / Carbon + @Desktop Commander| G["Gemini Web"]
    G -->|Custom MCP OAuth| DC["Desktop Commander (Local PC)"]
```

---

## Requirements

- **Node.js 20+** (Node 22 / 24 recommended)
- Any installed **Chrome / Chromium / Edge / Brave** or Playwright Chromium (`npx playwright install chromium`)

## Quick Start

```bash
git clone <your-repo-url> gemini-web-mcp
cd gemini-web-mcp
npm install
npm run build
```

If you do not already have Chrome/Chromium installed, install Playwright's Chromium:

```bash
npx playwright install chromium
```

---

## Authentication Setup (Choose One)

### Option A: Zero-Extension DevTools `Copy as cURL` (Recommended for Headless Linux / VPS)

Google blocks interactive sign-in inside headless Chromium ("This browser or app may not be secure"), so importing your existing browser session takes 10 seconds with **no extensions required**:

1. Open `https://gemini.google.com/app` in your normal browser (Chrome / Edge / Firefox / Safari), already signed in.
2. Press **F12** → **Network** tab → reload the page.
3. Right-click the top `app` request → **Copy** → **Copy as cURL (bash)** *(or copy the `Cookie:` request header)*.
4. Pass it to the `gemini_import_cookies` MCP tool (`curlOrCookieHeader` or `filePath`), or run:
   ```bash
   node dist/index.js import-cookies /path/to/curl.txt
   ```
   All Google session cookies (including `HttpOnly` `__Secure-1PSID` / `__Secure-1PSIDTS`) are imported into the persistent profile, and Ubuntu/Linux runs **100% standalone & headless** afterwards.

### Option B: Connect to Existing Chrome via CDP (Local or Remote over Tailscale)

Launch Chrome on your desktop PC with remote debugging enabled:

- **Windows (PowerShell)**:
  ```powershell
  & "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="$env:LOCALAPPDATA\gemini-cdp-profile"
  ```
  *(If connecting from a remote Linux host over Tailscale, either forward port 9222 via SSH `ssh -L 9222:127.0.0.1:9222 <windows-host>` and set `GEMINI_CDP_URL=http://127.0.0.1:9222`, or bind via a Tailscale-only TCP proxy.)*

- **macOS**:
  ```bash
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-port=9222 --user-data-dir="$HOME/.gemini-cdp-profile"
  ```

Then set `GEMINI_CDP_URL=http://127.0.0.1:9222` in your MCP server `env`.

---

## MCP Client Configuration

### T3 Code / Claude Desktop / Cursor / OpenCode

```json
{
  "mcpServers": {
    "gemini-web": {
      "command": "node",
      "args": ["/absolute/path/to/gemini-web-mcp/dist/index.js"],
      "env": {
        "GEMINI_DEFAULT_APP": "Desktop Commander",
        "GEMINI_LOCALE": "ja-JP"
      }
    }
  }
}
```

To use CDP mode instead of the local persistent profile, add `"GEMINI_CDP_URL": "http://127.0.0.1:9222"` to `env`.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `GEMINI_CDP_URL` | *(unset)* | Connect to an existing Chrome/Chromium via CDP (e.g. `http://127.0.0.1:9222`). |
| `GEMINI_USER_DATA_DIR` | OS config dir (`~/.config/gemini-web-mcp/profile`) | Persistent Playwright browser profile directory. |
| `GEMINI_CHROME_PATH` | Auto-detected | Explicit path to Chrome/Chromium executable. |
| `GEMINI_HEADLESS` | `true` | Set to `false` to run persistent mode with a visible window. |
| `GEMINI_DEFAULT_APP` | `Desktop Commander` | Default `@App` name prepended when `useDesktopCommander: true`. |
| `GEMINI_BASE_URL` | `https://gemini.google.com/app` | Gemini Web URL. |
| `GEMINI_LOCALE` | `ja-JP` | Browser locale (`ja-JP`, `en-US`, etc.). |
| `GEMINI_TIMEOUT_MS` | `180000` | Default max wait time per prompt (ms). |
| `GEMINI_STABLE_MS` | `2500` | Stability window after streaming/tool-calls finish (ms). |
| `GEMINI_SCREENSHOT_DIR` | OS config dir (`.../screenshots`) | Directory for `gemini_screenshot` PNGs. |

---

## Available MCP Tools

| Tool | Description |
|---|---|
| `gemini_status` | Check browser mode, authentication state, current URL, and active model. |
| `gemini_import_cookies` | Import Google cookies (JSON file, raw JSON, Netscape `cookies.txt`, or `1PSID`/`1PSIDTS`). |
| `gemini_list_models` | List all models currently available in Gemini Web's model selector. |
| `gemini_select_model` | Switch active model by substring (e.g. `neon`, `carbon`, `pro`, `flash`). |
| `gemini_ask` | Send a prompt with optional `model`, `useDesktopCommander` (default `true`), `appMention`, `newChat`, `conversationUrl`, and `timeoutMs`. |
| `gemini_ask_start` | Start a long-running prompt asynchronously (returns `jobId` immediately — avoids 60s–180s MCP client timeouts on heavy Carbon/Neon + `@Desktop Commander` tasks). |
| `gemini_ask_poll` | Wait up to `waitMs` (max 55s) for a `gemini_ask_start` job and return its completed response or running status. |
| `gemini_new_chat` | Start a new empty Gemini conversation. |
| `gemini_list_chats` | List recent conversations from the sidebar. |
| `gemini_open_chat` | Open a specific conversation by URL or ID. |
| `gemini_get_history` | Read all user/model turns in the current conversation. |
| `gemini_screenshot` | Save a PNG screenshot of the current Gemini Web page for debugging. |

---

## Standalone CLI Usage (Independent of Any MCP Client)

You can also invoke Neon / Carbon + `@Desktop Commander` directly from any terminal or script without an MCP host:

```bash
node dist/index.js ask --model carbon --dc --timeout 600000 "Inspect the repo and summarize open issues"
```

---

## License

MIT
