import fs from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { GeminiMcpConfig } from "./config.js";
import type { NormalizedCookie } from "./cookies.js";

export interface BrowserModeInfo {
  mode: "cdp" | "persistent";
  cdpUrl?: string;
  userDataDir?: string;
  executablePath?: string;
  headless: boolean;
  connected: boolean;
}

export class BrowserManager {
  private readonly config: GeminiMcpConfig;
  private cdpBrowser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private activeMode: "cdp" | "persistent";

  constructor(config: GeminiMcpConfig) {
    this.config = config;
    this.activeMode = config.cdpUrl ? "cdp" : "persistent";
  }

  getModeInfo(): BrowserModeInfo {
    const connected = Boolean(
      this.page && !this.page.isClosed() && this.context !== null
    );
    return {
      mode: this.activeMode,
      ...(this.config.cdpUrl ? { cdpUrl: this.config.cdpUrl } : {}),
      ...(this.activeMode === "persistent" ? { userDataDir: this.config.userDataDir } : {}),
      ...(this.config.chromePath ? { executablePath: this.config.chromePath } : {}),
      headless: this.activeMode === "cdp" ? false : this.config.headless,
      connected,
    };
  }

  async ensureContext(): Promise<BrowserContext> {
    if (this.context) {
      // Verify still alive
      try {
        this.context.pages();
        return this.context;
      } catch {
        this.context = null;
        this.page = null;
        this.cdpBrowser = null;
      }
    }

    if (this.config.cdpUrl) {
      this.activeMode = "cdp";
      const browser = await chromium.connectOverCDP(this.config.cdpUrl, {
        timeout: 15_000,
      });
      this.cdpBrowser = browser;
      browser.on("disconnected", () => {
        this.cdpBrowser = null;
        this.context = null;
        this.page = null;
      });

      const contexts = browser.contexts();
      if (contexts.length > 0) {
        this.context = contexts[0];
      } else {
        this.context = await browser.newContext({
          locale: this.config.locale,
          viewport: { width: 1440, height: 960 },
        });
      }
      return this.context;
    }

    // Persistent Playwright profile mode
    this.activeMode = "persistent";
    fs.mkdirSync(this.config.userDataDir, { recursive: true });

    const launchOptions: Parameters<typeof chromium.launchPersistentContext>[1] = {
      headless: this.config.headless,
      locale: this.config.locale,
      viewport: { width: 1440, height: 960 },
      args: [
        "--disable-blink-features=AutomationControlled",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-dev-shm-usage",
      ],
      ignoreDefaultArgs: ["--enable-automation"],
    };

    if (this.config.chromePath) {
      launchOptions.executablePath = this.config.chromePath;
    }

    const ctx = await chromium.launchPersistentContext(
      this.config.userDataDir,
      launchOptions
    );

    // Subtle anti-webdriver mask for Google auth stability
    await ctx.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", {
        get: () => undefined,
      });
    });

    ctx.on("close", () => {
      this.context = null;
      this.page = null;
    });

    this.context = ctx;
    return ctx;
  }

  async ensurePage(navigateIfBlank = true): Promise<Page> {
    const ctx = await this.ensureContext();

    if (this.page && !this.page.isClosed()) {
      return this.page;
    }

    // Look for an already-open Gemini tab first (especially useful in CDP mode)
    const pages = ctx.pages();
    const geminiPage = pages.find((p) => {
      try {
        return !p.isClosed() && p.url().includes("gemini.google.com");
      } catch {
        return false;
      }
    });

    if (geminiPage) {
      this.page = geminiPage;
      return geminiPage;
    }

    // Reuse an empty tab in persistent mode, or create a new tab in CDP mode
    if (this.activeMode === "persistent" && pages.length > 0 && !pages[0].isClosed()) {
      this.page = pages[0];
    } else {
      this.page = await ctx.newPage();
    }

    if (navigateIfBlank) {
      const url = this.page.url();
      if (!url || url === "about:blank" || !url.includes("gemini.google.com")) {
        await this.page.goto(this.config.baseUrl, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
      }
    }

    return this.page;
  }

  async importCookies(cookies: NormalizedCookie[]): Promise<number> {
    const ctx = await this.ensureContext();
    await ctx.clearCookies();
    await ctx.addCookies(cookies);
    const page = await this.ensurePage(false);
    await page.goto(this.config.baseUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    return cookies.length;
  }

  async close(): Promise<void> {
    if (this.activeMode === "cdp") {
      // Never kill the user's Chrome browser in CDP mode; only disconnect.
      if (this.cdpBrowser) {
        try {
          await this.cdpBrowser.close();
        } catch {
          // ignore
        }
      }
    } else if (this.context) {
      try {
        await this.context.close();
      } catch {
        // ignore
      }
    }
    this.cdpBrowser = null;
    this.context = null;
    this.page = null;
  }
}
