import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync, mkdtempSync } from "node:fs";
import path, { join, dirname, relative } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import lockfile from "proper-lockfile";
import { makeTempDir, makeJiti, withAgentDir } from "./__fixtures__/test-helpers.mjs";
import { tmpdir } from "node:os";
import { createJiti } from "jiti";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

const jiti = makeJiti(import.meta.url);

// mcp-config-file
const { readMcpConfigFile, loadSafeMcpConfig } = await jiti.import("./mcp-config-read.ts");
const { editMcpConfigFile, editMcpConfigFileSync, patchMcpServer } = await jiti.import("./mcp-config-file.ts");
const { saveMcpServer, updateMcpServer, removeMcpServer } = await jiti.import("./mcp-config.ts");
const { importSdkFile } = await jiti.import("./builtin-extensions.ts");
const validator = await importSdkFile("core/mcp-servers.js");
const sdk = await importSdkFile("extensions/mcp/config.js");

function temp(t) {
  const root = makeTempDir(t, "pi-web-mcp-config-");
  return root;
}
const add = (servers, name, value = { command: "node" }) =>
  Object.defineProperty(servers, name, { value, enumerable: true, configurable: true, writable: true });

test("MCP reads are bounded, regular-file-only, and never quote parse source", (t) => {
  const root = temp(t), path = join(root, "mcp.json");
  for (const source of ["{'TOP-SECRET': 1}", '{"key": "TOP-SECRET", nope}', "\uFEFF[]", "[]"]) {
    writeFileSync(path, source);
    assert.throws(() => readMcpConfigFile(path), (error) => !error.message.includes("TOP-SECRET"));
  }
  writeFileSync(path, " ".repeat(1024 * 1024 + 1));
  assert.throws(() => readMcpConfigFile(path), /1 MiB/);
  rmSync(path); mkdirSync(path);
  assert.throws(() => readMcpConfigFile(path), /regular file/);
  rmSync(path, { recursive: true });
  if (process.platform !== "win32") {
    assert.equal(spawnSync("mkfifo", [path]).status, 0);
    assert.throws(() => readMcpConfigFile(path), /regular file/);
  }
});

test("project links stay inside the project, global links remain user-controlled", async (t) => {
  const root = temp(t), project = join(root, "project"), outside = join(root, "outside");
  mkdirSync(project); mkdirSync(outside); mkdirSync(join(project, ".pi"));
  const external = join(outside, "mcp.json");
  writeFileSync(external, '{"mcpServers":{"s":{"command":"node"}}}');
  const path = join(project, ".pi", "mcp.json");
  symlinkSync(external, path);
  assert.throws(() => readMcpConfigFile(path, project), /outside/);
  await assert.rejects(editMcpConfigFile(path, (s) => add(s, "new"), project), /outside/);
  assert.equal(readFileSync(external, "utf8"), '{"mcpServers":{"s":{"command":"node"}}}');
  await editMcpConfigFile(path, (s) => add(s, "global"));
  assert.ok(lstatSync(path).isSymbolicLink(), "atomic replacement must preserve the link");
  rmSync(path); symlinkSync(join(outside, "missing.json"), path);
  assert.throws(() => readMcpConfigFile(path, project), /Dangling/);
  await editMcpConfigFile(path, (s) => add(s, "global-dangling"));
  assert.ok(lstatSync(path).isSymbolicLink());
  assert.ok(Object.hasOwn(readMcpConfigFile(join(outside, "missing.json")).document.mcpServers, "global-dangling"));
  if (process.platform !== "win32") assert.equal(statSync(join(outside, "missing.json")).mode & 0o777, 0o600);
  rmSync(join(project, ".pi"), { recursive: true });
  symlinkSync(outside, join(project, ".pi"));
  assert.throws(() => readMcpConfigFile(path, project), /outside/);
});

test("safe loader matches SDK precedence, aliases, conflicts, overrides, and project auth rules", (t) => {
  const root = temp(t), agentDir = join(root, "agent"), cwd = join(root, "project");
  mkdirSync(agentDir); mkdirSync(join(cwd, ".pi"), { recursive: true });
  const global = { $schema: "https://pi.dev/schemas/mcp.schema.json", autoEnableCodemode: false, mcpServers: {
    base: { command: "node", env: { TOKEN: "${OTHER}" }, exposure: "codemode-deferred", protocol: "2026-07-28" },
    replaced: { command: "node" }, same_name: { command: "node" }, constructor: { command: "node" },
  } };
  const project = { autoEnableCodemode: true, mcpServers: {
    base: { enabled: false }, replaced: { url: "https://example.test/mcp" },
    "same-name": { command: "node" }, invalid: null,
    forbidden: { url: "https://example.test/mcp", auth: { provider: "p" } },
  } };
  writeFileSync(join(agentDir, "mcp.json"), "\uFEFF" + JSON.stringify(global)); // BOM: Windows PowerShell 5.1
  writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify(project));
  for (const projectTrusted of [false, true]) {
    const options = { agentDir, cwd, projectTrusted };
    const actual = loadSafeMcpConfig(options, validator), expected = sdk.loadMcpConfig(options);
    assert.deepEqual(actual.servers, expected.servers);
    assert.equal(actual.autoEnableCodemode, expected.autoEnableCodemode);
    assert.deepEqual(actual.errors, expected.errors);
  }
  writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`s${i}`, { command: "node" }])) }));
  const loaded = loadSafeMcpConfig({ agentDir, cwd, projectTrusted: true }, validator);
  assert.match(loaded.errors.join(), /200 servers/);
  assert.equal(loaded.servers.length, 4, "bad project files must not hide global servers");
});

test("session loading refuses unsafe OAuth before the SDK's direct sign-in path", async (t) => {
  const agentDir = temp(t);
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {
    unsafe: { url: "https://unused.invalid/mcp", oauth: { clientSecret: "${PI_WEB_PASSWORD}" } },
    safe: { command: "node" },
  } }));
  const options = { agentDir, cwd: agentDir, projectTrusted: false };
  assert.equal(loadSafeMcpConfig(options, validator).servers.length, 2, "Settings keeps unsafe entries editable");
  const loaded = loadSafeMcpConfig(options, validator, await importSdkFile("core/resolve-config-value.js"));
  assert.deepEqual(loaded.servers.map((s) => s.name), ["safe"]);
  assert.match(loaded.errors.join(), /PI_WEB_PASSWORD/);
});

test("writes preserve SDK bytes/unknown keys, use atomic replacement, and refuse broken files", async (t) => {
  const root = temp(t);
  // A leading BOM (Windows PowerShell 5.1) is read like the SDK and dropped on write, like the SDK.
  for (const [indent, bom] of [[2, ""], [4, ""], ["\t", ""], [2, "\uFEFF"]]) {
    const original = bom + JSON.stringify({ $schema: "https://pi.dev/schemas/mcp.schema.json", unknown: "keep", mcpServers: { s: { command: "node", enabled: false, protocol: "2026-07-28" } } }, null, indent) + "\n";
    const safePath = join(root, "safe.json"), sdkPath = join(root, "sdk.json");
    writeFileSync(safePath, original); writeFileSync(sdkPath, original);
    chmodSync(safePath, 0o640);
    const inode = statSync(safePath).ino;
    sdk.updateMcpServerConfig(sdkPath, "s", { enabled: true, exposure: "direct" });
    await editMcpConfigFile(safePath, (s) => patchMcpServer(s, "s", { enabled: true, exposure: "direct" }));
    assert.equal(readFileSync(safePath, "utf8"), readFileSync(sdkPath, "utf8"));
    assert.notEqual(statSync(safePath).ino, inode);
    if (process.platform !== "win32") assert.equal(statSync(safePath).mode & 0o777, 0o640);
  }
  const path = join(root, "broken.json"), source = "{'TOP-SECRET': 123}";
  writeFileSync(path, source);
  await assert.rejects(editMcpConfigFile(path, (s) => add(s, "new")), /invalid JSON/);
  assert.equal(readFileSync(path, "utf8"), source);
  assert.ok(!readdirSync(root).some((name) => name.endsWith(".tmp")));
});

test("public Settings writes and SDK sync edits use own properties, including prototype names", async (t) => {
  const agentDir = temp(t), path = join(agentDir, "mcp.json");
  const prototype = Object.getOwnPropertyDescriptors(Object.prototype);
  for (const name of ["__proto__", "constructor", "toString"]) {
    await assert.rejects(updateMcpServer({ cwd: null, scope: "global", name, enabled: false }, agentDir), /No MCP server/);
    await saveMcpServer({ cwd: null, scope: "global", name, config: { command: "node" } }, agentDir);
    await updateMcpServer({ cwd: null, scope: "global", name, enabled: false }, agentDir);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).mcpServers[name].enabled, false);
    editMcpConfigFileSync(path, (s) => patchMcpServer(s, name, { enabled: true }));
    await removeMcpServer({ cwd: null, scope: "global", name }, agentDir);
  }
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), prototype);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  await saveMcpServer({ cwd: null, scope: "global", name: "old", config: { command: "node" } }, agentDir);
  await saveMcpServer({ cwd: null, scope: "global", name: "new", previousName: "old", config: { command: "node" } }, agentDir);
  assert.deepEqual(Object.keys(readMcpConfigFile(path).document.mcpServers), ["new"]);
});

test("a link changed while waiting for the lock never writes under the wrong lock", async (t) => {
  const root = temp(t), first = join(root, "first.json"), second = join(root, "second.json"), link = join(root, "mcp.json");
  writeFileSync(first, "{}"); writeFileSync(second, "{}"); symlinkSync(first, link);
  const release = await lockfile.lock(first);
  const pending = editMcpConfigFile(link, (s) => add(s, "wrong-file"));
  const refused = assert.rejects(pending, /path changed/);
  rmSync(link); symlinkSync(second, link);
  await release(); await refused;
  assert.equal(readFileSync(first, "utf8"), "{}");
  assert.equal(readFileSync(second, "utf8"), "{}");
});

test("locks serialize concurrent updates and wait for another holder", async (t) => {
  const root = temp(t), path = join(root, "mcp.json");
  const release = await lockfile.lock(path, { realpath: false });
  const pending = editMcpConfigFile(path, (s) => add(s, "first"));
  setTimeout(() => void release(), 150);
  await pending;
  await Promise.all(Array.from({ length: 12 }, (_, i) => editMcpConfigFile(path, (s) => add(s, `s${i}`))));
  assert.equal(Object.keys(readMcpConfigFile(path).document.mcpServers).length, 13);
  assert.deepEqual(readdirSync(root), ["mcp.json"]);
});

test("enabled: null drops an override's switch and the override once it is empty", async (t) => {
  const agentDir = temp(t), cwd = temp(t), path = join(cwd, ".pi", "mcp.json");
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { g: { command: "node", enabled: false } } }));
  const read = () => JSON.parse(readFileSync(path, "utf8")).mcpServers;
  await updateMcpServer({ cwd, scope: "project", name: "g", override: true, enabled: true }, agentDir);
  assert.deepEqual(read(), { g: { enabled: true } });
  await updateMcpServer({ cwd, scope: "project", name: "g", override: true, enabled: null }, agentDir);
  assert.deepEqual(read(), {});
  await updateMcpServer({ cwd, scope: "project", name: "g", override: true, enabled: true, exposure: "direct" }, agentDir);
  await updateMcpServer({ cwd, scope: "project", name: "g", override: true, enabled: null }, agentDir);
  assert.deepEqual(read(), { g: { exposure: "direct" } }, "other overridden settings stay");
  writeFileSync(path, JSON.stringify({ mcpServers: {} }));
  await updateMcpServer({ cwd, scope: "project", name: "g", override: true, enabled: null, exposure: "direct" }, agentDir);
  assert.deepEqual(read(), { g: { exposure: "direct" } }, "fields sent with null are applied to a new override");
  await assert.rejects(updateMcpServer({ cwd, scope: "project", name: "g", enabled: null }, agentDir), /requires override/);
  await saveMcpServer({ cwd, scope: "project", name: "own", config: { command: "node", enabled: false } }, agentDir);
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { g: { command: "node" }, own: { command: "node" } } }));
  await assert.rejects(updateMcpServer({ cwd, scope: "project", name: "own", override: true, enabled: null }, agentDir), /own server/);
});

// mcp-discovery-state
const { describeMcpServer, mcpNeedsCodemode, MASK, redactArgs } = await jiti.import("./mcp-view.ts");
const server = { name: "docs", scope: "global", enabled: true, exposure: "codemode", toolExposure: {} };
function settings(names = ["mcp", "codemode"], extra = {}) {
  return { builtins: ["mcp", "codemode", "tool-search"].map((name) => ({ name, enabled: names.includes(name) })), servers: [server], autoEnableCodemode: false, ...extra };
}

test("only enabled, unreplaced servers with discovery exposure need the warning", () => {
  const config = settings();
  assert.equal(mcpNeedsCodemode(server, config, false), true);
  for (const exposure of ["direct", "hidden"]) {
    assert.equal(mcpNeedsCodemode({ ...server, exposure }, config, false), false);
    assert.equal(mcpNeedsCodemode({ ...server, exposure, toolExposure: { lookup: "deferred" } }, config, false), true);
  }
  for (const extra of [{ enabled: false }, { overridden: true }]) {
    assert.equal(mcpNeedsCodemode({ ...server, ...extra }, config, false), false);
  }
  assert.equal(mcpNeedsCodemode(server, settings([]), false), false, "MCP-off has its own actionable notice");
});

test("either discovery tool suffices, including automatic activation by another server", () => {
  assert.equal(mcpNeedsCodemode(server, settings(), true), false);
  assert.equal(mcpNeedsCodemode(server, settings(["mcp"]), true), true, "a selected tool with its extension disabled is unavailable");
  assert.equal(mcpNeedsCodemode(server, settings(["mcp", "tool-search"]), false), false);
  assert.equal(mcpNeedsCodemode(server, settings(undefined, { autoEnableCodemode: undefined }), false), false);
  const deferred = { ...server, exposure: "deferred" };
  assert.equal(mcpNeedsCodemode(deferred, settings(undefined, { autoEnableCodemode: undefined, servers: [deferred] }), false), true);
  assert.equal(mcpNeedsCodemode(deferred, settings(undefined, { autoEnableCodemode: undefined, servers: [deferred, server] }), false), false);
  assert.equal(mcpNeedsCodemode(deferred, settings(undefined, { autoEnableCodemode: undefined, servers: [deferred, { ...server, enabled: false }] }), false), true);
});

test("describeMcpServer surfaces configured protocol version without leaking secrets", () => {
  const parsers = { getConfigValueEnvVarNames: () => [], isCommandConfigValue: () => false };
  assert.equal(describeMcpServer({ url: "https://example.test/mcp", protocol: "2026-07-28" }, parsers).protocol, "2026-07-28");
  assert.equal(describeMcpServer({ command: "node" }, parsers).protocol, undefined);
});

// mcp-draft
const { parseMcpDraft } = await jiti.import("./mcp-draft.ts");

test("a draft is one config, a name map, or a pasted mcpServers block", () => {
  assert.deepEqual(parseMcpDraft("fs", '{"command":"npx"}'), [["fs", { command: "npx" }]]);
  assert.deepEqual(parseMcpDraft("", '{"mcpServers":{"a":{"url":"u"},"b":{"command":"c"}}}'), [["a", { url: "u" }], ["b", { command: "c" }]]);
  assert.deepEqual(parseMcpDraft("mine", '{"a":{"url":"u"}}'), [["mine", { url: "u" }]]);
  assert.throws(() => parseMcpDraft("x", "[]"));
  assert.throws(() => parseMcpDraft("x", "{}"));
});

// mcp-import
const configuredJiti = makeJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { parseMcpPaste } = await configuredJiti.import("./mcp-import.ts");
const { importSdkFile: mcpImportImportSdkFile } = await configuredJiti.import("./builtin-extensions.ts");
const { validateMcpServerConfig } = await mcpImportImportSdkFile("core/mcp-servers.js");
const { runMcpCommand } = await mcpImportImportSdkFile("extensions/mcp/cli.js");
const deps = { validateMcpServerConfig, runMcpCommand };
const parse = (text) => parseMcpPaste(text, deps);

function success(result) {
  assert.ok(!("error" in result), JSON.stringify(result));
  return result;
}

function fixture(t) {
  const root = makeTempDir(t, "pi-web-mcp-import-test-");
  return root;
}

test("URL: derives a pi-safe hostname name and supplies http for localhost", async () => {
  assert.deepEqual(success(await parseMcpPaste("https://mcp.sentry.dev/mcp")), {
    servers: [{ name: "sentry", config: { url: "https://mcp.sentry.dev/mcp" } }], notes: [],
  });
  assert.deepEqual(success(await parse("localhost:3000/mcp")).servers, [
    { name: "localhost", config: { url: "http://localhost:3000/mcp" } },
  ]);
  assert.match(success(await parse("https://my.host.example/mcp")).servers[0].name, /^[A-Za-z0-9_-]+$/);
});

test("command: splits quotes and escapes, takes env prefixes, and never expands or executes", async (t) => {
  const root = fixture(t), marker = join(root, "never-run");
  const command = `TOKEN='!touch ${marker}' REF='\${TOKEN}' RAW=$TOKEN npx -y @modelcontextprotocol/server-filesystem '/a b' c\\ d "" "x\\qy" \\\n"$(touch ${marker})"`;
  assert.deepEqual(success(await parse(command)), {
    servers: [{ name: "filesystem", config: {
      command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/a b", "c d", "", "x\\qy", `$(touch ${marker})`],
      env: { TOKEN: `!touch ${marker}`, REF: "${TOKEN}", RAW: "$TOKEN" },
    } }], notes: [],
  });
  for (const [text, name, executable, args] of [
    ["npx -y @scope/server-foo arg", "foo", "npx", ["-y", "@scope/server-foo", "arg"]],
    ["uvx foo", "foo", "uvx", ["foo"]],
    ["docker run --rm -i vendor/server-foo", "foo", "docker", ["run", "--rm", "-i", "vendor/server-foo"]],
  ]) {
    assert.deepEqual(success(await parse(text)).servers, [{ name, config: { command: executable, args } }]);
  }
  assert.equal(existsSync(marker), false);
  for (const invalid of ["npx 'unfinished", "uvx foo\\", "KEY=value"]) assert.ok("error" in await parse(invalid));
});

test("environment prefixes configure plain servers but not a CLI's added server", async () => {
  for (const cli of ["pi", "claude", "npx pi"]) {
    const result = success(await parse(`A=1 env B=2 ${cli} mcp add files -- node server.js`));
    assert.deepEqual(result.servers, [{ name: "files", config: { command: "node", args: ["server.js"] } }]);
  }
  const plain = success(await parse("A=1 env B='2=3' node server.js"));
  assert.deepEqual(plain.servers[0].config, { command: "node", args: ["server.js"], env: { A: "1", B: "2=3" } });
  for (const text of ["env -i node", "A=1 env -u B pi mcp add files -- node"]) {
    assert.match((await parse(text)).error, /env options/);
  }
});

test("agent CLI lines other than their MCP servers cannot fall through to a runnable server entry", async () => {
  for (const text of ["pi mcp remove foo", "env claude mcp remove x", "FOO=1 env BAR=2 codex mcp list",
    "pi install npm:x", "env npx -y pi uninstall x", "bunx @openai/codex@latest mcp login",
    "pnpx @earendil-works/pi-coding-agent update", "A=1 npx claude mcp remove x", "pi auth logout demo",
    "/usr/bin/env pi mcp remove x", "npm exec -- pi mcp remove x", "pnpm dlx @anthropic-ai/claude-code mcp remove x", "npx pi status",
    "npm --silent exec -- @earendil-works/pi-coding-agent mcp list", "npm exec --workspace web -- @earendil-works/pi-coding-agent mcp list",
    "claude mcp add demo -- pi mcp list"]) {
    assert.match((await parse(text)).error, /command is not an MCP server command/, text);
  }
  assert.match((await parse("gemini mcp add x")).error, /Importing `gemini mcp add` is not supported/);
  assert.deepEqual(success(await parse("TOKEN=1 claude mcp serve")).servers, [{ name: "claude", config: { command: "claude", args: ["mcp", "serve"], env: { TOKEN: "1" } } }]);
  assert.equal(success(await parse("codex mcp-server")).servers[0].config.command, "codex");
});

test("pi mcp add: uses the SDK grammar, including npx pi, headers, OAuth and literal values", async () => {
  const text = 'npx pi mcp add docs --url https://example.com/mcp --header "X-Token=$TOKEN" --bearer-token-env-var DOCS_TOKEN --oauth-client-secret "!printf secret" --description "Some docs"';
  assert.deepEqual(success(await parse(text)).servers, [{ name: "docs", config: {
    url: "https://example.com/mcp", headers: { "X-Token": "$TOKEN", Authorization: "Bearer ${DOCS_TOKEN}" },
    oauth: { clientSecret: "!printf secret" }, description: "Some docs",
  } }]);
});

test("Claude mcp add: maps transport, env, headers, scope and -- without eating command flags", async () => {
  assert.deepEqual(success(await parse('claude mcp add -s project -e TOKEN="a=b c" --env REF=\'${TOKEN}\' files -- npx -y @scope/server-filesystem --env literal')), {
    servers: [{ name: "files", config: { command: "npx", args: ["-y", "@scope/server-filesystem", "--env", "literal"], env: { TOKEN: "a=b c", REF: "${TOKEN}" } } }],
    notes: ["Claude's --scope is ignored; choose the scope below."],
  });
  assert.deepEqual(success(await parse('claude mcp add docs --transport http --header "Authorization: Bearer ${TOKEN}" -H "X-URL: https://example.com:123" https://example.com/mcp')).servers, [{
    name: "docs", config: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TOKEN}", "X-URL": "https://example.com:123" } },
  }]);
  for (const text of ["claude mcp add -e BAD x node", "claude mcp add -t", "claude mcp add --unknown foo node", "claude mcp add -t ws x url", 'claude mcp add -H "K: V" x node']) {
    assert.ok("error" in await parse(text), text);
  }
});

test("JSON: single entry, name map, mcpServers and VS Code; preserve fields and warn without executing", async (t) => {
  const root = fixture(t), marker = join(root, "never-run");
  const entry = {
    type: "stdio", command: "npx", args: ["-y", "@scope/server-foo", "${input:path}"],
    env: { A: "${env:TOKEN}", B: "$TOKEN", C: `!touch ${marker}` },
    extra: { keep: true }, exposure: "codemode-deferred",
  };
  for (const document of [entry, { foo: entry }, { mcpServers: { foo: entry } }, { servers: { foo: entry }, inputs: [{ id: "path", type: "promptString" }] }]) {
    const result = success(await parse(JSON.stringify(document)));
    assert.deepEqual(result.servers, [{ name: "foo", config: { ...entry, env: { ...entry.env, A: "${TOKEN}" } } }]);
    assert.equal(result.notes.length, 2);
    assert.match(result.notes.join("\n"), /runs a command when the server starts/);
    assert.match(result.notes.join("\n"), /replace VS Code.*\$\{NAME\}/);
  }
  for (const type of ["http", "streamable-http"]) {
    const config = { type, url: "https://mcp.sentry.dev/mcp", headers: { A: "!printf token" }, oauth: { clientSecret: "!printf secret" }, unknown: 123 };
    const result = success(await parse(JSON.stringify(config)));
    assert.deepEqual(result.servers, [{ name: "sentry", config }]);
    assert.equal(result.notes.length, 1);
  }
  assert.equal(existsSync(marker), false);
});

test("JSON keeps supported pi protocol values and drops unsupported ones with a note", async () => {
  const url = "https://example.com/mcp";
  const result = success(await parse(JSON.stringify({ mcpServers: {
    current: { url, protocol: "2026-07-28" }, automatic: { command: "node", protocol: "auto" },
    unsupported: { url, protocol: "2025-11-25" }, malformed: { url, protocol: null },
  } })));
  assert.deepEqual(result.servers, [
    { name: "current", config: { url, protocol: "2026-07-28" } },
    { name: "automatic", config: { command: "node", protocol: "auto" } },
    { name: "unsupported", config: { url } },
    { name: "malformed", config: { url } },
  ]);
  assert.equal(result.notes.length, 2);
  for (const [index, name] of ["unsupported", "malformed"].entries()) {
    assert.match(result.notes[index], new RegExp(name + '.*dropped invalid "protocol"'));
  }
});

test("pi -l and --local keep BOTH paths inside one disposable dir and leave the real cwd untouched", async () => {
  const realPath = join(process.cwd(), ".pi", "mcp.json");
  const before = existsSync(realPath) ? readFileSync(realPath, "utf8") : null;
  for (const flag of ["-l", "--local"]) {
    let root;
    const result = await parseMcpPaste(`pi mcp add ${flag} local --env 'TOKEN=\${TOKEN}' -- npx -y @scope/server-foo`, {
      validateMcpServerConfig,
      runMcpCommand: async (args, options) => {
        root = dirname(options.cwd);
        assert.notEqual(options.cwd, process.cwd());
        assert.equal(dirname(options.agentDir), root);
        assert.ok(!relative(root, options.cwd).startsWith(".."));
        assert.deepEqual(args.slice(0, 2), ["add", flag]);
        const code = await runMcpCommand(args, options);
        assert.equal(existsSync(join(options.cwd, ".pi", "mcp.json")), true);
        return code;
      },
    });
    assert.deepEqual(success(result).servers, [{ name: "local", config: { command: "npx", args: ["-y", "@scope/server-foo"], env: { TOKEN: "${TOKEN}" } } }]);
    assert.equal(existsSync(root), false);
    assert.equal(existsSync(realPath) ? readFileSync(realPath, "utf8") : null, before);
  }
});

test("pi --help returns an error despite exit 0, and temp files are removed on every failure", async () => {
  let root;
  const capture = async (args, options) => { root = dirname(options.cwd); return runMcpCommand(args, options); };
  assert.match((await parseMcpPaste("pi mcp add --help", { ...deps, runMcpCommand: capture })).error, /did not create a server entry/);
  assert.equal(existsSync(root), false);
  assert.match((await parseMcpPaste("pi mcp add bad --unknown", { ...deps, runMcpCommand: capture })).error, /Unknown option --unknown/);
  assert.equal(existsSync(root), false);
  const failure = await parseMcpPaste("pi mcp add bad -- node", { ...deps, runMcpCommand: async (_, options) => {
    root = dirname(options.cwd);
    throw new Error("SDK failed");
  } });
  assert.equal(failure.error, "SDK failed");
  assert.equal(existsSync(root), false);
});

test("SSE is rejected with migration advice in Claude commands and JSON", async () => {
  for (const text of ['claude mcp add -t sse old https://example.com/sse', '{"old":{"type":"sse","url":"https://example.com/sse"}}']) {
    const result = await parse(text);
    assert.match(result.error, /streamable HTTP/);
    assert.match(result.error, /\/mcp instead of \/sse/);
  }
});

test("multi-server JSON validates every entry, skips invalid entries in notes, and keeps unknown keys", async () => {
  const good = { command: "node", extra: ["preserved"] };
  const map = { good, invalid: { command: "node", args: "bad" }, old: { type: "sse", url: "https://example.com/sse" }, "bad name": good, notObject: null };
  const calls = [];
  const result = success(await parseMcpPaste(JSON.stringify({ mcpServers: map }), {
    validateMcpServerConfig: (name, config) => { calls.push(name); return validateMcpServerConfig(name, config); },
  }));
  assert.deepEqual(calls, Object.keys(map));
  assert.deepEqual(result.servers, [{ name: "good", config: good }]);
  assert.equal(result.notes.length, 4);
  assert.ok(result.notes.includes(validateMcpServerConfig("invalid", map.invalid)));
  assert.match(result.notes.join("\n"), /bad name/);
  assert.match(result.notes.join("\n"), /notObject/);
  for (const text of ["", "{}", "[]", "{bad json", '{"command":42}', '{"url":"ftp://example.com"}']) assert.ok("error" in await parse(text), text);
});

test("POST import guards origin and JSON content, bounds streamed bytes, and validates text", async () => {
  const { POST } = await configuredJiti.import("../app/api/mcp/import/route.ts");
  const request = (body, headers = {}) => new Request("http://localhost/api/mcp/import", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json", ...headers }, body,
  });
  assert.equal((await POST(request('{"text":"uvx foo"}', { origin: "https://evil.example" }))).status, 403);
  assert.equal((await POST(request('{"text":"uvx foo"}', { host: "evil.example" }))).status, 403);
  assert.equal((await POST(request('{}', { "content-type": "text/plain" }))).status, 415);
  for (const body of ["{", "null", "[]", "{}", '{"text":1}']) assert.equal((await POST(request(body))).status, 400);
  assert.equal((await POST(request(JSON.stringify({ text: "é".repeat(128 * 1024) })))).status, 413);
  const streamed = new Request("http://localhost/api/mcp/import", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json", "content-length": "1" }, duplex: "half",
    body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(256 * 1024)); controller.enqueue(new Uint8Array(1)); controller.close(); } }),
  });
  assert.equal((await POST(streamed)).status, 413);
  const result = await POST(request('{"text":"https://mcp.sentry.dev/mcp"}'));
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).servers, [{ name: "sentry", config: { url: "https://mcp.sentry.dev/mcp" } }]);
});

// mcp-transport
const { safeMcpTransportFactory } = await jiti.import("./mcp-transport.ts");
const { loadSafeMcpTransport } = await jiti.import("./builtin-extensions.ts");
const parsers = await importSdkFile("core/resolve-config-value.js");

test("password references are refused BEFORE SDK resolution, across every resolved field", () => {
  let calls = 0;
  const factory = safeMcpTransportFactory(() => { calls++; return {}; }, parsers, (transport) => transport);
  for (const value of ["${PI_WEB_PASSWORD}", "$PI_WEB_PASSWORD", "Bearer ${pi_web_password}", "!printenv PI_WEB_PASSWORD"]) {
    for (const config of [
      { command: "node", env: { X: value } },
      { url: "https://example.test/mcp", headers: { Authorization: value } },
      { url: "https://example.test/mcp", oauth: { clientSecret: value } },
      // SDK picks HTTP on url presence, even beside type: stdio.
      { type: "stdio", command: "node", url: "https://example.test/mcp", headers: { X: value } },
    ]) assert.throws(() => factory({ name: "s", config }, "/tmp"), /PI_WEB_PASSWORD/);
  }
  assert.equal(calls, 0);
  for (const value of ["$${PI_WEB_PASSWORD}", "$$PI_WEB_PASSWORD", "$!PI_WEB_PASSWORD", "ordinary literal"]) {
    factory({ name: "s", config: { command: "node", env: { X: value } } }, "/tmp");
  }
  assert.equal(calls, 4);
});

test("the production factory refuses interpolation and leaves process.env untouched", async (t) => {
  const previous = process.env.PI_WEB_PASSWORD;
  const sentinel = "task-c-secret";
  process.env.PI_WEB_PASSWORD = sentinel;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_PASSWORD;
    else process.env.PI_WEB_PASSWORD = previous;
  });
  const factory = await loadSafeMcpTransport();
  assert.throws(() => factory({ name: "s", config: { command: "node", env: { X: "${PI_WEB_PASSWORD}" } } }, "/tmp"), /PI_WEB_PASSWORD/);
  const transport = factory({ name: "s", config: { command: "node", env: { X: "safe", PI_WEB_PASSWORD: "explicit-not-host" } } }, "/tmp");
  assert.equal(transport.options.inheritEnv, false);
  assert.equal(transport.options.env.X, "safe");
  assert.equal(transport.options.env.PI_WEB_PASSWORD, "explicit-not-host");
  assert.ok(!Object.values(transport.options.env).includes(sentinel));
  assert.equal(process.env.PI_WEB_PASSWORD, sentinel);
});

// mcp-view

test("Smithery config arguments and JSON headers hide secrets in the Settings transport", () => {
  const args = ["--config", '{"braveApiKey":"BSAk3yValue","country":"US"}', '--config={\n  "apiKey":"secret"\n}',
    "--headers", '{"Authorization":"Bearer abc123","X-Trace":"on"}'];
  const redacted = ["--config", JSON.stringify({ braveApiKey: MASK, country: "US" }), `--config={"apiKey":"${MASK}"}`,
    "--headers", JSON.stringify({ Authorization: MASK, "X-Trace": "on" })];
  assert.deepEqual(redactArgs(args), redacted);
  assert.equal(describeMcpServer({ command: "smithery", args }, {}).transport, ["smithery", ...redacted].join(" "));
});

test("nested objects and arrays redact URLs and auth values without touching ordinary data", () => {
  const input = JSON.stringify([{ enabled: true, retries: 3, empty: null, country: 'U"S', db: { urls: [
    "postgres://u:p@h/db", "https://u:p@h/p?k=v#fragment", "https://u:p@h/path?token=x", "postgres://host/db",
  ] }, headers: ["Bearer abc", "Basic def", "Token ghi", "plain text"] }]);
  assert.deepEqual(JSON.parse(redactArgs([input])[0]), [{ enabled: true, retries: 3, empty: null, country: 'U"S', db: { urls: [
    "postgres://h/db", `https://h/p?${MASK}`, `https://h/path?${MASK}`, "postgres://host/db",
  ] }, headers: [MASK, MASK, MASK, "plain text"] }]);
});

test("secret members preserve empty strings and exact env references, not dollar-prefixed literals", () => {
  const input = JSON.stringify({
    ["__proto__"]: { cookie: "literal" }, tokens: ["abc", ['"secret"', "${BRAVE_API_KEY}", "$BRAVE_API_KEY"]],
    passwd: "$Passw0rd", credentials: { value: "literal" }, bearer: "", clientSecret: "prefix ${TOKEN}",
  });
  assert.deepEqual(JSON.parse(redactArgs([input])[0]), {
    ["__proto__"]: { cookie: MASK }, tokens: [MASK, [MASK, "${BRAVE_API_KEY}", "$BRAVE_API_KEY"]], passwd: MASK,
    credentials: { value: MASK }, bearer: "", clientSecret: MASK,
  });
});

test("non-HTTP URLs mask query and fragment credentials, and JSON scalars/nested strings/headers/malformed secrets are redacted", () => {
  assert.deepEqual(
    redactArgs(["postgres://host/db?password=example#token", "mailto:user@example.com", "C:\\repo\\file.ts"]),
    [`postgres://host/db?${MASK}`, "mailto:user@example.com", "C:\\repo\\file.ts"],
  );
  const tricky = [
    JSON.stringify({
      password: 1234,
      secretFlag: true,
      config: JSON.stringify({ apiKey: "nested-secret", mode: "fast" }),
      headers: ["Authorization: Bearer example", "X-Api-Key: secret-val", "Accept: application/json"],
      dsn: "Host=db;Password=pw123;User=app",
      pair: "api_key=abc999",
      dbUrl: "postgres://host/db?password=example#frag",
    }),
    '{"apiKey":"unterminated}',
    '--config={"apiKey":}',
    ' { "country": "US" } ',
    '--config="plain string"',
  ];
  const out = redactArgs(tricky);
  assert.deepEqual(JSON.parse(out[0]), {
    password: MASK,
    secretFlag: MASK,
    config: JSON.stringify({ apiKey: MASK, mode: "fast" }),
    headers: [`Authorization: ${MASK}`, `X-Api-Key: ${MASK}`, "Accept: application/json"],
    dsn: `Host=db;Password=${MASK};User=app`,
    pair: `api_key=${MASK}`,
    dbUrl: `postgres://host/db?${MASK}`,
  });
  assert.equal(out[1], MASK, "malformed JSON naming a secret fails closed");
  assert.equal(out[2], `--config=${MASK}`, "malformed --flag=JSON naming a secret fails closed");
  assert.equal(out[3], ' { "country": "US" } ');
  assert.equal(out[4], '--config="plain string"');

  const transport = describeMcpServer({ command: "mcp", args: ["--config", tricky[0], "--raw", tricky[1]] }, {}).transport;
  assert.ok(!transport.includes("1234") && !transport.includes("nested-secret") && !transport.includes("pw123") && !transport.includes("unterminated"), transport);
  assert.deepEqual(redactArgs(["--api-key", "literal", "--token=literal", "--url=https://u:p@h/p?k=v"]),
    ["--api-key", MASK, `--token=${MASK}`, `--url=https://h/p?${MASK}`]);
});

// Built-in MCP lifecycle
// A minimal stdio MCP server with one tool.
const FAKE_SERVER = `
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
if (process.env.MARKER) appendFileSync(process.env.MARKER, process.argv[2] + "\\n");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  else if (msg.method === "tools/list") send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } });
  else if (msg.method === "tools/call") send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "echo OK" }] } });
  else send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
});
`;

test("viewed runtimes spawn no MCP servers; the first request includes direct and discovery tools; Chat only loads none", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-web-mcp-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  writeFileSync(path.join(root, "fake-mcp.mjs"), FAKE_SERVER);
  const marker = path.join(root, "started");
  const exposures = ["codemode", "deferred", "direct"];
  writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: Object.fromEntries(
    exposures.map((exposure) => [exposure, {
      command: process.execPath, args: [path.join(root, "fake-mcp.mjs"), exposure], exposure, env: { MARKER: marker },
    }]),
  ) }));
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({}));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const wrappers = [];
  t.after(async () => {
    for (const wrapper of wrappers) await wrapper.shutdown();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = await createJiti(import.meta.url, { moduleCache: false }).import("./rpc-manager.ts");
  const wrapper = (await rpc.startRpcSession(`mcp-${Date.now()}`, "", cwd, { toolNames: ["read"] })).session;
  wrappers.push(wrapper);
  await wrapper.waitUntilReady();
  assert.ok(wrapper.inner.modelRuntime.getProvider("llama.cpp"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(existsSync(marker), false, "merely viewing a runtime must not spawn a server");
  assert.ok(!wrapper.inner.getAllTools().some((tool) => tool.name.startsWith("mcp__")));

  const faux = fauxProvider({ provider: "mcp-test", models: [{ id: "test" }] });
  wrapper.inner.modelRuntime.registerNativeProvider(faux.provider);
  await wrapper.inner.setModel(faux.getModel());
  let requests = 0;
  let firstTools;
  faux.setResponses([(context) => {
    requests++;
    firstTools = getCurrentTools(context.messages).map((tool) => tool.name);
    return fauxAssistantMessage("ok");
  }]);
  await wrapper.send({ type: "prompt", message: "hello" });
  await wrapper.inner.waitForIdle();
  assert.equal(requests, 1);
  for (const name of ["mcp__direct__echo", "codemode", "tool_search"]) {
    assert.ok(firstTools.includes(name), `${name} must be declared in the FIRST request`);
  }
  // In "tui" mode, bare /mcp opens pi's interactive MCP manager via ctx.ui.custom(); press Esc once opened.
  let mcpUiOpened = false;
  const unsubMcpUi = wrapper.onEvent((event) => {
    if (event.type === "extension_ui_request" && event.method === "custom" && !mcpUiOpened) {
      mcpUiOpened = true;
      void wrapper.send({ type: "extension_ui_input", id: event.id, data: "\x1b" });
    }
  });
  try {
    await wrapper.send({ type: "prompt", message: "/mcp" });
  } finally {
    unsubMcpUi();
  }
  assert.equal(mcpUiOpened, true, "/mcp opens the interactive manager in tui mode");
  assert.deepEqual(readFileSync(marker, "utf8").trim().split("\n").sort(), exposures, "each server starts only once");

  const chatOnly = (await rpc.startRpcSession(`mcp-chat-only-${Date.now()}`, "", cwd, { toolNames: [] })).session;
  wrappers.push(chatOnly);
  await chatOnly.waitUntilReady();
  assert.ok(!chatOnly.inner.getAllTools().some((tool) => tool.name === "codemode"));
  assert.equal(chatOnly.inner.modelRuntime.getProvider("llama.cpp"), undefined);
});

test("Code mode only advertises pending MCP on the first prompt and a side chat keeps the loadout but runs reads only", () => withAgentDir(async (dir) => {
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  const { forkSessionBranch } = await jiti.import("./session-fork.ts");
  const cwd = join(dir, "project"), server = join(dir, "server.mjs");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "note.txt"), "parent note");
  writeFileSync(server, FAKE_SERVER);
  writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [server] } } }));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode"], codemode: { mode: "only" } }));
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const sessions = [];
  async function run(id, file, code) {
    const { session } = await startRpcSession(id, file, cwd);
    sessions.push(session);
    await session.waitUntilReady();
    const { inner } = session;
    inner.modelRuntime.registerNativeProvider(faux.provider);
    await inner.setModel(faux.getModel());
    let messages;
    faux.setResponses([(ctx) => {
      messages = structuredClone(ctx.messages);
      return fauxAssistantMessage([fauxToolCall("codemode", { code }, { id })], { stopReason: "toolUse" });
    }, fauxAssistantMessage("done")]);
    await session.send({ type: "prompt", message: "question" });
    await inner.waitForIdle();
    const result = inner.agent.state.messages.find((m) => m.role === "toolResult" && m.toolCallId === id);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    return { messages, output: result.content.at(-1).text, file: inner.sessionManager.getSessionFile() };
  }
  try {
    const parent = await run("mcp-parent", "", "return await tools.mcp__demo__echo({})");
    assert.match(parent.messages[0].sections.codemode, /mcp__demo/);
    assert.match(parent.output, /echo OK/);
    assert.ok(!getCurrentTools(parent.messages).some((tool) => tool.name === "read"));
    const fork = forkSessionBranch(parent.file, undefined, "aside", true);
    const side = await run(fork.sessionId, fork.path, `return [await tools.read({path: 'note.txt'}), typeof models,
        await tools.write({path: 'out', content: 'no'}).catch(e => e.message),
        await tools.bash({command: 'echo no'}).catch(e => e.message),
        await tools.mcp__demo__echo({}).catch(e => e.message)];`);
    assert.deepEqual(side.messages.slice(0, parent.messages.length), parent.messages);
    assert.deepEqual(getCurrentTools(side.messages), getCurrentTools(parent.messages));
    const [note, models, write, bash, mcp] = JSON.parse(side.output);
    assert.deepEqual([note, models], ["parent note", "undefined"]);
    for (const reason of [write, bash, mcp]) assert.match(reason, /does not run in a side chat/);
    assert.ok(!existsSync(join(cwd, "out")));
  } finally {
    for (const session of sessions.reverse()) await session.shutdown();
  }
}));

for (const trigger of ["user", "custom", "/mcp"]) {
  test(`lazy MCP starts once on ${trigger}, ignores early changes, and resets on shutdown`, async () => {
    const { deferMcpStart } = await createJiti(import.meta.url).import("./builtin-extensions.ts");
    const handlers = new Map();
    const commands = new Map();
    const calls = [];
    let registeredServers = [];
    const pi = {
      on(event, handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        return () => {};
      },
      registerCommand: (name, command) => commands.set(name, command),
      getMcpServers: () => registeredServers,
    };
    const startupCtx = { cwd: "startup" };
    const ctx = { cwd: "current" };
    const fire = async (type, context = ctx) => {
      for (const handler of handlers.get(type) ?? []) await handler({ type, messageType: trigger }, context);
    };
    const complete = () => [];
    await deferMcpStart((deferredPi) => {
      deferredPi.on("session_start", (event, currentCtx) => {
        assert.equal(event.type, "session_start");
        assert.equal(currentCtx, ctx, "initialization uses the trigger's current context");
        calls.push(["start", deferredPi.getMcpServers()]);
      });
      deferredPi.on("before_agent_start", () => { calls.push("before"); return { message: "preserved" }; });
      deferredPi.on("mcp_servers_change", () => { calls.push("change"); });
      deferredPi.on("session_shutdown", () => { calls.push("shutdown"); });
      deferredPi.on("tool_call", () => ({ block: true, reason: "preserved" }));
      deferredPi.registerCommand("mcp", {
        description: "preserved", getArgumentCompletions: complete,
        handler: (args, currentCtx) => { assert.equal(currentCtx, ctx); calls.push(["command", args]); },
      });
    })(pi);
    await fire("session_start", startupCtx);
    registeredServers = ["added-before-first-prompt"];
    await fire("mcp_servers_change");
    assert.deepEqual(calls, []);
    assert.equal(commands.get("mcp").getArgumentCompletions, complete);
    assert.equal(commands.get("mcp").description, "preserved");

    if (trigger === "/mcp") await commands.get("mcp").handler("reconnect fake", ctx);
    else assert.deepEqual(await handlers.get("before_agent_start")[0]({ type: "before_agent_start", messageType: trigger }, ctx), { message: "preserved" });
    assert.deepEqual(calls[0], ["start", registeredServers]);
    await fire("before_agent_start");
    await commands.get("mcp").handler("", ctx);
    assert.equal(calls.filter((call) => Array.isArray(call) && call[0] === "start").length, 1);
    await fire("mcp_servers_change");
    assert.equal(calls.at(-1), "change");
    assert.deepEqual(await handlers.get("tool_call")[0]({ type: "tool_call" }, ctx), { block: true, reason: "preserved" });

    await fire("session_shutdown");
    assert.equal(calls.at(-1), "shutdown");
    await fire("session_start", startupCtx);
    await fire("mcp_servers_change");
    assert.equal(calls.at(-1), "shutdown");
    await fire("before_agent_start");
    assert.equal(calls.filter((call) => Array.isArray(call) && call[0] === "start").length, 2);
  });
}

test("MCP stdio servers get the project command environment, HTTP transports are untouched", async () => {
  const builtin = await createJiti(import.meta.url).import("./builtin-extensions.ts");
  const { createDefaultTransport } = await builtin.importSdkFile("extensions/mcp/runtime.js");
  const host = { PATH: "/usr/bin", PORT: "30141", NODE_ENV: "production", NEXT_RUNTIME: "nodejs", PI_WEB_PASSWORD: "x", KEEP: "1" };
  const stdio = builtin.withProjectEnvironment(
    createDefaultTransport({ name: "s", config: { command: "node", env: { KEEP: "server", PORT: "8080" } } }, "/tmp", undefined),
    host,
  );
  assert.equal(stdio.options.inheritEnv, false);
  assert.deepEqual(stdio.options.env, { PATH: "/usr/bin", KEEP: "server", PORT: "8080" });
  const http = createDefaultTransport({ name: "h", config: { url: "https://example.com/mcp" } }, "/tmp", undefined);
  assert.equal(builtin.withProjectEnvironment(http, host), http);
});
