#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BrowserManager } from "./browser.js";
import { loadConfig } from "./config.js";
import { filterGoogleCookies, parseCookiesInput } from "./cookies.js";
import { GeminiWebDriver } from "./gemini-driver.js";
import { runWebLoginConsole } from "./web-login.js";

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Error: ${message}`,
      },
    ],
  };
}

async function runInteractiveLogin(argv: string[]) {
  const config = loadConfig();
  if (config.cdpUrl) {
    console.error(
      `GEMINI_CDP_URL is set (${config.cdpUrl}). Sign in directly in that Chrome window.`
    );
    process.exit(0);
  }

  const forceWeb = argv.includes("--web");
  const hostIdx = argv.indexOf("--host");
  const host = hostIdx >= 0 && argv[hostIdx + 1] ? argv[hostIdx + 1] : "127.0.0.1";
  const portIdx = argv.indexOf("--port");
  const port = portIdx >= 0 && argv[portIdx + 1] ? Number(argv[portIdx + 1]) : 9333;

  const isHeadlessLinux =
    process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

  if (forceWeb || isHeadlessLinux) {
    await runWebLoginConsole({ host, port, config });
    return;
  }

  config.headless = false;
  const browser = new BrowserManager(config);
  console.error(`Opening Chromium with persistent profile: ${config.userDataDir}`);
  console.error("Sign in to https://gemini.google.com/app, then press Ctrl+C to save and exit.");
  await browser.ensurePage(true);

  await new Promise<void>((resolve) => {
    const shutdown = async () => {
      await browser.close();
      resolve();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function runMcpServer() {
  const config = loadConfig();
  const browser = new BrowserManager(config);
  const driver = new GeminiWebDriver(browser, config);

  const server = new McpServer({
    name: "gemini-web-mcp",
    version: "1.0.0",
  });

  server.tool(
    "gemini_status",
    "Check Gemini Web connection mode (CDP vs persistent Playwright profile), authentication status, current URL, and active model.",
    {},
    async () => {
      try {
        const status = await driver.getStatus();
        return jsonResult(status);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_import_cookies",
    "Import Google session cookies into the persistent Playwright profile so Gemini Web works headlessly without interactive login. Supports DevTools 'Copy as cURL' / raw Cookie header (no extensions needed!), Playwright storageState JSON, Cookie-Editor JSON, Netscape cookies.txt, or __Secure-1PSID / __Secure-1PSIDTS values.",
    {
      curlOrCookieHeader: z
        .string()
        .optional()
        .describe("DevTools Network -> Copy as cURL (bash/cmd) or raw 'Cookie: ...' header string from gemini.google.com."),
      filePath: z
        .string()
        .optional()
        .describe("Path to a file containing Copy as cURL output, raw Cookie header, storageState.json, Cookie-Editor JSON, or Netscape cookies.txt."),
      cookiesJson: z
        .string()
        .optional()
        .describe("Raw JSON string of cookies (array, storageState object, or key-value map)."),
      secure1psid: z
        .string()
        .optional()
        .describe("Quick auth: value of the __Secure-1PSID cookie from google.com."),
      secure1psidts: z
        .string()
        .optional()
        .describe("Quick auth: optional value of the __Secure-1PSIDTS cookie from google.com."),
      secure1psidcc: z
        .string()
        .optional()
        .describe("Quick auth: optional value of the __Secure-1PSIDCC cookie from google.com."),
    },
    async (args) => {
      try {
        const parsed = parseCookiesInput(args);
        const googleCookies = filterGoogleCookies(parsed);
        const importedCount = await browser.importCookies(googleCookies);
        const status = await driver.getStatus();
        return jsonResult({
          importedCount,
          authenticated: status.authenticated,
          url: status.url,
          activeModel: status.activeModel,
          ...(status.note ? { note: status.note } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_list_models",
    "Open the Gemini Web model selector and list all available models (e.g., Neon, Carbon, Pro, Flash, Thinking).",
    {},
    async () => {
      try {
        const result = await driver.listModels();
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_select_model",
    "Switch the active model in Gemini Web (case-insensitive substring match, e.g., 'neon', 'carbon', 'pro', 'flash').",
    {
      model: z
        .string()
        .min(1)
        .describe("Model name or substring to select (e.g., 'neon', 'carbon')."),
    },
    async ({ model }) => {
      try {
        const result = await driver.selectModel(model);
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_ask",
    "Send a prompt to Gemini Web (optionally switching to Neon/Carbon and mentioning @Desktop Commander or another custom app) and wait for the complete response, including multi-step Desktop Commander tool executions.",
    {
      prompt: z.string().min(1).describe("The prompt text to send to Gemini Web."),
      model: z
        .string()
        .optional()
        .describe("Optional model to select before sending (e.g., 'neon', 'carbon')."),
      useDesktopCommander: z
        .boolean()
        .optional()
        .default(true)
        .describe("If true (default), prepends @Desktop Commander (or GEMINI_DEFAULT_APP) mention to invoke Desktop Commander tools."),
      appMention: z
        .string()
        .optional()
        .describe("Optional custom app name to @mention instead of the default (e.g., 'Desktop Commander')."),
      newChat: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, starts a fresh Gemini Web conversation before sending."),
      conversationUrl: z
        .string()
        .optional()
        .describe("Optional Gemini conversation URL or ID to resume before sending."),
      timeoutMs: z
        .number()
        .int()
        .min(5000)
        .max(600000)
        .optional()
        .describe("Maximum wait time in ms (default 180000 = 3 minutes, max 600000 = 10 minutes)."),
    },
    async (args) => {
      try {
        const result = await driver.ask({
          prompt: args.prompt,
          model: args.model,
          useDesktopCommander: args.useDesktopCommander,
          appMention: args.appMention,
          newChat: args.newChat,
          conversationUrl: args.conversationUrl,
          timeoutMs: args.timeoutMs,
        });
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_ask_start",
    "Start a long-running Gemini Web prompt asynchronously (recommended for Carbon / Neon + @Desktop Commander tasks that can take 3-10 minutes). Returns a jobId immediately so MCP clients with 60s-180s tool timeouts never time out. Follow up with gemini_ask_poll.",
    {
      prompt: z.string().min(1).describe("The prompt text to send to Gemini Web."),
      model: z
        .string()
        .optional()
        .describe("Optional model to select before sending (e.g., 'neon', 'carbon')."),
      useDesktopCommander: z
        .boolean()
        .optional()
        .default(true)
        .describe("If true (default), prepends @Desktop Commander mention."),
      appMention: z
        .string()
        .optional()
        .describe("Optional custom app name to @mention instead of the default."),
      newChat: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, starts a fresh Gemini Web conversation before sending."),
      conversationUrl: z
        .string()
        .optional()
        .describe("Optional Gemini conversation URL or ID to resume before sending."),
      timeoutMs: z
        .number()
        .int()
        .min(10000)
        .max(1200000)
        .optional()
        .describe("Maximum background wait time in ms (default 600000 = 10 minutes, max 20 minutes)."),
    },
    async (args) => {
      try {
        const started = await driver.startAsk({
          prompt: args.prompt,
          model: args.model,
          useDesktopCommander: args.useDesktopCommander,
          appMention: args.appMention,
          newChat: args.newChat,
          conversationUrl: args.conversationUrl,
          timeoutMs: args.timeoutMs,
        });
        return jsonResult(started);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_ask_poll",
    "Wait up to waitMs (default 25000, max 55000 — safe for all MCP client timeouts) for a job started by gemini_ask_start and return either its completed response or current running status.",
    {
      jobId: z.string().min(1).describe("The jobId returned by gemini_ask_start."),
      waitMs: z
        .number()
        .int()
        .min(0)
        .max(55000)
        .optional()
        .default(25000)
        .describe("How long to wait before returning if still running (ms, default 25000, max 55000)."),
    },
    async ({ jobId, waitMs }) => {
      try {
        const res = await driver.pollAsk(jobId, waitMs);
        return jsonResult(res);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_new_chat",
    "Start a new empty conversation in Gemini Web.",
    {},
    async () => {
      try {
        const result = await driver.newChat();
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_list_chats",
    "List recent conversations from the Gemini Web sidebar.",
    {
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .default(20)
        .describe("Maximum number of conversations to return (default 20)."),
    },
    async ({ limit }) => {
      try {
        const chats = await driver.listChats(limit);
        return jsonResult({ count: chats.length, chats });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_open_chat",
    "Open an existing Gemini Web conversation by its URL or conversation ID.",
    {
      conversation: z
        .string()
        .min(1)
        .describe("Full Gemini conversation URL (https://gemini.google.com/app/...) or conversation ID."),
    },
    async ({ conversation }) => {
      try {
        const result = await driver.openChat(conversation);
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_get_history",
    "Read all user and model message turns in the currently open Gemini Web conversation.",
    {},
    async () => {
      try {
        const result = await driver.getHistory();
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "gemini_screenshot",
    "Capture a PNG screenshot of the current Gemini Web page for debugging auth, model picker, or tool calls.",
    {
      fileName: z
        .string()
        .optional()
        .describe("Optional output filename (saved under GEMINI_SCREENSHOT_DIR)."),
    },
    async ({ fileName }) => {
      try {
        const result = await driver.captureScreenshot(fileName);
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const cleanup = async () => {
    await browser.close();
    process.exit(0);
  };

  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
}

async function runImportCookiesCli(filePath: string) {
  const config = loadConfig();
  config.cdpUrl = undefined;
  config.headless = true;
  const parsed = parseCookiesInput({ filePath });
  const googleCookies = filterGoogleCookies(parsed);
  const browser = new BrowserManager(config);
  const driver = new GeminiWebDriver(browser, config);
  try {
    const importedCount = await browser.importCookies(googleCookies);
    const status = await driver.getStatus();
    console.log(
      JSON.stringify(
        {
          importedCount,
          authenticated: status.authenticated,
          url: status.url,
          activeModel: status.activeModel,
          ...(status.note ? { note: status.note } : {}),
        },
        null,
        2
      )
    );
  } finally {
    await browser.close();
  }
}

async function runAskCli(argv: string[]) {
  const config = loadConfig();
  let model: string | undefined;
  let useDesktopCommander = true;
  let newChat = true;
  let timeoutMs = 600_000;
  let conversationUrl: string | undefined;
  let jsonOutput = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--model" && argv[i + 1]) {
      model = argv[++i];
    } else if (arg === "--no-dc") {
      useDesktopCommander = false;
    } else if (arg === "--dc") {
      useDesktopCommander = true;
    } else if (arg === "--reuse-chat") {
      newChat = false;
    } else if (arg === "--new-chat") {
      newChat = true;
    } else if (arg === "--chat" && argv[i + 1]) {
      conversationUrl = argv[++i];
      newChat = false;
    } else if (arg === "--timeout" && argv[i + 1]) {
      timeoutMs = Number(argv[++i]) || 600_000;
    } else if (arg === "--json") {
      jsonOutput = true;
    } else {
      positional.push(arg);
    }
  }

  const prompt = positional.join(" ").trim();
  if (!prompt) {
    console.error(
      'Usage: gemini-web-mcp ask [--model carbon|neon] [--dc|--no-dc] [--new-chat|--chat <id>] [--timeout <ms>] [--json] "<prompt>"'
    );
    process.exit(1);
  }

  const browser = new BrowserManager(config);
  const driver = new GeminiWebDriver(browser, config);
  try {
    const result = await driver.ask({
      prompt,
      model,
      useDesktopCommander,
      newChat,
      conversationUrl,
      timeoutMs,
    });
    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.response);
    }
  } finally {
    await browser.close();
  }
}

const subcommand = process.argv[2];
if (subcommand === "login") {
  runInteractiveLogin(process.argv.slice(3)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else if (subcommand === "import-cookies") {
  const filePath = process.argv[3];
  if (!filePath) {
    console.error("Usage: gemini-web-mcp import-cookies <file-path>");
    process.exit(1);
  }
  runImportCookiesCli(filePath).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (subcommand === "ask") {
  runAskCli(process.argv.slice(3)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else {
  runMcpServer().catch((err) => {
    console.error("Fatal MCP server error:", err);
    process.exit(1);
  });
}
