import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface GeminiMcpConfig {
  cdpUrl?: string;
  userDataDir: string;
  screenshotDir: string;
  chromePath?: string;
  headless: boolean;
  baseUrl: string;
  defaultAppMention: string;
  locale: string;
  defaultTimeoutMs: number;
  stableMs: number;
}

function expandHome(p: string): string {
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function getDefaultConfigRoot(): string {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "gemini-web-mcp");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "gemini-web-mcp");
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdgConfig, "gemini-web-mcp");
}

function getPlaywrightCacheDir(): string {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== "0") {
    return expandHome(process.env.PLAYWRIGHT_BROWSERS_PATH);
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "ms-playwright");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  }
  return path.join(os.homedir(), ".cache", "ms-playwright");
}

export function detectChromiumExecutable(): string | undefined {
  const candidates: string[] = [];

  if (process.env.GEMINI_CHROME_PATH) {
    candidates.push(expandHome(process.env.GEMINI_CHROME_PATH));
  }

  // OS-specific standard Chrome / Chromium / Edge locations
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const progFiles = process.env["ProgramFiles"] || "C:\\Program Files";
    const progFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    candidates.push(
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(progFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(progFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(progFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(progFilesX86, "Microsoft", "Edge", "Application", "msedge.exe")
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/brave-browser",
      "/usr/bin/microsoft-edge"
    );
  }

  // Playwright cached browsers (cross-platform)
  const pwCacheDir = getPlaywrightCacheDir();
  if (fs.existsSync(pwCacheDir)) {
    try {
      const entries = fs
        .readdirSync(pwCacheDir)
        .filter((d) => /^chromium-\d+$/.test(d))
        .sort((a, b) => {
          const numA = parseInt(a.split("-")[1] ?? "0", 10);
          const numB = parseInt(b.split("-")[1] ?? "0", 10);
          return numB - numA;
        });

      for (const entry of entries) {
        if (process.platform === "win32") {
          candidates.push(
            path.join(pwCacheDir, entry, "chrome-win64", "chrome.exe"),
            path.join(pwCacheDir, entry, "chrome-win", "chrome.exe")
          );
        } else if (process.platform === "darwin") {
          candidates.push(
            path.join(pwCacheDir, entry, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
            path.join(pwCacheDir, entry, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium")
          );
        } else {
          candidates.push(
            path.join(pwCacheDir, entry, "chrome-linux64", "chrome"),
            path.join(pwCacheDir, entry, "chrome-linux", "chrome")
          );
        }
      }
    } catch {
      // Ignore cache read errors
    }
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore permission errors
    }
  }

  return undefined;
}

export function loadConfig(): GeminiMcpConfig {
  const configRoot = getDefaultConfigRoot();
  const cdpUrl = process.env.GEMINI_CDP_URL?.trim() || undefined;
  const userDataDir = expandHome(
    process.env.GEMINI_USER_DATA_DIR?.trim() || path.join(configRoot, "profile")
  );
  const screenshotDir = expandHome(
    process.env.GEMINI_SCREENSHOT_DIR?.trim() || path.join(configRoot, "screenshots")
  );

  const headlessEnv = process.env.GEMINI_HEADLESS?.trim().toLowerCase();
  const headless = headlessEnv !== "false" && headlessEnv !== "0";

  const timeoutRaw = Number(process.env.GEMINI_TIMEOUT_MS);
  const stableRaw = Number(process.env.GEMINI_STABLE_MS);

  return {
    cdpUrl,
    userDataDir,
    screenshotDir,
    chromePath: detectChromiumExecutable(),
    headless,
    baseUrl: process.env.GEMINI_BASE_URL?.trim() || "https://gemini.google.com/app",
    defaultAppMention: process.env.GEMINI_DEFAULT_APP?.trim() || "Desktop Commander",
    locale: process.env.GEMINI_LOCALE?.trim() || "ja-JP",
    defaultTimeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw >= 5000 ? timeoutRaw : 180_000,
    stableMs: Number.isFinite(stableRaw) && stableRaw >= 500 ? stableRaw : 2_500,
  };
}
