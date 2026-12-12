import crypto from "node:crypto";
import http from "node:http";
import type { CDPSession, Page } from "playwright";
import { BrowserManager } from "./browser.js";
import type { GeminiMcpConfig } from "./config.js";

const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 800;

export interface WebLoginOptions {
  host: string;
  port: number;
  config: GeminiMcpConfig;
}

function buildHtml(token: string): string {
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>gemini-web-mcp Login Console</title>
<style>
  :root { color-scheme: dark; }
  body {
    margin: 0; font-family: system-ui, -apple-system, sans-serif;
    background: #111318; color: #e6e8ee; display: flex; flex-direction: column; height: 100vh;
  }
  header {
    display: flex; align-items: center; gap: 8px; padding: 10px 14px;
    background: #191d26; border-bottom: 1px solid #2b3140; flex-wrap: wrap;
  }
  .badge {
    padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600;
    background: #3a2b16; color: #f7b955;
  }
  .badge.ok { background: #163525; color: #4ade80; }
  button {
    background: #283044; color: #e6e8ee; border: 1px solid #3c465f;
    border-radius: 6px; padding: 6px 10px; cursor: pointer; font-size: 13px;
  }
  button:hover { background: #343f59; }
  button.primary { background: #2563eb; border-color: #3b82f6; }
  input[type="text"], input[type="password"] {
    background: #0f1218; color: #e6e8ee; border: 1px solid #3c465f;
    border-radius: 6px; padding: 6px 10px; font-size: 13px; min-width: 220px;
  }
  .spacer { flex: 1; }
  main {
    flex: 1; display: flex; align-items: center; justify-content: center;
    overflow: auto; padding: 12px;
  }
  #screen-wrap {
    position: relative; border: 1px solid #2b3140; border-radius: 8px;
    overflow: hidden; box-shadow: 0 12px 40px rgba(0,0,0,.5); background: #000;
  }
  #screen {
    display: block; max-width: 100%; max-height: calc(100vh - 110px);
    width: auto; height: auto; cursor: pointer; user-select: none;
  }
  .hint { font-size: 12px; color: #9aa3b2; }
</style>
</head>
<body>
<header>
  <strong>gemini-web-mcp Login</strong>
  <span id="status" class="badge">Connecting...</span>
  <button onclick="send({type:'goto', url:'https://gemini.google.com/app'})">Gemini</button>
  <button onclick="send({type:'goto', url:'https://accounts.google.com/'})">Google Login</button>
  <button onclick="send({type:'reload'})">Reload</button>
  <form id="typeForm" style="display:flex;gap:6px;align-items:center;" onsubmit="submitText(event)">
    <input id="textInput" type="password" placeholder="文字入力 / パスワード送信（Enter）" autocomplete="off" />
    <label class="hint"><input type="checkbox" onchange="document.getElementById('textInput').type=this.checked?'text':'password'" />表示</label>
    <button type="submit" class="primary">送信</button>
  </form>
  <div class="spacer"></div>
  <button onclick="send({type:'key', key:'Backspace'})">⌫</button>
  <button onclick="send({type:'key', key:'Tab'})">Tab</button>
  <button onclick="send({type:'key', key:'Enter'})">Enter</button>
  <button class="primary" onclick="finishLogin()">保存して終了</button>
</header>
<main>
  <div id="screen-wrap">
    <img id="screen" tabindex="0" alt="Remote Chromium viewport" />
  </div>
</main>
<script>
  const TOKEN = ${JSON.stringify(token)};
  const VW = ${VIEWPORT_WIDTH};
  const VH = ${VIEWPORT_HEIGHT};
  const img = document.getElementById("screen");
  const statusEl = document.getElementById("status");

  async function send(payload) {
    await fetch("/input?token=" + encodeURIComponent(TOKEN), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  async function submitText(e) {
    e.preventDefault();
    const inp = document.getElementById("textInput");
    if (!inp.value) return;
    await send({ type: "insertText", text: inp.value });
    inp.value = "";
  }

  async function finishLogin() {
    await send({ type: "done" });
    statusEl.textContent = "Saved! You can close this tab.";
    statusEl.className = "badge ok";
  }

  function toViewportCoords(e) {
    const rect = img.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / rect.width) * VW);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * VH);
    return { x: Math.max(0, Math.min(VW, x)), y: Math.max(0, Math.min(VH, y)) };
  }

  img.addEventListener("click", (e) => {
    img.focus();
    const { x, y } = toViewportCoords(e);
    send({ type: "click", x, y });
  });

  img.addEventListener("wheel", (e) => {
    e.preventDefault();
    const { x, y } = toViewportCoords(e);
    send({ type: "wheel", x, y, deltaX: e.deltaX, deltaY: e.deltaY });
  }, { passive: false });

  img.addEventListener("keydown", (e) => {
    if (document.activeElement !== img) return;
    if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
    e.preventDefault();
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      send({ type: "insertText", text: e.key });
    } else {
      send({ type: "key", key: e.key });
    }
  });

  const es = new EventSource("/events?token=" + encodeURIComponent(TOKEN));
  es.addEventListener("frame", (ev) => {
    img.src = "data:image/jpeg;base64," + ev.data;
  });
  es.addEventListener("status", (ev) => {
    const st = JSON.parse(ev.data);
    if (st.authenticated) {
      statusEl.textContent = "ログイン完了 (" + st.url.slice(0, 40) + ") — 「保存して終了」を押してください";
      statusEl.className = "badge ok";
    } else {
      statusEl.textContent = "未ログイン (" + st.url.slice(0, 45) + ")";
      statusEl.className = "badge";
    }
  });
</script>
</body>
</html>`;
}

async function checkHasGoogleAuth(page: Page): Promise<boolean> {
  const cookies = await page
    .context()
    .cookies(["https://gemini.google.com", "https://google.com"])
    .catch(() => []);
  return cookies.some((c) =>
    ["__Secure-1PSID", "__Secure-3PSID", "SAPISID", "SID", "__Secure-1PAPISID"].includes(c.name)
  );
}

export async function runWebLoginConsole(options: WebLoginOptions): Promise<void> {
  const token = crypto.randomBytes(16).toString("hex");
  const config: GeminiMcpConfig = {
    ...options.config,
    cdpUrl: undefined,
    headless: true,
  };

  const browser = new BrowserManager(config);
  const page = await browser.ensurePage(true);
  await page.setViewportSize({ width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT });

  const cdp: CDPSession = await page.context().newCDPSession(page);
  const clients = new Set<http.ServerResponse>();
  let latestFrame = "";
  let doneResolve!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    doneResolve = resolve;
  });

  cdp.on("Page.screencastFrame", async (params) => {
    latestFrame = params.data;
    for (const res of clients) {
      try {
        res.write(`event: frame\ndata: ${params.data}\n\n`);
      } catch {
        clients.delete(res);
      }
    }
    await cdp
      .send("Page.screencastFrameAck", { sessionId: params.sessionId })
      .catch(() => {});
  });

  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 78,
    maxWidth: VIEWPORT_WIDTH,
    maxHeight: VIEWPORT_HEIGHT,
    everyNthFrame: 1,
  });

  const statusTimer = setInterval(async () => {
    if (clients.size === 0) return;
    const authenticated = await checkHasGoogleAuth(page);
    const payload = JSON.stringify({ authenticated, url: page.url() });
    for (const res of clients) {
      try {
        res.write(`event: status\ndata: ${payload}\n\n`);
      } catch {
        clients.delete(res);
      }
    }
  }, 1500);

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (parsedUrl.searchParams.get("token") !== token) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: invalid or missing token");
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildHtml(token));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      clients.add(res);
      if (latestFrame) {
        res.write(`event: frame\ndata: ${latestFrame}\n\n`);
      }
      const authenticated = await checkHasGoogleAuth(page);
      res.write(`event: status\ndata: ${JSON.stringify({ authenticated, url: page.url() })}\n\n`);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/input") {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
      }
      try {
        const msg = JSON.parse(body) as Record<string, unknown>;
        switch (msg.type) {
          case "click":
            await page.mouse.click(Number(msg.x), Number(msg.y));
            break;
          case "wheel":
            await page.mouse.move(Number(msg.x), Number(msg.y));
            await page.mouse.wheel(Number(msg.deltaX) || 0, Number(msg.deltaY) || 0);
            break;
          case "insertText":
            if (typeof msg.text === "string") {
              await page.keyboard.insertText(msg.text);
            }
            break;
          case "key":
            if (typeof msg.key === "string") {
              await page.keyboard.press(msg.key);
            }
            break;
          case "goto":
            if (typeof msg.url === "string") {
              await page.goto(msg.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
            }
            break;
          case "reload":
            await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
            break;
          case "done":
            doneResolve();
            break;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      }
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port, options.host, () => resolve());
  });

  const displayHost = options.host === "0.0.0.0" ? "127.0.0.1" : options.host;
  console.log(`\n========================================================`);
  console.log(`gemini-web-mcp Web Login Console started!`);
  console.log(`URL: http://${displayHost}:${options.port}/?token=${token}`);
  console.log(`Profile dir: ${config.userDataDir}`);
  console.log(`Open the URL in your browser, sign in to Google / Gemini,`);
  console.log(`then click "保存して終了" (or press Ctrl+C).`);
  console.log(`========================================================\n`);

  const shutdown = () => doneResolve();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await donePromise;

  clearInterval(statusTimer);
  for (const res of clients) {
    try {
      res.end();
    } catch {
      // ignore
    }
  }
  await cdp.send("Page.stopScreencast").catch(() => {});
  server.close();
  await browser.close();
  console.log("Profile saved cleanly.");
}
