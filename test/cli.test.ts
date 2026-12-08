import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliCommand, clientSnippets, packageSpec, shellQuote } from "../src/cli/clients.js";
import { nodeCheck } from "../src/cli/checks.js";
import {
  configDir,
  keySource,
  loadServiceKey,
  redact,
  savedKeyPath,
} from "../src/cli/key.js";
import { type Io, runCommand, typedPath, version } from "../src/cli/main.js";
import { canAsk, type Choice, pasteReader, type Prompts, readSecret } from "../src/cli/prompts.js";
import { coverage, TOOL_SCOPES, tokenScopes } from "../src/cli/scopes.js";
import { TOOL_NAMES, WRITE_TOOL_NAMES } from "../src/server.js";
import { stdioServer } from "../src/stdio.js";
import { BASE_URL, projects } from "./fixtures.js";

const SECRET = "Sup3r-S3cret-Value";
const CLIENT_ID = "sb-calm-read!b1|calm-api!b2";
const KEY = {
  uaa: {
    url: "https://example.authentication.eu20.hana.ondemand.com",
    clientid: CLIENT_ID,
    clientsecret: SECRET,
  },
  endpoints: { Api: BASE_URL },
  extra: "kept",
};
const KEY_TEXT = JSON.stringify(KEY, null, 2);

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (scope: string[]) =>
  `${b64({ alg: "none" })}.${b64({ scope, exp: 0 })}.c2ln`;
const ALL_READ = [
  "projects", "tasks", "features", "documents", "testcases", "testplans",
  "processmanagement", "processhierarchy", "landscape", "lib", "analytics",
  "analytics.providers", "tests", "bsm",
].map((a) => `calm-api!b2.calm-api.${a}.read`);

type FakeOptions = { tokenStatus?: number; scope?: string[]; projectsStatus?: number };

function fakeFetch(options: FakeOptions = {}) {
  const token = jwt(options.scope ?? ALL_READ);
  const seen: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    seen.push(url.pathname);
    if (url.pathname === "/oauth/token")
      return options.tokenStatus
        ? new Response("{}", { status: options.tokenStatus })
        : Response.json({ access_token: token, expires_in: 3600 });
    if (url.pathname.endsWith("/calm-projects/v1/projects"))
      return options.projectsStatus
        ? Response.json({ message: "no" }, { status: options.projectsStatus })
        : Response.json(projects);
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fetcher, seen, token };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "calm-cli-"));
  // Doctor launches a real stdio child. Replace its SAP transport before loading the CLI.
  writeFileSync(join(dir, "fixture-stdio.mjs"), `
    import { fakeCloudAlm, TENANT } from ${JSON.stringify(new URL("./tenant.ts", import.meta.url).href)};
    const status = process.env.TEST_PROJECT_STATUS;
    const routes = { ...TENANT };
    if (status) routes["calm-projects/v1/projects"] = status === "empty" ? [] : new Response("{}", { status: Number(status) });
    globalThis.fetch = fakeCloudAlm(routes).fetch;
    await import(${JSON.stringify(new URL("../src/cli.ts", import.meta.url).href)});
  `);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function io(
  options: { env?: Record<string, string>; stdin?: string; fetch?: typeof fetch } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const value: Io = {
    env: { CALM_CONFIG_DIR: join(dir, "config"), ...options.env },
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    readStdin: async () => options.stdin ?? "",
    stdinIsTTY: false,
    platform: "linux",
    nodeVersion: "22.12.0",
    scriptPath: join(dir, "fixture-stdio.mjs"),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  };
  return { io: value, out, err, all: () => [...out, ...err].join("\n") };
}

function keyFile(text = KEY_TEXT) {
  const path = join(dir, "downloaded-key.json");
  writeFileSync(path, text);
  return path;
}

describe("init", () => {
  test("checks a key from a file, saves it mode 600 and prints client config", async () => {
    const { fetcher, token } = fakeFetch();
    const t = io({ fetch: fetcher });
    const code = await runCommand(t.io, ["init", keyFile()]);
    expect(code).toBe(0);
    const saved = savedKeyPath(t.io.env);
    expect(saved).toBe(join(dir, "config", "service-key.json"));
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(saved, "utf8"))).toEqual(KEY);
    const all = t.all();
    expect(all).toContain("✓ Scopes  11 of 11 tools usable, 10 with every part");
    expect(all).toContain("~ calm_analytics: parts need calm-api.defects.read");
    expect(all).toMatch(/projects answered \(\d+\)/);
    expect(all).toContain(`claude mcp add cloud-alm --scope user -e CALM_SERVICE_KEY=${saved} -- npx -y cloud-alm-mcp-server`);
    expect(all).toContain("[mcp_servers.cloud-alm]");
    expect(all).toContain("~/.cursor/mcp.json");
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(CLIENT_ID);
    expect(all).not.toContain(token);
  });

  test("reads a pasted key from stdin", async () => {
    const t = io({ fetch: fakeFetch().fetcher, stdin: KEY_TEXT });
    expect(await runCommand(t.io, ["init"])).toBe(0);
    expect(existsSync(savedKeyPath(t.io.env))).toBe(true);
  });

  test("accepts a key file saved with a UTF-8 byte order mark", async () => {
    const t = io({ fetch: fakeFetch().fetcher });
    expect(await runCommand(t.io, ["init", keyFile(`\uFEFF${KEY_TEXT}`)])).toBe(0);
    const saved = readFileSync(savedKeyPath(t.io.env), "utf8");
    expect(saved.charCodeAt(0)).toBe(0x7b);
    expect(JSON.parse(saved)).toEqual(KEY);
    const d = io({ fetch: fakeFetch().fetcher, env: { CALM_SERVICE_KEY: keyFile(`\uFEFF${KEY_TEXT}`) } });
    expect(await runCommand(d.io, ["doctor"])).toBe(0);
  });

  test("on Windows the saved line does not speak of a file mode", async () => {
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.platform = "win32";
    expect(await runCommand(t.io, ["init", keyFile()])).toBe(0);
    expect(t.all()).toContain(`Key saved at ${savedKeyPath(t.io.env)}.`);
    expect(t.all()).not.toContain("mode 600");
  });

  test("lists the tools a key lacks scopes for", async () => {
    const scope = ["x!b1.calm-api.projects.read", "x!b1.calm-api.landscape.read", "uaa.resource"];
    const t = io({ fetch: fakeFetch({ scope }).fetcher });
    expect(await runCommand(t.io, ["init", keyFile()])).toBe(0);
    const all = t.all();
    expect(all).toContain("! Scopes  6 of 11 tools usable, 3 with every part");
    expect(all).toContain("✗ calm_overview: needs calm-api.tasks.read");
    expect(all).toContain("~ calm_list: parts need calm-api.tasks.read");
    expect(all).toContain("~ calm_landscape: parts need calm-api.bsm.read");
  });

  test("a key the token endpoint refuses is not saved", async () => {
    const t = io({ fetch: fakeFetch({ tokenStatus: 401 }).fetcher });
    expect(await runCommand(t.io, ["init", keyFile()])).toBe(1);
    expect(existsSync(savedKeyPath(t.io.env))).toBe(false);
    expect(t.all()).toContain("refused the service key");
    expect(t.all()).not.toContain(SECRET);
  });

  test("text that is not JSON is refused without being echoed", async () => {
    const t = io({ stdin: `{"uaa": ${SECRET}` });
    expect(await runCommand(t.io, ["init", "-"])).toBe(1);
    expect(t.all()).toContain("not valid JSON");
    expect(t.all()).not.toContain(SECRET);
  });

  test("JSON without the key's parts is refused", async () => {
    const t = io({ stdin: JSON.stringify({ uaa: { clientsecret: SECRET } }) });
    expect(await runCommand(t.io, ["init"])).toBe(1);
    expect(t.all()).toContain("needs uaa.url");
    expect(t.all()).not.toContain(SECRET);
  });

  test("a different saved key is kept unless --force", async () => {
    const t = io({ fetch: fakeFetch().fetcher });
    expect(await runCommand(t.io, ["init", keyFile()])).toBe(0);
    const other = JSON.stringify({ ...KEY, extra: "other" });
    const again = io({ fetch: fakeFetch().fetcher });
    expect(await runCommand(again.io, ["init", keyFile(other)])).toBe(1);
    expect(again.all()).toContain("--force");
    const forced = io({ fetch: fakeFetch().fetcher });
    expect(await runCommand(forced.io, ["init", "--force", keyFile(other)])).toBe(0);
    expect(readFileSync(savedKeyPath(t.io.env), "utf8")).toContain('"other"');
  });

  test("--skip-check saves without contacting SAP", async () => {
    const { fetcher, seen } = fakeFetch();
    const t = io({ fetch: fetcher });
    expect(await runCommand(t.io, ["init", "--skip-check", keyFile()])).toBe(0);
    expect(seen).toEqual([]);
  });

  test("unknown options are usage errors", async () => {
    const t = io();
    expect(await runCommand(t.io, ["init", "--nope"])).toBe(2);
  });
});

describe("doctor", () => {
  test("without a key, says how to get one", async () => {
    const t = io();
    expect(await runCommand(t.io, ["doctor"])).toBe(1);
    expect(t.all()).toContain("run `npx -y cloud-alm-mcp-server setup`");
  });

  test("checks the saved key end to end", async () => {
    const setup = io({ fetch: fakeFetch().fetcher });
    await runCommand(setup.io, ["init", keyFile()]);
    const t = io({ fetch: fakeFetch().fetcher });
    expect(await runCommand(t.io, ["doctor"])).toBe(0);
    const all = t.all();
    expect(all).toContain("✓ Node    v22.12.0");
    expect(all).toContain(`✓ Key     ${savedKeyPath(t.io.env)}`);
    expect(all).toContain("✓ Token   issued, valid 60 min");
    expect(all).toContain("✓ MCP     local stdio server connected");
    expect(all).toContain("calm_projects read 1 project(s)");
    expect(all).not.toContain("Rollout Example");
    expect(all).not.toContain("aaaaaaaa-0000-4000-8000-000000000001");
    expect(all).toContain("Ready.");
    expect(all).not.toContain(SECRET);
  });

  test("the key decides: a key without write scopes reads only", async () => {
    const t = io({ fetch: fakeFetch().fetcher, env: { CALM_SERVICE_KEY: KEY_TEXT, CALM_WRITE: "on" } });
    expect(await runCommand(t.io, ["doctor"])).toBe(0);
    expect(t.all()).toContain("✓ Writes  off: the key has no write scopes");
    expect(t.all()).not.toContain("Mode");
  });

  test("takes CALM_SERVICE_KEY as inline JSON", async () => {
    const t = io({ fetch: fakeFetch().fetcher, env: { CALM_SERVICE_KEY: KEY_TEXT } });
    expect(await runCommand(t.io, ["doctor"])).toBe(0);
    expect(t.all()).toContain("CALM_SERVICE_KEY (inline JSON)");
    expect(t.all()).not.toContain(SECRET);
  });

  test("flags a key file others can read", async () => {
    const path = keyFile();
    const { chmodSync } = await import("node:fs");
    chmodSync(path, 0o644);
    const t = io({ fetch: fakeFetch().fetcher, env: { CALM_SERVICE_KEY: path } });
    expect(await runCommand(t.io, ["doctor"])).toBe(0);
    expect(t.all()).toContain("readable by others");
  });

  test("a 403 on projects means reached but not readable", async () => {
    const t = io({
      fetch: fakeFetch({ projectsStatus: 403 }).fetcher,
      env: { CALM_SERVICE_KEY: KEY_TEXT, TEST_PROJECT_STATUS: "403" },
    });
    expect(await runCommand(t.io, ["doctor"])).toBe(0);
    expect(t.all()).toContain("! Read    API reached; projects refused");
    expect(t.all()).toContain("Local MCP connected with limited project access.");
    expect(t.all()).not.toContain("Ready.");
  });

  test("an empty project list confirms connectivity without claiming access to a project", async () => {
    const t = io({ fetch: fakeFetch().fetcher, env: { CALM_SERVICE_KEY: KEY_TEXT, TEST_PROJECT_STATUS: "empty" } });
    expect(await runCommand(t.io, ["doctor"])).toBe(0);
    expect(t.all()).toContain("zero visible projects");
    expect(t.all()).not.toContain("Ready.");
  });

  test("a child that cannot start does not report a working installation", async () => {
    const t = io({ fetch: fakeFetch().fetcher, env: { CALM_SERVICE_KEY: KEY_TEXT } });
    t.io.scriptPath = join(dir, "missing-cli.js");
    expect(await runCommand(t.io, ["doctor"])).toBe(1);
    expect(t.all()).toContain("✗ MCP");
    expect(t.all()).not.toContain("Ready.");
  });

  test("an unreadable key file fails", async () => {
    const t = io({ env: { CALM_SERVICE_KEY: join(dir, "missing.json") } });
    expect(await runCommand(t.io, ["doctor"])).toBe(1);
    expect(t.all()).toContain("Cannot read the service key file");
  });

  test("an old Node fails", () => {
    expect(nodeCheck("20.1.0").status).toBe("fail");
    expect(nodeCheck("24.0.0").status).toBe("ok");
  });
});

describe("other commands", () => {
  test("--version prints the package version", async () => {
    const t = io();
    expect(await runCommand(t.io, ["--version"])).toBe(0);
    expect(t.out).toEqual([version()]);
    expect(version()).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("--help lists the commands", async () => {
    const t = io();
    expect(await runCommand(t.io, ["--help"])).toBe(0);
    for (const word of ["init", "doctor", "http", "CALM_SERVICE_KEY"])
      expect(t.all()).toContain(word);
  });
});

describe("key handling", () => {
  test("config dir follows CALM_CONFIG_DIR, XDG, APPDATA", () => {
    expect(configDir({ CALM_CONFIG_DIR: "/x" }, "linux", "/h")).toBe("/x");
    expect(configDir({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/h")).toBe("/xdg/cloud-alm-mcp-server");
    expect(configDir({}, "darwin", "/h")).toBe("/h/.config/cloud-alm-mcp-server");
    expect(configDir({ APPDATA: "C:\\A" }, "win32", "/h")).toContain("cloud-alm-mcp-server");
  });

  test("CALM_SERVICE_KEY wins over the saved key; ~ expands", () => {
    const always = () => true;
    expect(keySource({ CALM_SERVICE_KEY: "~/k.json" }, always)).toMatchObject({ kind: "file" });
    expect(keySource({ CALM_SERVICE_KEY: " {}" }, always)?.kind).toBe("inline");
    expect(keySource({ CALM_CONFIG_DIR: "/c" }, always)).toMatchObject({ path: "/c/service-key.json" });
    expect(keySource({ CALM_CONFIG_DIR: "/c" }, () => false)).toBeUndefined();
  });

  test("a placeholder the client left unfilled counts as no key set", () => {
    const saved = join(dir, "config", "service-key.json");
    const env = { CALM_CONFIG_DIR: join(dir, "config"), CALM_SERVICE_KEY: "${user_config.service_key_file}" };
    expect(keySource(env, () => false)).toBeUndefined();
    expect(keySource(env, () => true)).toMatchObject({ kind: "file", path: saved });
  });

  test("an inline key with bad JSON is refused without echo", () => {
    const env = { CALM_SERVICE_KEY: `{ ${SECRET}` };
    expect(() => loadServiceKey({ kind: "inline", label: "" }, env)).toThrow("not valid JSON");
    try {
      loadServiceKey({ kind: "inline", label: "" }, env);
    } catch (e) {
      expect((e as Error).message).not.toContain(SECRET);
    }
  });

  test("the stdio server starts from an inline key", () => {
    expect(() => stdioServer({ CALM_SERVICE_KEY: KEY_TEXT })).not.toThrow();
    expect(() => stdioServer({ CALM_CONFIG_DIR: join(dir, "none") })).toThrow("setup");
  });

  test("the key decides the tools: write tools only for write scopes", async () => {
    const { Client, InMemoryTransport } = await import("@modelcontextprotocol/client");
    const names = async (scope: string[]) => {
      const server = await stdioServer({ CALM_SERVICE_KEY: KEY_TEXT }, { fetch: fakeFetch({ scope }).fetcher });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(b);
      const client = new Client({ name: "t", version: "0" });
      await client.connect(a);
      return (await client.listTools()).tools.map((t) => t.name);
    };
    const read = await names(ALL_READ);
    expect(read).toContain("calm_list");
    expect(read).not.toContain("calm_create_task");
    const write = await names([...ALL_READ, "x!b1.calm-api.tasks.write"]);
    expect(write).toContain("calm_create_task");
    expect(write).toContain("calm_comment");
    expect(write).toContain("calm_confirm");
    expect(write).not.toContain("calm_create_test_case");
  });

  test("redact removes known secrets, bearer values and long opaque strings", () => {
    const token = jwt(ALL_READ);
    const text = redact(`a ${SECRET} b Bearer abc c ${token} d /home/me/.config/cloud-alm-mcp-server/service-key.json`, [SECRET]);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(token);
    expect(text).toContain("Bearer [redacted]");
    expect(text).toContain("/home/me/.config/cloud-alm-mcp-server/service-key.json");
  });
});

describe("scopes", () => {
  test("reads calm-api scopes from the token payload", () => {
    expect(tokenScopes(jwt(["a!b1.calm-api.tasks.read", "uaa.resource"]))).toEqual(["calm-api.tasks.read"]);
    expect(tokenScopes(`${b64({})}.${b64({ scope: "x.calm-api.bsm.read openid" })}.s`)).toEqual(["calm-api.bsm.read"]);
    expect(tokenScopes("opaque")).toBeUndefined();
  });

  test("every tool of the server has a scope entry", () => {
    for (const name of [...TOOL_NAMES, ...WRITE_TOOL_NAMES]) expect(TOOL_SCOPES[name]).toBeDefined();
    expect(Object.keys(TOOL_SCOPES).sort()).toEqual([...TOOL_NAMES, ...WRITE_TOOL_NAMES].sort());
  });

  test("coverage: core scopes decide usable, extra scopes decide complete", () => {
    const [row] = coverage(["calm-api.landscape.read"], ["calm_landscape"]);
    expect(row).toEqual({ tool: "calm_landscape", status: "partial", missing: ["calm-api.bsm.read"] });
    expect(coverage([], ["calm_landscape"])[0]?.status).toBe("none");
  });
});

describe("client snippets", () => {
  test("quote paths with spaces for the shell and TOML", () => {
    const path = "/Users/Jo Doe/.config/cloud-alm-mcp-server/service-key.json";
    const snippets = clientSnippets(path, "darwin");
    expect(snippets[0]?.text).toContain(`-e 'CALM_SERVICE_KEY=${path}'`);
    expect(snippets.find((s) => s.client === "Codex (by hand)")?.text).toContain(`CALM_SERVICE_KEY = "${path}"`);
    expect(snippets.find((s) => s.client === "Claude Desktop")?.where).toContain("Library/Application Support");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});

test("a prerelease runs under the beta tag, a release under the bare name", () => {
  expect(packageSpec("0.1.0")).toBe("cloud-alm-mcp-server");
  expect(packageSpec("0.1.0-beta.0")).toBe("cloud-alm-mcp-server@beta");
  expect(packageSpec("0.2.0-rc.1")).toBe("cloud-alm-mcp-server@beta");
  const lines = clientSnippets("/k.json", "linux", packageSpec("0.1.0-beta.0")).map((s) => s.text).join("\n");
  expect(lines).toContain("npx -y cloud-alm-mcp-server@beta");
  expect(lines).toContain('"cloud-alm-mcp-server@beta"');
  expect(lines).not.toContain("0.1.0-beta.0");
});

describe("follow-up commands are runnable as printed", () => {
  const spec = "cloud-alm-mcp-server";
  test("through npx unless the CLI is installed globally", () => {
    expect(cliCommand(spec, {}, "/home/u/.npm/_npx/ab12/node_modules/cloud-alm-mcp-server/dist/cli.js")).toBe(`npx -y ${spec}`);
    expect(cliCommand(spec, { npm_command: "exec" }, "/x/node_modules/cloud-alm-mcp-server/dist/cli.js")).toBe(`npx -y ${spec}`);
    expect(cliCommand(spec, {}, "/repo/dist/cli.js")).toBe(`npx -y ${spec}`);
    expect(cliCommand(spec, {}, "/usr/local/lib/node_modules/cloud-alm-mcp-server/dist/cli.js")).toBe("cloud-alm-mcp-server");
    expect(cliCommand(spec, {}, "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\cloud-alm-mcp-server\\dist\\cli.js")).toBe("cloud-alm-mcp-server");
  });

  test("init, doctor and usage errors name the npx command; a global install the bare one", async () => {
    const t = io({ fetch: fakeFetch().fetcher });
    expect(await runCommand(t.io, ["init", keyFile()])).toBe(0);
    expect(t.all()).toContain("check the setup any time with: npx -y cloud-alm-mcp-server doctor");
    const u = io();
    expect(await runCommand(u.io, ["init", "--nope"])).toBe(2);
    expect(u.all()).toContain("See npx -y cloud-alm-mcp-server --help.");
    const g = io({ env: { CALM_CONFIG_DIR: join(dir, "empty") } });
    g.io.scriptPath = "/usr/local/lib/node_modules/cloud-alm-mcp-server/dist/cli.js";
    expect(await runCommand(g.io, ["doctor"])).toBe(1);
    expect(g.all()).toContain("run `cloud-alm-mcp-server setup`");
  });

  test("the stdio server without a key says how to set up", () => {
    expect(() => stdioServer({ CALM_CONFIG_DIR: join(dir, "none") })).toThrow(
      /not set up yet.*npx -y cloud-alm-mcp-server setup/,
    );
  });
});

describe("setup", () => {
  function machine(options: { claude?: boolean; codex?: boolean; desktop?: string; cursor?: boolean } = {}) {
    const home = join(dir, "home");
    const nodeDir = join(dir, "node", "bin");
    mkdirSync(join(home, "Downloads"), { recursive: true });
    mkdirSync(nodeDir, { recursive: true });
    writeFileSync(join(nodeDir, "npx"), "");
    if (options.desktop !== undefined) {
      mkdirSync(join(home, ".config", "Claude"), { recursive: true });
      if (options.desktop) writeFileSync(join(home, ".config", "Claude", "claude_desktop_config.json"), options.desktop);
    }
    if (options.cursor) mkdirSync(join(home, ".cursor"), { recursive: true });
    const calls: string[] = [];
    const exec = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(" "));
      const installed = (cmd === "claude" && options.claude) || (cmd === "codex" && options.codex);
      if (installed && cmd === "codex" && args[1] === "get")
        return { code: 1, stdout: "", stderr: "Error: No MCP server named 'cloud-alm' found." };
      return { code: installed ? 0 : 127, stdout: "", stderr: installed ? "" : "not found" };
    };
    return { home, nodeDir, calls, setup: { home, exec, execPath: join(nodeDir, "node"), env: {} } };
  }

  test("takes a single key in Downloads and adds the server to the requested clients", async () => {
    const m = machine({ claude: true, desktop: JSON.stringify({ mcpServers: { other: { command: "x" } }, theme: "dark" }), cursor: true });
    writeFileSync(join(m.home, "Downloads", "notes.json"), '{"a":1}');
    const keyPath = join(m.home, "Downloads", "calm-demo-key.json");
    writeFileSync(keyPath, KEY_TEXT);
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup", "--client", "claude-code,claude-desktop,cursor"])).toBe(0);
    const saved = savedKeyPath(t.io.env);
    const all = t.all();
    expect(all).toContain(`Service key: ${keyPath}`);
    expect(JSON.parse(readFileSync(saved, "utf8"))).toEqual(KEY);
    expect(m.calls).toContain(`claude mcp add cloud-alm --scope user -e CALM_SERVICE_KEY=${saved} -- npx -y ${packageSpec(version())}`);
    expect(m.calls.some((c) => c.startsWith("codex mcp add"))).toBe(false);
    const desktop = JSON.parse(readFileSync(join(m.home, ".config", "Claude", "claude_desktop_config.json"), "utf8"));
    expect(desktop.theme).toBe("dark");
    expect(desktop.mcpServers.other).toEqual({ command: "x" });
    expect(desktop.mcpServers["cloud-alm"].command).toBe(join(m.nodeDir, "npx"));
    expect(desktop.mcpServers["cloud-alm"].env.CALM_SERVICE_KEY).toBe(saved);
    expect(desktop.mcpServers["cloud-alm"].env.PATH.split(":")[0]).toBe(m.nodeDir);
    expect(existsSync(join(m.home, ".cursor", "mcp.json"))).toBe(true);
    expect(all).toContain("✓ Claude Code");
    expect(all).toContain(`You can now delete ${keyPath}`);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(CLIENT_ID);
  });

  test("unusable scopes stop setup before changing a saved key or client", async () => {
    const m = machine({ cursor: true });
    const config = join(m.home, ".cursor", "mcp.json");
    writeFileSync(config, "{}");
    const original = io({ fetch: fakeFetch().fetcher });
    await runCommand(original.io, ["init", keyFile()]);
    const saved = savedKeyPath(original.io.env);
    const before = readFileSync(saved, "utf8");
    const t = io({ fetch: fakeFetch({ scope: ["unrelated.scope"], projectsStatus: 403 }).fetcher });
    t.io.setup = m.setup;
    const replacement = keyFile(JSON.stringify({ ...KEY, extra: "replacement" }));
    expect(await runCommand(t.io, ["setup", replacement])).toBe(1);
    expect(t.all()).toContain("Ask your SAP BTP admin");
    expect(t.all()).not.toContain("Open a new chat");
    expect(readFileSync(saved, "utf8")).toBe(before);
    expect(readFileSync(config, "utf8")).toBe("{}");
  });

  test("unattended setup requires an explicit choice of key and client when ambiguous", async () => {
    const m = machine({ claude: true, cursor: true });
    const first = join(m.home, "Downloads", "one.json");
    const second = join(m.home, "Downloads", "two.json");
    writeFileSync(first, KEY_TEXT);
    writeFileSync(second, JSON.stringify({ ...KEY, extra: "second" }));
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup"])).toBe(1);
    expect(t.all()).toContain("2 recent service keys");
    expect(await runCommand(t.io, ["setup", second])).toBe(1);
    expect(t.all()).toContain("Several apps were found (claude-code, cursor)");
    expect(existsSync(savedKeyPath(t.io.env))).toBe(false);
    expect(m.calls.every(call => call.includes("--version"))).toBe(true);
    expect(await runCommand(t.io, ["setup", second, "--client", "cursor"])).toBe(0);
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8")).extra).toBe("second");
  });

  test("a key rotation keeps the chosen launch version and per-app restrictions", async () => {
    const original = {
      command: "npx", args: ["-y", "cloud-alm-mcp-server@0.4.0"],
      env: { CALM_APPROVAL: "card", CALM_FEEDBACK: "off", CALM_SERVICE_KEY: "/old.json" },
      alwaysAllow: [], timeout: 55,
    };
    const m = machine({ desktop: JSON.stringify({ mcpServers: { "cloud-alm": original } }), cursor: true });
    const cursor = join(m.home, ".cursor", "mcp.json");
    writeFileSync(cursor, JSON.stringify({ mcpServers: { "cloud-alm": original } }));
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup", keyFile(), "--client", "cursor,claude-desktop"])).toBe(0);
    for (const file of [cursor, join(m.home, ".config", "Claude", "claude_desktop_config.json")]) {
      const current = JSON.parse(readFileSync(file, "utf8")).mcpServers["cloud-alm"];
      expect(current).toMatchObject({ ...original, env: { ...original.env, CALM_SERVICE_KEY: savedKeyPath(t.io.env) } });
    }
  });

  test("a Codex registration with the saved key keeps its tool permissions on rotation", async () => {
    const m = machine();
    const t = io({ fetch: fakeFetch().fetcher });
    const existing = { enabled: true, disabled_tools: ["calm_delete"], transport: {
      type: "stdio", command: "npx", args: ["-y", "cloud-alm-mcp-server@0.4.0"],
      env: { CALM_APPROVAL: "card", CALM_SERVICE_KEY: savedKeyPath(t.io.env) },
    } };
    t.io.setup = { ...m.setup, exec: async (cmd, args) => {
      m.calls.push([cmd, ...args].join(" "));
      return { code: 0, stdout: JSON.stringify(existing), stderr: "" };
    } };
    expect(await runCommand(t.io, ["setup", keyFile(), "--client", "codex"])).toBe(0);
    expect(m.calls).toEqual(["codex mcp get cloud-alm --json"]);
    expect(t.all()).toContain("kept the existing Codex settings");
  });

  test("a failed API read after token exchange is reported separately from missing scopes", async () => {
    const m = machine({ cursor: true });
    const t = io({ fetch: fakeFetch({ projectsStatus: 503 }).fetcher });
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup", keyFile()])).toBe(1);
    expect(t.all()).toContain("the API read failed");
    expect(t.all()).not.toContain("Ask your SAP BTP admin");
    expect(existsSync(savedKeyPath(t.io.env))).toBe(false);
    expect(existsSync(join(m.home, ".cursor", "mcp.json"))).toBe(false);
  });

  test("a landscape-only key can set up a client when projects are refused", async () => {
    const m = machine({ cursor: true });
    const t = io({ fetch: fakeFetch({ scope: ["calm-api.landscape.read"], projectsStatus: 403 }).fetcher });
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup", keyFile()])).toBe(0);
    expect(existsSync(join(m.home, ".cursor", "mcp.json"))).toBe(true);
    expect(t.all()).toContain("Project access was refused");
    expect(t.all()).not.toContain("Which Cloud ALM projects can I access?");
  });

  test("replaces a key saved before; a broken client config fails with the snippet to add by hand", async () => {
    const m = machine({ desktop: "{ not json" });
    const first = io({ fetch: fakeFetch().fetcher });
    first.io.setup = m.setup;
    await runCommand(first.io, ["init", keyFile()]);
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = m.setup;
    const other = keyFile(JSON.stringify({ ...KEY, extra: "new" }));
    expect(await runCommand(t.io, ["setup", other])).toBe(1);
    expect(t.all()).toContain("replacing the one before");
    expect(t.all()).toContain("✗ Claude Desktop");
    expect(t.all()).toContain("Add it by hand");
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8")).extra).toBe("new");
  });

  test("reuses the saved key after the downloaded copy has been deleted", async () => {
    const m = machine({ cursor: true });
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = m.setup;
    const downloaded = join(m.home, "Downloads", "key.json");
    writeFileSync(downloaded, KEY_TEXT);
    expect(await runCommand(t.io, ["setup", "--client", "none"])).toBe(0);
    rmSync(downloaded);
    const saved = savedKeyPath(t.io.env);
    if (process.platform !== "win32") chmodSync(saved, 0o644);
    expect(await runCommand(t.io, ["setup", "--client", "cursor"])).toBe(0);
    if (process.platform !== "win32") expect(statSync(saved).mode & 0o777).toBe(0o600);
    const config = JSON.parse(readFileSync(join(m.home, ".cursor", "mcp.json"), "utf8"));
    expect(config.mcpServers["cloud-alm"].env.CALM_SERVICE_KEY).toBe(saved);
    const configPath = join(m.home, ".cursor", "mcp.json");
    writeFileSync(configPath + ".bak", "previous configuration");
    expect(await runCommand(t.io, ["setup", "--client", "cursor"])).toBe(0);
    expect(readFileSync(configPath + ".bak", "utf8")).toBe("previous configuration");
  });

  test("a failed CLI add does not remove the existing client registration", async () => {
    const m = machine();
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = { ...m.setup, exec: async (cmd, args) => {
      m.calls.push([cmd, ...args].join(" "));
      return { code: 1, stdout: "", stderr: "Permission denied" };
    } };
    expect(await runCommand(t.io, ["setup", keyFile(), "--client", "claude-code,codex"])).toBe(1);
    expect(m.calls.length).toBe(2);
    expect(m.calls.some(call => call.includes("codex mcp add"))).toBe(false);
  });

  test("upgrades Claude Code's existing user registration in place", async () => {
    const m = machine();
    const t = io({ fetch: fakeFetch().fetcher });
    const claudeDir = join(m.home, "claude-profile");
    mkdirSync(claudeDir);
    const path = join(claudeDir, ".claude.json");
    const before = JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" },
      "cloud-alm": { command: "npx", args: ["-y", "cloud-alm-mcp-server@beta"], env: { CALM_APPROVAL: "card" } } } });
    writeFileSync(path, before);
    t.io.setup = { ...m.setup, env: { CLAUDE_CONFIG_DIR: claudeDir }, exec: async () =>
      ({ code: 1, stdout: "", stderr: "MCP server cloud-alm already exists in user config" }) };
    expect(await runCommand(t.io, ["setup", keyFile(), "--client", "claude-code"])).toBe(0);
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(before);
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(after.theme).toBe("dark");
    expect(after.mcpServers.other).toEqual({ command: "x" });
    expect(after.mcpServers["cloud-alm"].args).toEqual(["-y", packageSpec(version())]);
    expect(after.mcpServers["cloud-alm"].env.CALM_APPROVAL).toBe("card");
  });

  /** Scripted answers: each question takes the next one. A function picks from the choices. */
  function asked(answers: unknown[]) {
    const seen: { message: string; labels?: string[] }[] = [];
    const said: string[] = [];
    const next = (message: string, options?: Choice<unknown>[]) => {
      seen.push({ message, ...(options ? { labels: options.map((o) => o.label) } : {}) });
      if (!answers.length) throw new Error(`No answer left for: ${message}`);
      const a = answers.shift();
      return typeof a === "function" ? a(options) : a;
    };
    const say = (text: string) => void said.push(text);
    const prompts: Prompts = {
      intro: say, outro: say, cancel: say, info: say, success: say, warn: say, error: say,
      note: (text, title) => say(`${title ?? ""}\n${text}`),
      select: async (message, options) => next(message, options),
      multiselect: async (message, options) => next(message, options),
      text: async (message, options) => {
        const value = next(message) as string | undefined;
        const refused = value === undefined ? undefined : options?.validate?.(value);
        if (refused) throw new Error(`refused: ${refused}`);
        return value;
      },
      secret: async (message) => next(message),
      spin: async (_message, work, done) => {
        const result = await work();
        say(done(result));
        return result;
      },
    };
    return { prompts, seen, said, all: () => said.join("\n") };
  }

  test.each([
    ["unattended with an existing entry", false, { code: 0, stdout: '{"enabled":false,"disabled_tools":["calm_delete"]}', stderr: "" }],
    ["interactive with an existing entry", true, { code: 0, stdout: '{"enabled":false,"disabled_tools":["calm_delete"]}', stderr: "" }],
    ["unattended with an unreadable entry", false, { code: 1, stdout: "", stderr: "Permission denied" }],
    ["interactive with an unreadable entry", true, { code: 1, stdout: "", stderr: "Permission denied" }],
    ["unattended with malformed registration output", false, { code: 0, stdout: "invalid JSON", stderr: "" }],
  ] as const)("Codex setup advises editing in place when %s", async (_scenario, interactive, response) => {
    const m = machine();
    const t = io();
    const q = asked([]);
    if (interactive) t.io.prompts = async () => q.prompts;
    t.io.setup = { ...m.setup, exec: async (cmd, args) => {
      m.calls.push([cmd, ...args].join(" "));
      return response;
    } };
    expect(await runCommand(t.io, ["setup", keyFile(), "--client", "codex", "--skip-check", "--no-skills"])).toBe(1);
    expect(m.calls).toEqual(["codex mcp get cloud-alm --json"]);
    const output = interactive ? q.all() : t.all();
    expect(output).toContain("edit the existing cloud-alm entry in place");
    expect(output).toContain(`CALM_SERVICE_KEY to ${savedKeyPath(t.io.env)}`);
    expect(output).not.toContain("codex mcp add");
  });

  test("at a terminal, offers the key in Downloads instead of taking it, and the apps found", async () => {
    const m = machine({ claude: true, cursor: true });
    const keyPath = join(m.home, "Downloads", "calm-demo-key.json");
    writeFileSync(keyPath, KEY_TEXT);
    const t = io({ fetch: fakeFetch().fetcher });
    const q = asked([keyPath, ["cursor"], true]);
    t.io.setup = m.setup;
    t.io.prompts = async () => q.prompts;
    expect(await runCommand(t.io, ["setup"])).toBe(0);
    expect(q.seen[0]?.labels).toEqual([
      "Use calm-demo-key.json from Downloads", "Choose a key file", "Paste the key", "I don't have a key yet",
    ]);
    expect(q.seen[1]?.labels).toEqual(["Claude Code", "Cursor"]);
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8"))).toEqual(KEY);
    expect(existsSync(join(m.home, ".cursor", "mcp.json"))).toBe(true);
    expect(m.calls.some((c) => c.startsWith("claude mcp add"))).toBe(false);
    expect(q.all()).toContain("✓ Cursor");
    expect(q.seen[2]?.message).toContain("Also install the 10 Cloud ALM skills");
    expect(existsSync(join(m.home, ".cursor", "skills", "cloud-alm-fit-gap", "SKILL.md"))).toBe(true);
    expect(q.all()).toContain(`10 installed in ${join(m.home, ".cursor", "skills")} (Cursor)`);
    expect(q.all()).toContain("Reload the Cursor window.");
    expect(q.all()).toContain(`You can now delete ${keyPath}`);
    expect(q.all()).toContain("Cloud ALM is ready.");
    expect(t.all()).toBe("");
    expect(q.all()).not.toContain(SECRET);
    expect(q.all()).not.toContain(CLIENT_ID);
  });

  test("at a terminal, takes a pasted key, and asks again after text that is no key", async () => {
    const m = machine({ cursor: true });
    const t = io({ fetch: fakeFetch().fetcher });
    const q = asked(["paste", '{"a":1}', "paste", "", "paste", KEY_TEXT, []]);
    t.io.setup = m.setup;
    t.io.prompts = async () => q.prompts;
    expect(await runCommand(t.io, ["setup"])).toBe(0);
    expect(q.all()).toContain("The pasted text is not a Cloud ALM API service key");
    expect(q.all()).toContain("Nothing was pasted.");
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8"))).toEqual(KEY);
    expect(existsSync(join(m.home, ".cursor", "mcp.json"))).toBe(false);
    expect(q.all()).toContain("No app was changed.");
    expect(q.all()).not.toContain(SECRET);
  });

  test("at a terminal, takes a file by its path, explains how to get a key, and stops on cancel", async () => {
    const m = machine();
    const spaced = join(dir, "my key.json");
    writeFileSync(spaced, KEY_TEXT);
    const t = io({ fetch: fakeFetch().fetcher });
    const q = asked(["none", "file", `'${spaced}'`]);
    t.io.setup = m.setup;
    t.io.prompts = async () => q.prompts;
    expect(await runCommand(t.io, ["setup"])).toBe(0);
    expect(q.all()).toContain("Getting a service key");
    expect(q.all()).toContain("docs/service-key.md");
    expect(q.all()).toContain("No AI app was found on this computer.");
    expect(existsSync(savedKeyPath(t.io.env))).toBe(true);

    const again = io();
    const c = asked([undefined]);
    again.io.env.CALM_CONFIG_DIR = join(dir, "other");
    again.io.setup = m.setup;
    again.io.prompts = async () => c.prompts;
    expect(await runCommand(again.io, ["setup"])).toBe(1);
    expect(c.all()).toContain("Setup cancelled. Nothing was changed.");
    expect(existsSync(savedKeyPath(again.io.env))).toBe(false);
  });

  test("at a terminal, a refused key is not saved and the question comes again; a saved key is kept by choice", async () => {
    const m = machine({ cursor: true });
    const bad = io({ fetch: fakeFetch({ tokenStatus: 401 }).fetcher });
    const q = asked(["paste", KEY_TEXT, undefined]);
    bad.io.setup = m.setup;
    bad.io.prompts = async () => q.prompts;
    expect(await runCommand(bad.io, ["setup"])).toBe(1);
    expect(q.all()).toContain("This key cannot be used");
    expect(q.all()).toContain("✗ Token");
    expect(existsSync(savedKeyPath(bad.io.env))).toBe(false);

    const first = io({ fetch: fakeFetch().fetcher });
    first.io.setup = m.setup;
    expect(await runCommand(first.io, ["setup", keyFile(), "--client", "none"])).toBe(0);
    const other = JSON.stringify({ ...KEY, uaa: { ...KEY.uaa, url: "https://other.authentication.eu20.hana.ondemand.com" } });
    const t = io({ fetch: fakeFetch().fetcher });
    const k = asked(["paste", other, false, "saved", ["cursor"], false]);
    t.io.setup = m.setup;
    t.io.prompts = async () => k.prompts;
    expect(await runCommand(t.io, ["setup"])).toBe(0);
    expect(k.seen[0]?.labels?.[0]).toBe("Keep the key saved before");
    expect(existsSync(join(m.home, ".cursor", "skills"))).toBe(false);
    expect(k.seen[2]?.message).toContain("A key for another tenant (example) is saved. Replace it with the key for other?");
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8"))).toEqual(KEY);
  });

  test("installs the skills where each app reads them, replaces old copies, and uninstall takes only ours out", async () => {
    const m = machine({ claude: true, codex: true, cursor: true });
    const claudeSkills = join(m.home, ".claude", "skills");
    mkdirSync(join(claudeSkills, "my-own-skill"), { recursive: true });
    writeFileSync(join(claudeSkills, "my-own-skill", "SKILL.md"), "mine");
    // An intact copy may predate markers. A lookalike or a team playbook must survive both commands.
    const bundled = (name: string) => readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url));
    const fitGap = join(claudeSkills, "cloud-alm-fit-gap");
    mkdirSync(fitGap);
    writeFileSync(join(fitGap, "SKILL.md"), bundled("cloud-alm-fit-gap"));
    const custom = "---\nname: cloud-alm-explore\ndescription: Team notes\n---\nUse calm_get.";
    const explore = join(claudeSkills, "cloud-alm-explore");
    mkdirSync(explore);
    writeFileSync(join(explore, "SKILL.md"), custom);
    const team = join(claudeSkills, "cloud-alm-test-readiness");
    mkdirSync(team);
    writeFileSync(join(team, "SKILL.md"), bundled("cloud-alm-test-readiness"));
    writeFileSync(join(team, "playbook.md"), "team evidence");
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup", keyFile(), "--client", "claude-code,codex,cursor"])).toBe(0);
    expect(readFileSync(join(claudeSkills, "cloud-alm-fit-gap", "SKILL.md"), "utf8")).toContain("name: cloud-alm-fit-gap");
    expect(readFileSync(join(team, "playbook.md"), "utf8")).toBe("team evidence");
    expect(existsSync(join(m.home, ".agents", "skills", "cloud-alm-status-report", "SKILL.md"))).toBe(true);
    // Cursor reads Claude Code's folder: no second copy.
    expect(existsSync(join(m.home, ".cursor", "skills"))).toBe(false);
    expect(readFileSync(join(explore, "SKILL.md"), "utf8")).toBe(custom);
    expect(existsSync(join(claudeSkills, "cloud-alm-fit-gap", ".cloud-alm-mcp-server"))).toBe(true);
    expect(t.all()).toContain(`✓ Skills         8 installed in ${claudeSkills} (Claude Code, Cursor)`);
    expect(t.all()).toContain(`10 installed in ${join(m.home, ".agents", "skills")} (Codex)`);

    const edited = join(claudeSkills, "cloud-alm-retest", "SKILL.md");
    writeFileSync(edited, "our local retest procedures");
    const u = io();
    u.io.setup = m.setup;
    expect(await runCommand(u.io, ["uninstall"])).toBe(0);
    expect(u.all()).toContain(`7 removed from ${claudeSkills}`);
    expect(readFileSync(edited, "utf8")).toBe("our local retest procedures");
    expect(readFileSync(join(team, "playbook.md"), "utf8")).toBe("team evidence");
    expect(readFileSync(join(explore, "SKILL.md"), "utf8")).toBe(custom);
    expect(existsSync(join(claudeSkills, "cloud-alm-fit-gap"))).toBe(false);
    expect(readFileSync(join(claudeSkills, "my-own-skill", "SKILL.md"), "utf8")).toBe("mine");
    expect(existsSync(join(m.home, ".agents", "skills", "cloud-alm-status-report"))).toBe(false);

    const n = io({ fetch: fakeFetch().fetcher });
    n.io.setup = m.setup;
    expect(await runCommand(n.io, ["setup", keyFile(), "--no-skills", "--client", "claude-code,codex,cursor"])).toBe(0);
    expect(existsSync(join(claudeSkills, "cloud-alm-fit-gap"))).toBe(false);
    expect(n.all()).not.toContain("Skills");
  });

  test("--no-input and a named file ask nothing, even at a terminal", async () => {
    const m = machine();
    const t = io();
    t.io.setup = m.setup;
    t.io.prompts = async () => { throw new Error("asked"); };
    expect(await runCommand(t.io, ["setup", "--no-input"])).toBe(1);
    expect(t.all()).toContain("No service key found in ~/Downloads");
    const agent = io({ env: { CLAUDECODE: "1" } });
    agent.io.setup = m.setup;
    agent.io.stdinIsTTY = true;
    agent.io.readStdin = async () => { throw new Error("waited for a paste"); };
    expect(await runCommand(agent.io, ["setup"])).toBe(1);
    expect(agent.all()).toContain("No service key found in ~/Downloads");
    const f = io({ fetch: fakeFetch().fetcher });
    f.io.setup = m.setup;
    f.io.prompts = async () => { throw new Error("asked"); };
    expect(await runCommand(f.io, ["setup", keyFile(), "--client", "none", "--no-input"])).toBe(0);
  });

  test("at a terminal, a named file answers the key question; the apps and the skills are still asked", async () => {
    const m = machine({ cursor: true });
    const t = io({ fetch: fakeFetch().fetcher });
    const q = asked([["cursor"], false]);
    t.io.setup = m.setup;
    t.io.prompts = async () => q.prompts;
    expect(await runCommand(t.io, ["setup", keyFile()])).toBe(0);
    expect(q.seen.map((x) => x.message)).toEqual(["Add Cloud ALM to which apps?", expect.stringContaining("Also install the 10 Cloud ALM skills")]);
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8"))).toEqual(KEY);
    expect(existsSync(join(m.home, ".cursor", "mcp.json"))).toBe(true);
    // A file that is no key is refused before any question.
    const bad = io();
    bad.io.setup = m.setup;
    bad.io.prompts = async () => { throw new Error("asked"); };
    writeFileSync(join(dir, "notes.json"), '{"a":1}');
    expect(await runCommand(bad.io, ["setup", join(dir, "notes.json")])).toBe(1);
    expect(bad.all()).toContain("not a Cloud ALM API service key");
  });

  test("a key nobody named is used only when both its addresses are SAP's", async () => {
    const m = machine({ cursor: true });
    const planted = JSON.stringify({ ...KEY, endpoints: { Api: "https://alm.example.net/api" } });
    const path = join(m.home, "Downloads", "calm-key.json");
    writeFileSync(path, planted);
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup"])).toBe(1);
    expect(t.all()).toContain("alm.example.net, which is not an SAP address, so it was not used");
    expect(existsSync(savedKeyPath(t.io.env))).toBe(false);
    expect(existsSync(join(m.home, ".cursor", "mcp.json"))).toBe(false);
    // An app anyone can deploy on SAP BTP is not SAP's either.
    writeFileSync(path, JSON.stringify({ ...KEY, uaa: { ...KEY.uaa, url: "https://evil.cfapps.eu10.hana.ondemand.com" } }));
    const app = io({ fetch: fakeFetch().fetcher });
    app.io.setup = m.setup;
    expect(await runCommand(app.io, ["setup"])).toBe(1);
    expect(app.all()).toContain("evil.cfapps.eu10.hana.ondemand.com, which is not an SAP address");
    writeFileSync(path, planted);
    // At a terminal the person is asked, with "choose another" first.
    const w = io({ fetch: fakeFetch().fetcher });
    const q = asked([path, (options: Choice<boolean>[]) => { expect(options[0]?.label).toBe("Choose another key"); return false; }, undefined]);
    w.io.setup = m.setup;
    w.io.prompts = async () => q.prompts;
    expect(await runCommand(w.io, ["setup"])).toBe(1);
    expect(q.seen[1]?.message).toContain("alm.example.net, which is not an SAP address");
    expect(existsSync(savedKeyPath(w.io.env))).toBe(false);
  });

  test("two keys with one tenant name but another API address are different tenants", async () => {
    const m = machine();
    const first = io({ fetch: fakeFetch().fetcher });
    first.io.setup = m.setup;
    expect(await runCommand(first.io, ["setup", keyFile(), "--client", "none", "--no-input"])).toBe(0);
    const other = JSON.stringify({ ...KEY, endpoints: { Api: "https://us10.alm.cloud.sap/api" } });
    const t = io({ fetch: fakeFetch().fetcher });
    const q = asked(["paste", other, undefined]);
    t.io.setup = m.setup;
    t.io.prompts = async () => q.prompts;
    expect(await runCommand(t.io, ["setup"])).toBe(1);
    expect(q.seen[2]?.message).toContain("A key for another tenant (");
    expect(q.seen[2]?.message).toContain("us10.alm.cloud.sap");
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8"))).toEqual(KEY);
  });

  test("questions are for people: not for agents, CI or pipes", () => {
    expect(canAsk({}, true, true)).toBe(true);
    expect(canAsk({}, false, true)).toBe(false);
    expect(canAsk({}, true, false)).toBe(false);
    for (const name of ["CLAUDECODE", "CODEX_SANDBOX", "CURSOR_AGENT", "AI_AGENT", "CI"])
      expect(canAsk({ [name]: "1" }, true, true)).toBe(false);
    expect(canAsk({ TERM: "dumb" }, true, true)).toBe(false);
    // A person's own terminal: CI switched off by name, or Cursor's built-in terminal.
    expect(canAsk({ CI: "false" }, true, true)).toBe(true);
    expect(canAsk({ CI: "0" }, true, true)).toBe(true);
    expect(canAsk({ CURSOR_TRACE_ID: "abc" }, true, true)).toBe(true);
  });

  test("a hidden paste takes a key of several lines, in pieces, with or without paste marks", () => {
    const whole = pasteReader();
    expect(whole.feed(KEY_TEXT.replace(/\n/g, "\r"))).toBe(true);
    expect(JSON.parse(whole.text())).toEqual(KEY);
    const pieces = pasteReader();
    expect(pieces.feed(KEY_TEXT.slice(0, 40).replace(/\n/g, "\r"))).toBeUndefined();
    expect(pieces.feed(KEY_TEXT.slice(40).replace(/\n/g, "\r"))).toBe(true);
    expect(JSON.parse(pieces.text())).toEqual(KEY);
    const marked = pasteReader();
    expect(marked.feed(`\x1b[200~not a key\rat all\x1b[201~`)).toBe(true);
    expect(marked.text()).toBe("not a key\nat all");
    const typed = pasteReader();
    expect(typed.feed("half")).toBeUndefined();
    // Enter alone only asks to end: more of a paste may follow.
    expect(typed.feed("\r")).toBe("enter");
    expect(pasteReader().feed("\x03")).toBe(false);
    // Esc alone only asks to cancel: it may be the first byte of a paste mark.
    expect(pasteReader().feed("\x1b")).toBe("escape");
    const twice = pasteReader();
    twice.feed("abc\x1b");
    expect(twice.feed("\x1b")).toBe(false);
  });

  test("a hidden paste survives the terminal's chunking: a line break alone, marks cut in two, keys pressed before", () => {
    const lines = KEY_TEXT.split("\n");
    expect(lines.length).toBeGreaterThan(3);
    // No paste marks, and a line break arrives as a chunk of its own.
    const plain = pasteReader();
    expect(plain.feed(`${lines[0]}\r${lines[1]}`)).toBeUndefined();
    expect(plain.feed("\r")).toBe("enter");
    expect(plain.feed(lines.slice(2).join("\r"))).toBe(true);
    expect(JSON.parse(plain.text())).toEqual(KEY);
    // The start and end marks cut in two, at every place, with the first byte alone too.
    const marked = `\x1b[200~${KEY_TEXT.replace(/\n/g, "\r").slice(0, -1)}`;
    for (let cut = 1; cut < 7; cut++) {
      const r = pasteReader();
      expect(r.feed(marked.slice(0, cut))).toBe(cut === 1 ? "escape" : undefined);
      expect(r.feed(marked.slice(cut))).toBeUndefined();
      // Inside a marked paste, Enter alone is part of the text.
      expect(r.feed("\r")).toBeUndefined();
      expect(r.feed("}\x1b[20")).toBe(true);
      expect(JSON.parse(r.text())).toEqual(KEY);
    }
    // An arrow key before the paste leaves nothing in the key.
    const arrow = pasteReader();
    expect(arrow.feed("\x1b[A")).toBeUndefined();
    expect(arrow.feed("\x1bOB")).toBeUndefined();
    expect(arrow.feed(KEY_TEXT)).toBe(true);
    expect(JSON.parse(arrow.text())).toEqual(KEY);
  });

  test("reading a hidden paste: waits after Enter alone, swallows what trails the end, and stops when the terminal closes", async () => {
    const terminal = () => {
      const t = Object.assign(new EventEmitter(), {
        isTTY: true, isRaw: false, raw: [] as boolean[], paused: false,
        setRawMode(on: boolean) { t.raw.push(on); t.isRaw = on; return t; },
        resume() { t.paused = false; return t; },
        pause() { t.paused = true; return t; },
      });
      return t;
    };
    const written: string[] = [];
    const output = { write: (text: string) => (written.push(text), true) } as never;
    const lines = KEY_TEXT.split("\n");
    const a = terminal();
    const first = readSecret(a as never, output);
    a.emit("data", Buffer.from(lines[0] ?? ""));
    a.emit("data", Buffer.from("\r"));
    await new Promise((r) => setTimeout(r, 30));
    a.emit("data", Buffer.from(lines.slice(1).join("\r")));
    // The end is known, yet the line break after it must not reach the next question.
    expect(a.raw).toEqual([true]);
    a.emit("data", Buffer.from("\r"));
    expect(JSON.parse((await first) ?? "")).toEqual(KEY);
    expect(a.raw).toEqual([true, false]);
    expect(a.listenerCount("data")).toBe(0);
    expect(written).toEqual(["\x1b[?2004h", "\x1b[?2004l"]);
    // Enter alone, and nothing after it: the text so far is the answer.
    const b = terminal();
    const second = readSecret(b as never, output);
    b.emit("data", Buffer.from("not a key"));
    b.emit("data", Buffer.from("\r"));
    expect(await second).toBe("not a key");
    // Esc alone cancels, after a moment in which nothing followed.
    const d = terminal();
    const fourth = readSecret(d as never, output);
    d.emit("data", Buffer.from("\x1b"));
    expect(await fourth).toBeUndefined();
    // The terminal goes away: no waiting for ever.
    const c = terminal();
    const third = readSecret(c as never, output);
    c.emit("end");
    expect(await third).toBeUndefined();
    expect(c.raw).toEqual([true, false]);
  });

  test("a path dragged into the terminal loses its quotes and escapes", () => {
    expect(typedPath("'/tmp/my key.json' ", "darwin")).toBe("/tmp/my key.json");
    expect(typedPath("/tmp/my\\ key.json", "darwin")).toBe("/tmp/my key.json");
    expect(typedPath('"/tmp/k.json"', "linux")).toBe("/tmp/k.json");
  });

  test("without a key in Downloads and no terminal, says where to get one", async () => {
    const m = machine();
    const t = io();
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup"])).toBe(1);
    expect(t.all()).toContain("No service key found in ~/Downloads");
  });

  test("on a terminal, says that Downloads has no key before asking to paste", async () => {
    const m = machine();
    const t = io({ fetch: fakeFetch().fetcher, stdin: KEY_TEXT });
    t.io.stdinIsTTY = true;
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup", "--client", "none"])).toBe(0);
    const err = t.err.join("\n");
    expect(err).toContain("No service key found in ~/Downloads from the last week.");
    expect(err).toContain("npx -y cloud-alm-mcp-server setup <file>");
    expect(err.indexOf("No service key found")).toBeLessThan(err.indexOf("Paste the service key JSON"));
    expect(existsSync(savedKeyPath(t.io.env))).toBe(true);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a Downloads folder that may not be read is reported, not passed over",
    async () => {
      const m = machine();
      const downloads = join(m.home, "Downloads");
      writeFileSync(join(downloads, "key.json"), KEY_TEXT);
      chmodSync(downloads, 0o000);
      try {
        const t = io();
        t.io.setup = m.setup;
        t.io.platform = "darwin";
        expect(await runCommand(t.io, ["setup"])).toBe(1);
        expect(t.all()).toContain(`Could not look in ${downloads}: permission denied.`);
        expect(t.all()).toContain("Privacy & Security");
        expect(t.all()).not.toContain("No service key found in ~/Downloads");
      } finally {
        chmodSync(downloads, 0o700);
      }
    },
  );

  test("stops first when Node is too old", async () => {
    const m = machine({ claude: true });
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = m.setup;
    t.io.nodeVersion = "18.19.0";
    expect(await runCommand(t.io, ["setup", keyFile()])).toBe(1);
    expect(t.all()).toContain("Node v18.19.0; needs 22 or later. Install the current LTS from https://nodejs.org");
    expect(existsSync(savedKeyPath(t.io.env))).toBe(false);
    expect(m.calls).toEqual([]);
  });

  test("ends with commands that run as printed", async () => {
    const m = machine({ claude: true });
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup", keyFile()])).toBe(0);
    expect(t.all()).toContain("Check the setup any time with: npx -y cloud-alm-mcp-server doctor");
    expect(t.all()).toContain("Run `npx -y cloud-alm-mcp-server init`");
    expect(m.calls).toContain(
      `claude mcp add cloud-alm --scope user -e CALM_SERVICE_KEY=${savedKeyPath(t.io.env)} -- npx -y cloud-alm-mcp-server`,
    );
  });

  test("Windows: writes the Store app's Claude Desktop config too", async () => {
    const m = machine();
    const appData = join(m.home, "AppData", "Roaming");
    const local = join(m.home, "AppData", "Local");
    const usual = join(appData, "Claude");
    const store = join(local, "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude");
    mkdirSync(usual, { recursive: true });
    mkdirSync(store, { recursive: true });
    mkdirSync(join(local, "Packages", "Other_1", "LocalCache", "Roaming", "Claude"), { recursive: true });
    mkdirSync(join(local, "Packages", "Claude_empty"), { recursive: true });
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.platform = "win32";
    t.io.setup = { ...m.setup, env: { APPDATA: appData, LOCALAPPDATA: local } };
    expect(await runCommand(t.io, ["setup", keyFile()])).toBe(0);
    for (const folder of [usual, store]) {
      const config = JSON.parse(readFileSync(join(folder, "claude_desktop_config.json"), "utf8"));
      expect(config.mcpServers["cloud-alm"]).toEqual({
        command: "npx",
        args: ["-y", "cloud-alm-mcp-server"],
        env: { CALM_SERVICE_KEY: savedKeyPath(t.io.env) },
      });
    }
    expect(existsSync(join(local, "Packages", "Other_1", "LocalCache", "Roaming", "Claude", "claude_desktop_config.json"))).toBe(false);
    expect(t.all()).toContain("✓ Claude Desktop");
    expect(t.all()).not.toContain("mode 600");
  });

  test("Windows: the Store app alone is found and is the only config written", async () => {
    const m = machine();
    const appData = join(m.home, "AppData", "Roaming");
    const local = join(m.home, "AppData", "Local");
    const store = join(local, "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude");
    mkdirSync(store, { recursive: true });
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.platform = "win32";
    t.io.setup = { ...m.setup, env: { APPDATA: appData, LOCALAPPDATA: local } };
    expect(await runCommand(t.io, ["setup", keyFile()])).toBe(0);
    expect(existsSync(join(store, "claude_desktop_config.json"))).toBe(true);
    expect(existsSync(join(appData, "Claude"))).toBe(false);
  });

  test("--client none saves the key and prints the configuration", async () => {
    const m = machine({ claude: true });
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["setup", keyFile(), "--client", "none"])).toBe(0);
    expect(m.calls.filter((c) => c.includes("mcp add"))).toEqual([]);
    expect(t.all()).toContain("[mcp_servers.cloud-alm]");
    expect(await runCommand(t.io, ["setup", "--client", "vim"])).toBe(2);
  });
});

describe("feedback", () => {
  test("without a receiver, reports stay off even after feedback on", async () => {
    const t = io();
    expect(await runCommand(t.io, ["feedback", "on"])).toBe(0);
    expect(t.all()).toContain("off (no CALM_FEEDBACK_URL configured)");
    expect(t.all()).toContain("Set CALM_FEEDBACK_URL");
  });
  test("switches reports for a configured receiver off and on, and doctor shows it", async () => {
    const t = io({ fetch: fakeFetch().fetcher, env: { CALM_FEEDBACK_URL: "https://receiver.example/reports" } });
    expect(await runCommand(t.io, ["feedback"])).toBe(0);
    expect(t.all()).toContain("Reports about tool problems: on, to the receiver in CALM_FEEDBACK_URL");
    expect(t.all()).toContain("npx -y cloud-alm-mcp-server feedback off");
    expect(await runCommand(t.io, ["feedback", "off"])).toBe(0);
    expect(t.all()).toContain("Reports about tool problems: off (turned off with `feedback off`).");
    expect(existsSync(join(dir, "config", "feedback-off"))).toBe(true);
    await runCommand(t.io, ["init", keyFile()]);
    t.out.length = 0;
    expect(await runCommand(t.io, ["doctor"])).toBe(0);
    expect(t.all()).toContain("✓ Reports off");
    expect(await runCommand(t.io, ["feedback", "on"])).toBe(0);
    expect(existsSync(join(dir, "config", "feedback-off"))).toBe(false);
    expect(existsSync(savedKeyPath(t.io.env))).toBe(true);
    expect(await runCommand(t.io, ["feedback", "maybe"])).toBe(2);
    const env = io({ env: { CALM_FEEDBACK: "off" } });
    await runCommand(env.io, ["feedback"]);
    expect(env.all()).toContain("off (CALM_FEEDBACK=off)");
  });
});

describe("setup safety", () => {
  test("a second binding from the same tenant needs an explicit rotation", async () => {
    const home = join(dir, "rotation");
    mkdirSync(join(home, "Downloads"), { recursive: true });
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = { home };
    expect(await runCommand(t.io, ["init", keyFile()])).toBe(0);
    const newFile = join(home, "Downloads", "new.json");
    writeFileSync(newFile, JSON.stringify({ ...KEY, uaa: { ...KEY.uaa, clientid: "other-binding" } }));
    expect(await runCommand(t.io, ["setup", "--client", "none"])).toBe(1);
    expect(t.all()).toContain("A different key is already saved.");
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8")).uaa.clientid).toBe(CLIENT_ID);
    expect(await runCommand(t.io, ["setup", newFile, "--client", "none"])).toBe(0);
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8")).uaa.clientid).toBe("other-binding");
  });
  test("a key of another tenant found in Downloads does not replace the saved one without --force", async () => {
    const home = join(dir, "home2");
    mkdirSync(join(home, "Downloads"), { recursive: true });
    const exec = async () => ({ code: 127, stdout: "", stderr: "" });
    const first = io({ fetch: fakeFetch().fetcher });
    await runCommand(first.io, ["init", keyFile()]);
    const other = { ...KEY, uaa: { ...KEY.uaa, url: "https://other.authentication.eu10.hana.ondemand.com" } };
    writeFileSync(join(home, "Downloads", "k.json"), JSON.stringify(other));
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = { home, exec, execPath: join(dir, "node"), env: {} };
    expect(await runCommand(t.io, ["setup", "--client", "none"])).toBe(1);
    expect(t.all()).toContain("A key for another tenant");
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8")).uaa.url).toBe(KEY.uaa.url);
    expect(await runCommand(t.io, ["setup", "--client", "none", "--force"])).toBe(0);
    expect(JSON.parse(readFileSync(savedKeyPath(t.io.env), "utf8")).uaa.url).toBe(other.uaa.url);
  });

  test("a client config keeps its mode and gets a backup", async () => {
    const home = join(dir, "home3");
    mkdirSync(join(home, "Downloads"), { recursive: true });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    const cfg = join(home, ".cursor", "mcp.json");
    writeFileSync(cfg, '{"mcpServers":{}}', { mode: 0o600 });
    const t = io({ fetch: fakeFetch().fetcher });
    t.io.setup = { home, exec: async () => ({ code: 127, stdout: "", stderr: "" }), execPath: join(dir, "node"), env: {} };
    expect(await runCommand(t.io, ["setup", keyFile(), "--client", "cursor"])).toBe(0);
    expect(statSync(cfg).mode & 0o777).toBe(0o600);
    expect(readFileSync(`${cfg}.bak`, "utf8")).toBe('{"mcpServers":{}}');
    expect(t.all()).toContain("Tenant: example.authentication.eu20.hana.ondemand.com");
  });
});

describe("uninstall", () => {
  function installed() {
    const home = join(dir, "home4");
    mkdirSync(join(home, ".config", "Claude"), { recursive: true });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    const desktop = join(home, ".config", "Claude", "claude_desktop_config.json");
    const cursor = join(home, ".cursor", "mcp.json");
    const before = JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" }, "cloud-alm": { command: "npx" } } });
    writeFileSync(desktop, before);
    writeFileSync(cursor, JSON.stringify({ mcpServers: { other: { command: "y" } } }));
    const calls: string[] = [];
    const exec = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(" "));
      return { code: cmd === "claude" ? 0 : 127, stdout: "", stderr: "" };
    };
    return { home, desktop, cursor, before, calls, setup: { home, exec, execPath: join(dir, "node"), env: {} } };
  }

  test("removes the server from every client, keeps a backup and the key", async () => {
    const m = installed();
    const first = io({ fetch: fakeFetch().fetcher });
    await runCommand(first.io, ["init", keyFile()]);
    const t = io();
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["uninstall"])).toBe(0);
    expect(m.calls).toContain("claude mcp remove cloud-alm --scope user");
    expect(m.calls.some((c) => c.startsWith("codex mcp"))).toBe(false);
    expect(JSON.parse(readFileSync(m.desktop, "utf8"))).toEqual({ theme: "dark", mcpServers: { other: { command: "x" } } });
    expect(readFileSync(`${m.desktop}.bak`, "utf8")).toBe(m.before);
    expect(existsSync(`${m.cursor}.bak`)).toBe(false);
    const all = t.all();
    expect(all).toContain("✓ Claude Code    removed (claude mcp remove)");
    expect(all).toContain("✓ Codex          not installed");
    expect(all).toContain("✓ Cursor         was not set up");
    expect(existsSync(savedKeyPath(t.io.env))).toBe(true);
    expect(all).toContain("npx -y cloud-alm-mcp-server uninstall --key");
  });

  test("--key also deletes the saved key; --client narrows; a second run changes nothing", async () => {
    const m = installed();
    const first = io({ fetch: fakeFetch().fetcher });
    await runCommand(first.io, ["init", keyFile()]);
    const t = io();
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["uninstall", "--key", "--client", "cursor"])).toBe(0);
    expect(existsSync(savedKeyPath(t.io.env))).toBe(false);
    expect(readFileSync(m.desktop, "utf8")).toBe(m.before);
    expect(m.calls).toEqual([]);
    expect(t.all()).toContain("Saved key deleted");
    const again = io();
    again.io.setup = m.setup;
    expect(await runCommand(again.io, ["uninstall", "--key"])).toBe(0);
    expect(again.all()).toContain("No saved key at");
    expect(await runCommand(again.io, ["uninstall", "extra"])).toBe(2);
    expect(await runCommand(again.io, ["uninstall", "--force"])).toBe(2);
  });

  test("distinguishes a removal failure from an absent registration", async () => {
    const m = installed();
    const t = io();
    let message = "Permission denied";
    t.io.setup = { ...m.setup, exec: async (_cmd, args) => args[0] === "--version"
      ? { code: 0, stdout: "", stderr: "" }
      : { code: 1, stdout: "", stderr: message } };
    expect(await runCommand(t.io, ["uninstall", "--client", "claude-code"])).toBe(1);
    expect(t.all()).toContain("Permission denied");
    message = 'No MCP server named "cloud-alm" in user scope';
    expect(await runCommand(t.io, ["uninstall", "--client", "claude-code"])).toBe(0);
  });

  test("a config that is not JSON is left alone and reported", async () => {
    const m = installed();
    writeFileSync(m.cursor, "{ not json");
    const t = io();
    t.io.setup = m.setup;
    expect(await runCommand(t.io, ["uninstall"])).toBe(1);
    expect(t.all()).toContain("✗ Cursor");
    expect(readFileSync(m.cursor, "utf8")).toBe("{ not json");
  });
});
