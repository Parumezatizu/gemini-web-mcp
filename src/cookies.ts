import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Cookie } from "playwright";

type PlaywrightCookieInput = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
};

function normalizeSameSite(raw: unknown): "Strict" | "Lax" | "None" | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "strict") return "Strict";
  if (lower === "lax") return "Lax";
  if (lower === "none" || lower === "no_restriction") return "None";
  return undefined;
}

function normalizeCookieObject(raw: Record<string, unknown>): PlaywrightCookieInput | null {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const value = typeof raw.value === "string" ? raw.value : "";
  if (!name) return null;

  const domain =
    typeof raw.domain === "string" && raw.domain.trim()
      ? raw.domain.trim()
      : ".google.com";
  const cookiePath =
    typeof raw.path === "string" && raw.path.trim() ? raw.path.trim() : "/";

  let expires: number | undefined;
  const rawExp = raw.expires ?? raw.expirationDate;
  if (typeof rawExp === "number" && Number.isFinite(rawExp) && rawExp > 0) {
    expires = Math.floor(rawExp);
  }

  const sameSite = normalizeSameSite(raw.sameSite);
  const secure =
    typeof raw.secure === "boolean"
      ? raw.secure
      : name.startsWith("__Secure-") || name.startsWith("__Host-") || sameSite === "None";

  return {
    name,
    value,
    domain,
    path: cookiePath,
    ...(expires !== undefined ? { expires } : {}),
    httpOnly: typeof raw.httpOnly === "boolean" ? raw.httpOnly : false,
    secure,
    ...(sameSite ? { sameSite } : {}),
  };
}

function parseNetscapeCookies(text: string): PlaywrightCookieInput[] {
  const cookies: PlaywrightCookieInput[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const [domain, _flag, cookiePath, secureStr, expiryStr, name, ...valueParts] = parts;
    const value = valueParts.join("\t");
    const expiryNum = Number(expiryStr);
    cookies.push({
      name,
      value,
      domain: domain || ".google.com",
      path: cookiePath || "/",
      ...(Number.isFinite(expiryNum) && expiryNum > 0 ? { expires: Math.floor(expiryNum) } : {}),
      secure: secureStr.toUpperCase() === "TRUE",
      httpOnly: false,
    });
  }
  return cookies;
}

function parseCookieHeaderString(headerValue: string): PlaywrightCookieInput[] {
  const cookies: PlaywrightCookieInput[] = [];
  // Persist imported header cookies across browser restarts (180 days)
  const defaultExpires = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 180;
  for (const part of headerValue.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (!name) continue;
    const isSecure = name.startsWith("__Secure-") || name.startsWith("__Host-");
    cookies.push({
      name,
      value,
      domain: ".google.com",
      path: "/",
      expires: defaultExpires,
      secure: true,
      httpOnly: isSecure,
      sameSite: "None",
    });
  }
  return cookies;
}

function extractCookieHeaderFromCurlOrRaw(rawText: string): string | null {
  // 1. Copy as cURL (bash / cmd / PowerShell): -b '...' / -H 'cookie: ...' / -H "Cookie: ..."
  const curlFlagPatterns = [
    /(?:-b|--cookie)\s+'([^']+)'/i,
    /(?:-b|--cookie)\s+"([^"]+)"/i,
    /-H\s+'cookie:\s*([^']+)'/i,
    /-H\s+"cookie:\s*([^"]+)"/i,
    /-H\s+\^"cookie:\s*([^\^"]+)\^"/i,
    /"cookie":\s*"([^"]+)"/i,
  ];
  for (const re of curlFlagPatterns) {
    const m = rawText.match(re);
    if (m && m[1]) {
      return m[1].replace(/\^/g, "").trim();
    }
  }

  // 2. Raw "Cookie: a=b; c=d" line (e.g. copied from DevTools Request Headers)
  const headerLineMatch = rawText.match(/^cookie:\s*(.+)$/im);
  if (headerLineMatch && headerLineMatch[1]) {
    return headerLineMatch[1].trim();
  }

  // 3. Bare "a=b; c=d" cookie string containing known Google cookies
  if (
    rawText.includes("=") &&
    rawText.includes(";") &&
    /(?:__Secure-1PSID|SAPISID|SID|NID)=/.test(rawText)
  ) {
    return rawText.trim();
  }

  return null;
}

export function parseCookiesInput(input: {
  filePath?: string;
  cookiesJson?: string;
  curlOrCookieHeader?: string;
  secure1psid?: string;
  secure1psidts?: string;
  secure1psidcc?: string;
}): PlaywrightCookieInput[] {
  // 0. Direct cURL or Cookie header input
  if (input.curlOrCookieHeader?.trim()) {
    const extracted = extractCookieHeaderFromCurlOrRaw(input.curlOrCookieHeader.trim());
    if (extracted) {
      const parsed = parseCookieHeaderString(extracted);
      if (parsed.length > 0) return parsed;
    }
    throw new Error(
      "Could not find a Cookie header in the provided cURL / header text. In DevTools Network tab, right-click the `app` request on gemini.google.com -> Copy -> Copy as cURL (bash)."
    );
  }

  // 1. Shorthand key cookies
  if (input.secure1psid) {
    const quick: PlaywrightCookieInput[] = [
      {
        name: "__Secure-1PSID",
        value: input.secure1psid.trim(),
        domain: ".google.com",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "None",
      },
    ];
    if (input.secure1psidts) {
      quick.push({
        name: "__Secure-1PSIDTS",
        value: input.secure1psidts.trim(),
        domain: ".google.com",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "None",
      });
    }
    if (input.secure1psidcc) {
      quick.push({
        name: "__Secure-1PSIDCC",
        value: input.secure1psidcc.trim(),
        domain: ".google.com",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "None",
      });
    }
    return quick;
  }

  let rawText = input.cookiesJson?.trim() ?? "";
  if (input.filePath) {
    const expanded = input.filePath.startsWith("~/")
      ? path.join(os.homedir(), input.filePath.slice(2))
      : input.filePath;
    if (!fs.existsSync(expanded)) {
      throw new Error(`Cookie file not found: ${expanded}`);
    }
    rawText = fs.readFileSync(expanded, "utf8").trim();
  }

  if (!rawText) {
    throw new Error(
      "Provide one of: filePath, cookiesJson, or secure1psid (+ optional secure1psidts)."
    );
  }

  // Try JSON first
  if (rawText.startsWith("{") || rawText.startsWith("[")) {
    const parsed: unknown = JSON.parse(rawText);

    // Array of cookie objects (Cookie-Editor / EditThisCookie / Playwright)
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
        .map(normalizeCookieObject)
        .filter((c): c is PlaywrightCookieInput => c !== null);
    }

    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      // Playwright storageState format: { cookies: [...], origins: [...] }
      if (Array.isArray(obj.cookies)) {
        return obj.cookies
          .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
          .map(normalizeCookieObject)
          .filter((c): c is PlaywrightCookieInput => c !== null);
      }

      // Key-value map: { "__Secure-1PSID": "...", ... }
      const kvCookies: PlaywrightCookieInput[] = [];
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === "string" && k.trim()) {
          kvCookies.push({
            name: k.trim(),
            value: v,
            domain: ".google.com",
            path: "/",
            secure: k.startsWith("__Secure-") || k.startsWith("__Host-"),
            httpOnly: false,
          });
        }
      }
      if (kvCookies.length > 0) return kvCookies;
    }

    throw new Error("Unsupported JSON cookie format.");
  }

  // Fallback 1: cURL command or raw Cookie header inside cookiesJson / filePath
  const extractedCookieHeader = extractCookieHeaderFromCurlOrRaw(rawText);
  if (extractedCookieHeader) {
    const fromHeader = parseCookieHeaderString(extractedCookieHeader);
    if (fromHeader.length > 0) return fromHeader;
  }

  // Fallback 2: Netscape cookies.txt
  const netscape = parseNetscapeCookies(rawText);
  if (netscape.length > 0) return netscape;

  throw new Error(
    "Could not parse cookies. Supported formats: Copy as cURL, raw Cookie header, Playwright storageState JSON, Cookie-Editor JSON array, Netscape cookies.txt, or key-value JSON."
  );
}

export function filterGoogleCookies(cookies: PlaywrightCookieInput[]): PlaywrightCookieInput[] {
  const google = cookies.filter((c) => {
    const d = c.domain.toLowerCase();
    return (
      d.includes("google.com") ||
      d.includes("googleapis.com") ||
      d.includes("gstatic.com") ||
      d.includes("googleusercontent.com")
    );
  });
  return google.length > 0 ? google : cookies;
}

export type NormalizedCookie = PlaywrightCookieInput & Partial<Cookie>;
