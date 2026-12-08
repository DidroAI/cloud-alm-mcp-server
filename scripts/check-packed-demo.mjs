import assert from "node:assert/strict";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

// Exercise the installed package in a clean client without any SAP credentials.
const cli = resolve(process.argv[2]);
const client = new Client({ name: "packed-demo-check", version: "1" });
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "demo"], env: {} }));
  const { tools } = await client.listTools();
  assert.ok(tools.every(tool => tool.annotations?.readOnlyHint));
  assert.ok(!tools.some(tool => tool.name === "calm_report_feedback"));
  const projects = await client.callTool({ name: "calm_projects", arguments: {} });
  assert.equal(projects.structuredContent?.projects?.[0]?.name, "Rollout Example");
  const list = await client.callTool({ name: "calm_list", arguments: { types: ["test_case"], limit: 2 } });
  assert.equal(list.structuredContent?.total, 4);
  assert.equal(list.structuredContent?.nextOffset, 2);
  const next = await client.callTool({ name: "calm_list", arguments: { types: ["test_case"], limit: 2, offset: list.structuredContent.nextOffset } });
  assert.equal(next.structuredContent?.nextOffset, null);
  const cases = [...list.structuredContent.items, ...next.structuredContent.items].filter(item => item.type === "manual test case");
  const ids = cases.map(item => item.id);
  assert.deepEqual(ids, ["8-1-1", "8-1-2", "8-1-3"]);
  const details = await client.callTool({ name: "calm_get", arguments: { ids } });
  assert.deepEqual(details.structuredContent?.errors, []);
  assert.deepEqual(
    details.structuredContent.items.map(({ id, title, priority, status }) => ({ id, title, priority, prepared: status === "prepared" })),
    cases.map(({ id, title, priority, prepared }) => ({ id, title, priority, prepared })),
  );
  assert.equal(details.structuredContent.items[1].steps[0].step, "Open the worklist");
  assert.match(details.content[0].text, /Tags: Wave 1/);
  assert.deepEqual(details.structuredContent.items[2].steps, []);
  console.log("Packed demo passed: MCP handshake, read-only tools, project, paginated test cases and manual case details.");
} finally {
  await client.close();
}
