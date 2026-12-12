import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: {
      ...process.env,
      GEMINI_HEADLESS: "true",
    },
  });

  const client = new Client({
    name: "gemini-web-mcp-smoke-test",
    version: "1.0.0",
  });

  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  console.log("Registered MCP tools:", names);

  const expected = [
    "gemini_ask",
    "gemini_ask_poll",
    "gemini_ask_start",
    "gemini_get_history",
    "gemini_import_cookies",
    "gemini_list_chats",
    "gemini_list_models",
    "gemini_new_chat",
    "gemini_open_chat",
    "gemini_screenshot",
    "gemini_select_model",
    "gemini_status",
  ];
  assert.deepEqual(names, expected, "MCP tool list should match expected tools");

  // Live browser launch smoke test via gemini_status
  const statusRes = await client.callTool({ name: "gemini_status", arguments: {} });
  const textContent = statusRes.content?.[0]?.text ?? "";
  console.log("gemini_status result:", textContent);
  assert.ok(!statusRes.isError, `gemini_status failed: ${textContent}`);
  const parsed = JSON.parse(textContent);
  assert.equal(parsed.browser.mode, "persistent");
  assert.equal(parsed.browser.connected, true);
  assert.ok(parsed.url.includes("google.com"), `Expected google.com URL, got: ${parsed.url}`);

  await client.close();
  console.log("ALL MCP SMOKE TESTS PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
