import assert from "node:assert/strict";
import test from "node:test";
import { filterGoogleCookies, parseCookiesInput } from "../cookies.js";
import { detectChromiumExecutable, loadConfig } from "../config.js";

test("parseCookiesInput handles Cookie-Editor JSON array", () => {
  const json = JSON.stringify([
    {
      name: "__Secure-1PSID",
      value: "test-psid",
      domain: ".google.com",
      path: "/",
      expirationDate: 1900000000.5,
      sameSite: "no_restriction",
      secure: true,
      httpOnly: true,
    },
    {
      name: "other",
      value: "ignore-me",
      domain: ".example.com",
      path: "/",
    },
  ]);

  const parsed = parseCookiesInput({ cookiesJson: json });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].sameSite, "None");
  assert.equal(parsed[0].expires, 1900000000);

  const filtered = filterGoogleCookies(parsed);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].name, "__Secure-1PSID");
});

test("parseCookiesInput handles Playwright storageState JSON", () => {
  const json = JSON.stringify({
    cookies: [
      { name: "__Secure-1PSIDTS", value: "ts-val", domain: ".google.com", path: "/", sameSite: "Lax" },
    ],
    origins: [],
  });
  const parsed = parseCookiesInput({ cookiesJson: json });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, "__Secure-1PSIDTS");
  assert.equal(parsed[0].sameSite, "Lax");
  assert.equal(parsed[0].secure, true);
});

test("parseCookiesInput handles shorthand secure1psid + secure1psidts", () => {
  const parsed = parseCookiesInput({
    secure1psid: "psid-1",
    secure1psidts: "psidts-2",
  });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].name, "__Secure-1PSID");
  assert.equal(parsed[1].name, "__Secure-1PSIDTS");
  assert.equal(parsed[0].domain, ".google.com");
});

test("parseCookiesInput handles Netscape cookies.txt", () => {
  const netscape = [
    "# Netscape HTTP Cookie File",
    ".google.com\tTRUE\t/\tTRUE\t1900000000\t__Secure-1PSID\tnetscape-val",
  ].join("\n");
  const parsed = parseCookiesInput({ cookiesJson: netscape });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, "__Secure-1PSID");
  assert.equal(parsed[0].value, "netscape-val");
  assert.equal(parsed[0].secure, true);
});

test("parseCookiesInput handles DevTools Copy as cURL (bash -b and -H cookie)", () => {
  const curlB = `curl 'https://gemini.google.com/app' \\\n  -H 'accept: text/html' \\\n  -b 'SID=abc123; __Secure-1PSID=psid_val; __Secure-1PSIDTS=ts_val'`;
  const parsedB = parseCookiesInput({ curlOrCookieHeader: curlB });
  assert.equal(parsedB.length, 3);
  assert.equal(parsedB[1].name, "__Secure-1PSID");
  assert.equal(parsedB[1].value, "psid_val");
  assert.equal(parsedB[1].httpOnly, true);

  const curlH = `curl 'https://gemini.google.com/app' -H 'cookie: SAPISID=sapi; __Secure-1PSID=psid2'`;
  const parsedH = parseCookiesInput({ curlOrCookieHeader: curlH });
  assert.equal(parsedH.length, 2);
  assert.equal(parsedH[0].name, "SAPISID");
  assert.equal(parsedH[1].value, "psid2");
});

test("parseCookiesInput handles raw Cookie header", () => {
  const raw = "Cookie: SID=s1; HSID=h1; __Secure-1PSID=p1";
  const parsed = parseCookiesInput({ curlOrCookieHeader: raw });
  assert.equal(parsed.length, 3);
  assert.equal(parsed[2].name, "__Secure-1PSID");
  assert.equal(parsed[2].value, "p1");
});

test("loadConfig returns sensible defaults and detects Chromium", () => {
  const cfg = loadConfig();
  assert.equal(cfg.baseUrl, "https://gemini.google.com/app");
  assert.equal(cfg.defaultAppMention, "Desktop Commander");
  assert.ok(cfg.defaultTimeoutMs >= 5000);
  const exe = detectChromiumExecutable();
  assert.ok(exe === undefined || typeof exe === "string");
});
