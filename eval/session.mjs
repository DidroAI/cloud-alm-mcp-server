import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const client = new Client({ name: "eval-session", version: "1" });
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function reply(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch (error) {
    return { ok: false, kind: "input", error: error.message };
  }

  try {
    if (request?.op === "list") {
      const tools = [];
      let cursor;
      do {
        const page = await client.listTools({ cursor });
        for (const { name, description, inputSchema } of page.tools) {
          tools.push({ name, description, inputSchema });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return { ok: true, instructions: client.getInstructions(), tools };
    }

    if (typeof request?.tool !== "string" || !request.tool ||
        (request.args !== undefined && (!request.args || typeof request.args !== "object" || Array.isArray(request.args)))) {
      return { ok: false, kind: "input", error: 'Expected {"op":"list"} or {"tool":"name","args":{...}}.' };
    }
    const result = await client.callTool({ name: request.tool, arguments: request.args ?? {} });
    const text = result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
    if (result.isError) return { ok: false, kind: "mcp", error: text || "Tool reported an error.", structuredContent: result.structuredContent };
    return { ok: true, text, structuredContent: result.structuredContent };
  } catch (error) {
    return { ok: false, kind: "mcp", error: error.message, code: error.code };
  }
}

try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "demo"], env: {} }));
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  for await (const line of lines) {
    if (line.trim()) console.log(JSON.stringify(await reply(line)));
  }
} finally {
  await client.close();
}
