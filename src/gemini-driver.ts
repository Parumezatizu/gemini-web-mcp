import fs from "node:fs";
import path from "node:path";
import type { Locator, Page } from "playwright";
import type { BrowserManager, BrowserModeInfo } from "./browser.js";
import type { GeminiMcpConfig } from "./config.js";
import { AsyncMutex } from "./mutex.js";

export interface GeminiStatusResult {
  browser: BrowserModeInfo;
  authenticated: boolean;
  url: string;
  title: string;
  activeModel: string | null;
  hasPromptInput: boolean;
  note?: string;
}

export interface GeminiModelOption {
  name: string;
  description: string;
  selected: boolean;
}

export interface GeminiAskOptions {
  prompt: string;
  model?: string;
  useDesktopCommander?: boolean;
  appMention?: string;
  newChat?: boolean;
  conversationUrl?: string;
  timeoutMs?: number;
  stableMs?: number;
}

export interface GeminiAskResult {
  response: string;
  conversationUrl: string;
  conversationId: string | null;
  activeModel: string | null;
  requestedModel?: string;
  mentionApp?: string;
  mentionStatus: "none" | "selected_from_menu" | "typed_plain";
  toolCallsDetected: string[];
  elapsedMs: number;
  timedOut: boolean;
}

export interface GeminiAsyncJob {
  jobId: string;
  status: "running" | "completed" | "error";
  startedAt: number;
  conversationUrl: string;
  conversationId: string | null;
  activeModel: string | null;
  requestedModel?: string;
  mentionApp?: string;
  mentionStatus: "none" | "selected_from_menu" | "typed_plain";
  result?: GeminiAskResult;
  error?: string;
  donePromise: Promise<void>;
}

export interface GeminiChatSummary {
  id: string;
  title: string;
  url: string;
}

export interface GeminiHistoryTurn {
  role: "user" | "model";
  text: string;
}

const INPUT_SELECTORS = [
  '[data-test-id="prompt-input"][contenteditable="true"]',
  '[data-test-id="prompt-input"] [contenteditable="true"]',
  'div.ql-editor[contenteditable="true"]',
  'rich-textarea [contenteditable="true"]',
  '[role="textbox"][contenteditable="true"]',
  'textarea[aria-label*="Gemini" i]',
];

const SEND_BUTTON_SELECTORS = [
  'button.send-button:not([disabled])',
  'button[data-test-id="send-button"]:not([disabled])',
  'button[aria-label*="送信"]:not([disabled])',
  'button[aria-label*="Send" i]:not([disabled])',
];

const STOP_BUTTON_SELECTORS = [
  'button[data-test-id="stop-button"]',
  'button.stop-button',
  'button[aria-label="回答を停止"]',
  'button[aria-label="生成を停止"]',
  'button[aria-label="停止"]',
  'button[aria-label="Stop response" i]',
  'button[aria-label="Stop generating" i]',
  'button[aria-label="Stop" i]',
];

const MODEL_PICKER_SELECTORS = [
  '[data-test-id="bard-mode-menu-button"]',
  'bard-mode-switcher button',
  'button.input-area-switch',
  'button[aria-label*="モデル"]',
  'button[aria-label*="model" i]',
  'button[aria-label*="mode" i]',
];

const MODEL_KEYWORDS = [
  "neon",
  "carbon",
  "pro",
  "flash",
  "thinking",
  "ultra",
  "gemini",
  "高速",
  "思考",
  "2.5",
  "3.0",
  "3 ",
  "4 ",
];

const ICON_LIGATURES = new Set([
  "check",
  "check_small",
  "lock",
  "lock_open",
  "keyboard_arrow_right",
  "keyboard_arrow_down",
  "keyboard_arrow_up",
  "expand_more",
  "arrow_drop_down",
  "chevron_right",
  "auto_awesome",
  "bolt",
]);

function stripIconLigatures(text: string): string {
  return text
    .split(/\s+/)
    .filter((tok) => !ICON_LIGATURES.has(tok))
    .join(" ")
    .trim();
}

function extractConversationId(url: string): string | null {
  const match = url.match(/\/app\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

function normalizeConversationUrl(urlOrId: string, baseUrl: string): string {
  const trimmed = urlOrId.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const cleanId = trimmed.replace(/^\/?(app\/)?/, "");
  const root = baseUrl.replace(/\/app\/?$/, "");
  return `${root}/app/${cleanId}`;
}

export class GeminiWebDriver {
  private readonly browser: BrowserManager;
  private readonly config: GeminiMcpConfig;
  private readonly mutex = new AsyncMutex();
  private readonly jobs = new Map<string, GeminiAsyncJob>();

  constructor(browser: BrowserManager, config: GeminiMcpConfig) {
    this.browser = browser;
    this.config = config;
  }

  private async findFirstVisible(page: Page, selectors: string[]): Promise<Locator | null> {
    for (const sel of selectors) {
      const loc = page.locator(sel).first();
      try {
        if (await loc.isVisible({ timeout: 400 })) {
          return loc;
        }
      } catch {
        // continue
      }
    }
    return null;
  }

  private async findPromptInput(page: Page, waitMs = 6000): Promise<Locator | null> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const found = await this.findFirstVisible(page, INPUT_SELECTORS);
      if (found) return found;
      await page.waitForTimeout(250);
    }
    return null;
  }

  private async findModelPickerButton(page: Page, waitMs = 5000): Promise<Locator | null> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const direct = await this.findFirstVisible(page, MODEL_PICKER_SELECTORS);
      if (direct) return direct;

      // Fallback: look for a visible menu-trigger button whose text mentions a known model keyword
      const candidates = page.locator('button[aria-haspopup="menu"], button[aria-expanded]');
      const count = Math.min(await candidates.count(), 25);
      for (let i = 0; i < count; i++) {
        const btn = candidates.nth(i);
        try {
          if (!(await btn.isVisible({ timeout: 150 }))) continue;
          const text = ((await btn.innerText()) || "").trim().toLowerCase();
          if (text && MODEL_KEYWORDS.some((kw) => text.includes(kw))) {
            return btn;
          }
        } catch {
          // continue
        }
      }
      await page.waitForTimeout(300);
    }
    return null;
  }

  private async readActiveModelText(page: Page): Promise<string | null> {
    const btn = await this.findModelPickerButton(page);
    if (!btn) return null;
    try {
      const raw = (await btn.innerText())
        .replace(/\b(keyboard_arrow_down|keyboard_arrow_up|expand_more|arrow_drop_down)\b/g, "")
        .replace(/\s+/g, " ")
        .trim();
      return raw || null;
    } catch {
      return null;
    }
  }

  private async checkAuthenticated(page: Page): Promise<{
    authenticated: boolean;
    hasPromptInput: boolean;
    note?: string;
  }> {
    const url = page.url();
    if (url.includes("accounts.google.com")) {
      return {
        authenticated: false,
        hasPromptInput: false,
        note: "Redirected to Google Sign-In. Import cookies via gemini_import_cookies or connect via GEMINI_CDP_URL.",
      };
    }

    const input = await this.findPromptInput(page, 3500);
    if (!input) {
      return {
        authenticated: false,
        hasPromptInput: false,
        note: "Gemini prompt input not found. Session may not be signed in yet.",
      };
    }

    // Check Google session cookies in the browser context
    const cookies = await page
      .context()
      .cookies(["https://gemini.google.com", "https://google.com"])
      .catch(() => []);
    const hasSessionCookie = cookies.some((c) =>
      ["__Secure-1PSID", "__Secure-3PSID", "SAPISID", "SID", "__Secure-1PAPISID"].includes(c.name)
    );

    // Check if an explicit "Sign in" / "ログイン" button is prominently visible in header
    const signInBtn = page
      .locator(
        'a[href*="accounts.google.com"], a[href*="ServiceLogin"], button:has-text("ログイン"), button:has-text("Sign in"), a:has-text("ログイン"), a:has-text("Sign in")'
      )
      .first();
    let signInVisible = false;
    try {
      signInVisible = await signInBtn.isVisible({ timeout: 300 });
    } catch {
      signInVisible = false;
    }

    if (!hasSessionCookie || signInVisible) {
      return {
        authenticated: false,
        hasPromptInput: true,
        note: "Not signed in to Google (no active Google session cookies detected). Authenticate via gemini_import_cookies, `node dist/index.js login`, or GEMINI_CDP_URL.",
      };
    }

    return { authenticated: true, hasPromptInput: true };
  }

  async getStatus(): Promise<GeminiStatusResult> {
    return this.mutex.runExclusive(async () => {
      const page = await this.browser.ensurePage(true);
      await page.waitForTimeout(500);
      const auth = await this.checkAuthenticated(page);
      const activeModel = auth.hasPromptInput ? await this.readActiveModelText(page) : null;
      return {
        browser: this.browser.getModeInfo(),
        authenticated: auth.authenticated,
        url: page.url(),
        title: await page.title().catch(() => ""),
        activeModel,
        hasPromptInput: auth.hasPromptInput,
        ...(auth.note ? { note: auth.note } : {}),
      };
    });
  }

  private async openModelMenuAndRead(page: Page): Promise<{
    button: Locator;
    items: Array<{ locator: Locator; info: GeminiModelOption }>;
  }> {
    const button = await this.findModelPickerButton(page);
    if (!button) {
      throw new Error(
        "Model selector button not found on Gemini Web. Ensure you are logged in (run gemini_status or gemini_screenshot)."
      );
    }

    await button.click();
    await page.waitForTimeout(600);

    const itemLocator = page.locator(
      'div.mat-mdc-menu-content button, [role="menuitem"], [role="menuitemradio"], button.bard-mode-list-button'
    );
    const count = await itemLocator.count();
    const items: Array<{ locator: Locator; info: GeminiModelOption }> = [];

    for (let i = 0; i < count; i++) {
      const loc = itemLocator.nth(i);
      try {
        if (!(await loc.isVisible({ timeout: 200 }))) continue;
        const lines = ((await loc.innerText()) || "")
          .split(/\r?\n/)
          .map((l) => stripIconLigatures(l.trim()))
          .filter(Boolean);
        if (lines.length === 0) continue;

        const name = lines[0];
        const description = lines.slice(1).join(" ");
        const ariaChecked = await loc.getAttribute("aria-checked");
        const ariaSelected = await loc.getAttribute("aria-selected");
        const cls = (await loc.getAttribute("class")) || "";
        const rawText = (await loc.innerText()) || "";
        const hasCheckIcon =
          rawText.includes("check_small") ||
          (await loc.locator('mat-icon[fonticon="check"], mat-icon:has-text("check")').count()) > 0;
        const selected =
          ariaChecked === "true" ||
          ariaSelected === "true" ||
          cls.includes("selected") ||
          cls.includes("active") ||
          hasCheckIcon;

        items.push({
          locator: loc,
          info: { name, description, selected },
        });
      } catch {
        // continue
      }
    }

    return { button, items };
  }

  async listModels(): Promise<{ activeModel: string | null; models: GeminiModelOption[] }> {
    return this.mutex.runExclusive(async () => {
      const page = await this.browser.ensurePage(true);
      const auth = await this.checkAuthenticated(page);
      if (!auth.authenticated) {
        throw new Error(auth.note || "Not authenticated to Gemini Web.");
      }

      const activeModel = await this.readActiveModelText(page);
      const { items } = await this.openModelMenuAndRead(page);
      // Close menu cleanly
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(200);

      return {
        activeModel,
        models: items.map((i) => i.info),
      };
    });
  }

  private async selectModelOnPage(page: Page, modelQuery: string): Promise<string> {
    const query = modelQuery.trim().toLowerCase();
    if (!query) {
      throw new Error("Model name cannot be empty.");
    }

    // Check if already selected
    const current = await this.readActiveModelText(page);
    if (current && current.toLowerCase().includes(query)) {
      return current;
    }

    const { items } = await this.openModelMenuAndRead(page);
    if (items.length === 0) {
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error("Model menu opened but no model items were detected.");
    }

    // Prefer exact name match, then name includes, then description includes
    const match =
      items.find((it) => it.info.name.toLowerCase() === query) ||
      items.find((it) => it.info.name.toLowerCase().includes(query)) ||
      items.find((it) => `${it.info.name} ${it.info.description}`.toLowerCase().includes(query));

    if (!match) {
      const available = items.map((it) => it.info.name).join(", ");
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error(`Model "${modelQuery}" not found. Available models: ${available}`);
    }

    await match.locator.click();
    await page.waitForTimeout(500);

    const updated = await this.readActiveModelText(page);
    return updated || match.info.name;
  }

  async selectModel(modelQuery: string): Promise<{ activeModel: string }> {
    return this.mutex.runExclusive(async () => {
      const page = await this.browser.ensurePage(true);
      const auth = await this.checkAuthenticated(page);
      if (!auth.authenticated) {
        throw new Error(auth.note || "Not authenticated to Gemini Web.");
      }
      const activeModel = await this.selectModelOnPage(page, modelQuery);
      return { activeModel };
    });
  }

  private async insertAppMention(
    page: Page,
    input: Locator,
    appName: string
  ): Promise<"selected_from_menu" | "typed_plain"> {
    const cleanApp = appName.replace(/^@+/, "").trim();
    const firstToken = cleanApp.split(/\s+/)[0] || cleanApp;
    await input.click();
    await page.waitForTimeout(150);

    // Type '@' + first token (spaces can close some @mention popups before selection)
    await page.keyboard.type(`@${firstToken}`, { delay: 45 });
    await page.waitForTimeout(1100);

    // Look for Gemini's @extension autocomplete popup (React [role="menuitem"] + legacy Angular)
    const optionSelectors = [
      '[role="menuitem"]',
      '[role="menu"] [role="menuitem"]',
      '.mat-mdc-autocomplete-panel [role="option"]',
      '.mat-mdc-autocomplete-panel mat-option',
      '[role="listbox"] [role="option"]',
      'extensions-autocomplete-item',
      '.extension-suggestion-item',
      '.mention-menu-item',
    ];

    const targetLower = cleanApp.toLowerCase();
    const firstLower = firstToken.toLowerCase();

    for (const sel of optionSelectors) {
      const options = page.locator(sel);
      const count = await options.count().catch(() => 0);
      if (count === 0) continue;

      // Pass 1: exact / full app name match
      for (let i = 0; i < count; i++) {
        const opt = options.nth(i);
        try {
          if (!(await opt.isVisible({ timeout: 200 }))) continue;
          const text = ((await opt.innerText()) || "").replace(/\s+/g, " ").trim().toLowerCase();
          if (text.includes(targetLower)) {
            await opt.click();
            await page.waitForTimeout(350);
            return "selected_from_menu";
          }
        } catch {
          // continue
        }
      }

      // Pass 2: first-token match
      for (let i = 0; i < count; i++) {
        const opt = options.nth(i);
        try {
          if (!(await opt.isVisible({ timeout: 200 }))) continue;
          const text = ((await opt.innerText()) || "").replace(/\s+/g, " ").trim().toLowerCase();
          if (firstLower && text.includes(firstLower)) {
            await opt.click();
            await page.waitForTimeout(350);
            return "selected_from_menu";
          }
        } catch {
          // continue
        }
      }
    }

    // Fallback: finish typing the rest of the app name + space
    const remainder = cleanApp.slice(firstToken.length);
    if (remainder) {
      await page.keyboard.type(remainder, { delay: 25 });
    }
    await page.keyboard.type(" ", { delay: 20 });
    return "typed_plain";
  }

  private async insertMultilinePrompt(page: Page, input: Locator, text: string, alreadyFocused = false): Promise<void> {
    if (!alreadyFocused) {
      await input.click();
    }
    // Insert lines using Shift+Enter for newlines so Enter never submits prematurely
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) {
        await page.keyboard.insertText(lines[i]);
      }
      if (i < lines.length - 1) {
        await page.keyboard.press("Shift+Enter");
      }
    }
  }

  private async extractLatestResponse(page: Page): Promise<{
    count: number;
    text: string;
    isLoading: boolean;
    turnStatus: string | null;
    toolCalls: string[];
  }> {
    return page.evaluate(() => {
      const responses = Array.from(
        document.querySelectorAll('[data-test-id="model-response"], model-response')
      );
      const count = responses.length;
      if (count === 0) {
        return { count: 0, text: "", isLoading: false, turnStatus: null, toolCalls: [] };
      }

      const latest = responses[count - 1];
      const turnStatus = latest.getAttribute("data-turn-status");

      // Check loading indicators inside latest response
      const hasProgress = Boolean(
        latest.querySelector(
          'mat-progress-bar, mat-spinner, [role="progressbar"], [aria-busy="true"], .loading-indicator, .response-loading'
        )
      ) || (turnStatus !== null && turnStatus !== "settled" && turnStatus !== "complete");

      // Detect extension / Desktop Commander tool call cards
      const toolCalls: string[] = [];
      const toolNodes = latest.querySelectorAll(
        'extension-chip, tool-call, [data-test-id*="tool"], [data-test-id*="extension"], mat-expansion-panel-header'
      );
      toolNodes.forEach((n) => {
        const t = (n.textContent || "").replace(/\s+/g, " ").trim();
        if (t && t.length <= 200 && !toolCalls.includes(t)) {
          toolCalls.push(t);
        }
      });

      // Extract clean markdown from message-content / .markdown or React/StyleX model-response
      const contentRoot =
        latest.querySelector("message-content .markdown") ||
        latest.querySelector("message-content") ||
        latest.querySelector(".model-response-text") ||
        latest.querySelector("[data-model-response-turn-id]") ||
        latest;

      function nodeToMarkdown(node: Node): string {
        if (node.nodeType === Node.TEXT_NODE) {
          return node.textContent || "";
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
          return "";
        }
        const el = node as HTMLElement;
        const tag = el.tagName.toLowerCase();

        // Skip UI chrome buttons / icons / copy labels / action bars
        if (
          tag === "button" ||
          tag === "mat-icon" ||
          tag === "svg" ||
          el.getAttribute("role") === "toolbar" ||
          el.classList.contains("code-block-decoration") ||
          el.classList.contains("response-footer") ||
          el.getAttribute("aria-hidden") === "true"
        ) {
          return "";
        }

        // Code block (<pre> or <code-block>)
        if (tag === "code-block" || (tag === "pre" && !el.closest("code-block"))) {
          const codeEl = el.querySelector("code") || el;
          const langLabel =
            el.querySelector(".code-block-decoration span")?.textContent?.trim() ||
            Array.from(codeEl.classList)
              .find((c) => c.startsWith("language-"))
              ?.replace("language-", "") ||
            "";
          const codeText = codeEl.textContent || "";
          return `\n\`\`\`${langLabel}\n${codeText.replace(/\n$/, "")}\n\`\`\`\n`;
        }

        if (tag === "code" && !el.closest("pre")) {
          return `\`${el.textContent || ""}\``;
        }

        if (tag === "br") return "\n";
        if (tag === "hr") return "\n---\n";

        const children = Array.from(el.childNodes).map(nodeToMarkdown).join("");

        if (/^h[1-6]$/.test(tag)) {
          const level = parseInt(tag[1], 10);
          return `\n${"#".repeat(level)} ${children.trim()}\n`;
        }
        if (tag === "p") return `\n${children.trim()}\n`;
        if (tag === "li") return `- ${children.trim()}\n`;
        if (tag === "ul" || tag === "ol") return `\n${children}\n`;
        if (tag === "strong" || tag === "b") return `**${children}**`;
        if (tag === "em" || tag === "i") return `*${children}*`;
        if (tag === "a") {
          const href = el.getAttribute("href");
          return href ? `[${children}](${href})` : children;
        }
        if (tag === "blockquote") {
          return `\n> ${children.trim().replace(/\n/g, "\n> ")}\n`;
        }
        return children;
      }

      const md = nodeToMarkdown(contentRoot)
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      return {
        count,
        text: md,
        isLoading: hasProgress,
        turnStatus,
        toolCalls,
      };
    });
  }

  private async isGenerating(page: Page): Promise<boolean> {
    const stopBtn = await this.findFirstVisible(page, STOP_BUTTON_SELECTORS);
    return stopBtn !== null;
  }

  async ask(options: GeminiAskOptions): Promise<GeminiAskResult> {
    return this.mutex.runExclusive(async () => {
      const startedAt = Date.now();
      const page = await this.browser.ensurePage(true);

      if (options.conversationUrl) {
        const targetUrl = normalizeConversationUrl(options.conversationUrl, this.config.baseUrl);
        if (page.url() !== targetUrl) {
          await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
          await page.waitForTimeout(800);
        }
      } else if (options.newChat) {
        await page.goto(this.config.baseUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
        await page.waitForTimeout(800);
      }

      const auth = await this.checkAuthenticated(page);
      if (!auth.authenticated) {
        throw new Error(auth.note || "Not authenticated to Gemini Web.");
      }

      let activeModel = await this.readActiveModelText(page);
      if (options.model) {
        activeModel = await this.selectModelOnPage(page, options.model);
      }

      const input = await this.findPromptInput(page, 8000);
      if (!input) {
        throw new Error("Could not find Gemini prompt input box.");
      }

      // Clear any leftover draft
      await input.click();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(100);

      // Snapshot previous response count
      const before = await this.extractLatestResponse(page);
      const beforeCount = before.count;

      // Optional @Desktop Commander (or custom app) mention
      const useDC = options.useDesktopCommander ?? true;
      const appName =
        options.appMention?.trim() || (useDC ? this.config.defaultAppMention : "");
      let mentionStatus: "none" | "selected_from_menu" | "typed_plain" = "none";

      if (appName) {
        mentionStatus = await this.insertAppMention(page, input, appName);
      }

      // Insert prompt body (keep caret right after @App chip if one was inserted)
      await this.insertMultilinePrompt(page, input, options.prompt, Boolean(appName));
      await page.waitForTimeout(200);

      // Submit
      const sendBtn = await this.findFirstVisible(page, SEND_BUTTON_SELECTORS);
      if (sendBtn) {
        await sendBtn.click();
      } else {
        await page.keyboard.press("Enter");
      }

      // Wait for generation + any Desktop Commander tool call cycles to complete
      const timeoutMs = options.timeoutMs ?? this.config.defaultTimeoutMs;
      const stableMs = options.stableMs ?? this.config.stableMs;
      const deadline = Date.now() + timeoutMs;

      let seenNewResponse = false;
      let lastText = "";
      let lastChangeAt = Date.now();
      let latestToolCalls: string[] = [];
      let timedOut = false;

      // Give Gemini a moment to start generating
      await page.waitForTimeout(1000);

      while (Date.now() < deadline) {
        const generating = await this.isGenerating(page);
        const snap = await this.extractLatestResponse(page);

        if (snap.count > beforeCount) {
          seenNewResponse = true;
        }

        if (seenNewResponse) {
          latestToolCalls = snap.toolCalls;
          if (snap.text !== lastText) {
            lastText = snap.text;
            lastChangeAt = Date.now();
          }

          if (generating || snap.isLoading) {
            // Still streaming or running Desktop Commander tools
            lastChangeAt = Date.now();
          } else if (snap.text.length > 0 && Date.now() - lastChangeAt >= stableMs) {
            break;
          }
        }

        await page.waitForTimeout(450);
      }

      if (Date.now() >= deadline) {
        timedOut = true;
      }

      const finalSnap = await this.extractLatestResponse(page);
      const finalUrl = page.url();
      activeModel = (await this.readActiveModelText(page)) || activeModel;

      return {
        response: finalSnap.text || lastText,
        conversationUrl: finalUrl,
        conversationId: extractConversationId(finalUrl),
        activeModel,
        ...(options.model ? { requestedModel: options.model } : {}),
        ...(appName ? { mentionApp: appName } : {}),
        mentionStatus,
        toolCallsDetected: finalSnap.toolCalls.length > 0 ? finalSnap.toolCalls : latestToolCalls,
        elapsedMs: Date.now() - startedAt,
        timedOut,
      };
    });
  }

  /**
   * Non-blocking start for long-running prompts (e.g. Carbon + @Desktop Commander)
   * so MCP clients with 60s-180s tool timeouts never time out.
   */
  async startAsk(options: GeminiAskOptions): Promise<{
    jobId: string;
    status: "running";
    conversationUrl: string;
    conversationId: string | null;
    activeModel: string | null;
    mentionStatus: "none" | "selected_from_menu" | "typed_plain";
  }> {
    const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const startedAt = Date.now();
    const timeoutMs = options.timeoutMs ?? 600_000; // 10 min default for async jobs
    const stableMs = options.stableMs ?? this.config.stableMs;

    // Acquire mutex for the send phase, then monitor completion until settled
    let resolveStarted!: (meta: {
      conversationUrl: string;
      conversationId: string | null;
      activeModel: string | null;
      mentionApp?: string;
      mentionStatus: "none" | "selected_from_menu" | "typed_plain";
    }) => void;
    let rejectStarted!: (err: unknown) => void;
    const startedPromise = new Promise<{
      conversationUrl: string;
      conversationId: string | null;
      activeModel: string | null;
      mentionApp?: string;
      mentionStatus: "none" | "selected_from_menu" | "typed_plain";
    }>((res, rej) => {
      resolveStarted = res;
      rejectStarted = rej;
    });

    const job: GeminiAsyncJob = {
      jobId,
      status: "running",
      startedAt,
      conversationUrl: this.config.baseUrl,
      conversationId: null,
      activeModel: null,
      requestedModel: options.model,
      mentionStatus: "none",
      donePromise: Promise.resolve(),
    };
    this.jobs.set(jobId, job);

    job.donePromise = this.mutex.runExclusive(async () => {
      try {
        const page = await this.browser.ensurePage(true);

        if (options.conversationUrl) {
          const targetUrl = normalizeConversationUrl(options.conversationUrl, this.config.baseUrl);
          if (page.url() !== targetUrl) {
            await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
            await page.waitForTimeout(800);
          }
        } else if (options.newChat) {
          await page.goto(this.config.baseUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
          await page.waitForTimeout(800);
        }

        const auth = await this.checkAuthenticated(page);
        if (!auth.authenticated) {
          throw new Error(auth.note || "Not authenticated to Gemini Web.");
        }

        let activeModel = await this.readActiveModelText(page);
        if (options.model) {
          activeModel = await this.selectModelOnPage(page, options.model);
        }

        const input = await this.findPromptInput(page, 8000);
        if (!input) {
          throw new Error("Could not find Gemini prompt input box.");
        }

        await input.click();
        await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
        await page.keyboard.press("Backspace");
        await page.waitForTimeout(100);

        const before = await this.extractLatestResponse(page);
        const beforeCount = before.count;

        const useDC = options.useDesktopCommander ?? true;
        const appName =
          options.appMention?.trim() || (useDC ? this.config.defaultAppMention : "");
        let mentionStatus: "none" | "selected_from_menu" | "typed_plain" = "none";

        if (appName) {
          mentionStatus = await this.insertAppMention(page, input, appName);
        }

        await this.insertMultilinePrompt(page, input, options.prompt, Boolean(appName));
        await page.waitForTimeout(200);

        const sendBtn = await this.findFirstVisible(page, SEND_BUTTON_SELECTORS);
        if (sendBtn) {
          await sendBtn.click();
        } else {
          await page.keyboard.press("Enter");
        }

        await page.waitForTimeout(1000);
        const initialUrl = page.url();
        job.conversationUrl = initialUrl;
        job.conversationId = extractConversationId(initialUrl);
        job.activeModel = activeModel;
        job.mentionApp = appName || undefined;
        job.mentionStatus = mentionStatus;

        // Release caller immediately after submission!
        resolveStarted({
          conversationUrl: initialUrl,
          conversationId: job.conversationId,
          activeModel,
          mentionApp: job.mentionApp,
          mentionStatus,
        });

        // Background wait loop inside mutex until settled or timeout
        const deadline = Date.now() + timeoutMs;
        let seenNewResponse = false;
        let lastText = "";
        let lastChangeAt = Date.now();
        let latestToolCalls: string[] = [];
        let timedOut = false;

        while (Date.now() < deadline) {
          const generating = await this.isGenerating(page);
          const snap = await this.extractLatestResponse(page);

          if (snap.count > beforeCount) {
            seenNewResponse = true;
          }

          if (seenNewResponse) {
            latestToolCalls = snap.toolCalls;
            if (snap.text !== lastText) {
              lastText = snap.text;
              lastChangeAt = Date.now();
            }

            if (generating || snap.isLoading) {
              lastChangeAt = Date.now();
            } else if (snap.text.length > 0 && Date.now() - lastChangeAt >= stableMs) {
              break;
            }
          }

          const curUrl = page.url();
          if (curUrl.includes("/app/")) {
            job.conversationUrl = curUrl;
            job.conversationId = extractConversationId(curUrl);
          }

          await page.waitForTimeout(500);
        }

        if (Date.now() >= deadline) {
          timedOut = true;
        }

        const finalSnap = await this.extractLatestResponse(page);
        const finalUrl = page.url();
        activeModel = (await this.readActiveModelText(page)) || activeModel;

        job.conversationUrl = finalUrl;
        job.conversationId = extractConversationId(finalUrl);
        job.activeModel = activeModel;
        job.status = "completed";
        job.result = {
          response: finalSnap.text || lastText,
          conversationUrl: finalUrl,
          conversationId: job.conversationId,
          activeModel,
          ...(options.model ? { requestedModel: options.model } : {}),
          ...(appName ? { mentionApp: appName } : {}),
          mentionStatus,
          toolCallsDetected: finalSnap.toolCalls.length > 0 ? finalSnap.toolCalls : latestToolCalls,
          elapsedMs: Date.now() - startedAt,
          timedOut,
        };
      } catch (err) {
        job.status = "error";
        job.error = err instanceof Error ? err.message : String(err);
        rejectStarted(err);
      }
    });

    const meta = await startedPromise;
    return {
      jobId,
      status: "running",
      conversationUrl: meta.conversationUrl,
      conversationId: meta.conversationId,
      activeModel: meta.activeModel,
      mentionStatus: meta.mentionStatus,
    };
  }

  async pollAsk(jobId: string, waitMs = 25_000): Promise<{
    jobId: string;
    status: "running" | "completed" | "error";
    elapsedMs: number;
    conversationUrl: string;
    conversationId: string | null;
    activeModel: string | null;
    result?: GeminiAskResult;
    error?: string;
  }> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown jobId: ${jobId}`);
    }

    if (job.status === "running" && waitMs > 0) {
      const clampedWait = Math.min(Math.max(waitMs, 0), 55_000);
      await Promise.race([
        job.donePromise,
        new Promise<void>((resolve) => setTimeout(resolve, clampedWait)),
      ]);
    }

    return {
      jobId: job.jobId,
      status: job.status,
      elapsedMs: Date.now() - job.startedAt,
      conversationUrl: job.conversationUrl,
      conversationId: job.conversationId,
      activeModel: job.activeModel,
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  async newChat(): Promise<{ url: string; activeModel: string | null }> {
    return this.mutex.runExclusive(async () => {
      const page = await this.browser.ensurePage(true);
      await page.goto(this.config.baseUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await this.findPromptInput(page, 8000);
      return {
        url: page.url(),
        activeModel: await this.readActiveModelText(page),
      };
    });
  }

  async listChats(limit = 20): Promise<GeminiChatSummary[]> {
    return this.mutex.runExclusive(async () => {
      const page = await this.browser.ensurePage(true);
      await page.waitForTimeout(500);

      const chats = await page.evaluate((maxItems: number) => {
        const links = Array.from(document.querySelectorAll('a[href*="/app/"]'));
        const seen = new Set<string>();
        const results: Array<{ id: string; title: string; url: string }> = [];

        for (const a of links) {
          const href = (a as HTMLAnchorElement).href || "";
          const match = href.match(/\/app\/([a-zA-Z0-9_-]+)/);
          if (!match) continue;
          const id = match[1];
          if (seen.has(id)) continue;
          seen.add(id);

          const title = (a.textContent || "").replace(/\s+/g, " ").trim() || "(Untitled)";
          results.push({ id, title, url: href });
          if (results.length >= maxItems) break;
        }
        return results;
      }, Math.max(1, Math.min(limit, 100)));

      return chats;
    });
  }

  async openChat(urlOrId: string): Promise<{ url: string; conversationId: string | null; activeModel: string | null }> {
    return this.mutex.runExclusive(async () => {
      const page = await this.browser.ensurePage(true);
      const targetUrl = normalizeConversationUrl(urlOrId, this.config.baseUrl);
      await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await this.findPromptInput(page, 8000);
      const currentUrl = page.url();
      return {
        url: currentUrl,
        conversationId: extractConversationId(currentUrl),
        activeModel: await this.readActiveModelText(page),
      };
    });
  }

  async getHistory(): Promise<{
    url: string;
    conversationId: string | null;
    turns: GeminiHistoryTurn[];
  }> {
    return this.mutex.runExclusive(async () => {
      const page = await this.browser.ensurePage(true);
      await page.waitForTimeout(300);

      const turns = await page.evaluate(() => {
        const nodes = Array.from(
          document.querySelectorAll(
            '[data-test-id="user-query"], [data-test-id="model-response"], user-query, model-response'
          )
        );
        const out: Array<{ role: "user" | "model"; text: string }> = [];
        for (const node of nodes) {
          const tag = node.tagName.toLowerCase();
          const tid = node.getAttribute("data-test-id") || "";
          const role = tag === "user-query" || tid === "user-query" ? "user" : "model";
          const text = (node.textContent || "").replace(/\s+\n/g, "\n").trim();
          if (text) {
            out.push({ role, text });
          }
        }
        return out;
      });

      const url = page.url();
      return {
        url,
        conversationId: extractConversationId(url),
        turns,
      };
    });
  }

  async captureScreenshot(fileName?: string): Promise<{ path: string; url: string }> {
    return this.mutex.runExclusive(async () => {
      const page = await this.browser.ensurePage(true);
      fs.mkdirSync(this.config.screenshotDir, { recursive: true });
      const safeName =
        (fileName || `gemini-${Date.now()}.png`).replace(/[^a-zA-Z0-9._-]/g, "_");
      const finalName = safeName.endsWith(".png") ? safeName : `${safeName}.png`;
      const outPath = path.join(this.config.screenshotDir, finalName);
      await page.screenshot({ path: outPath, fullPage: false });
      return { path: outPath, url: page.url() };
    });
  }
}
