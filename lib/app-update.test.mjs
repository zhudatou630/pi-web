import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { join } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import childProcess from "node:child_process";
import fs from "node:fs";
import vm from "node:vm";
import { getGlobalNpmCli } from "../bin/app-update.js";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { makeTempDir, makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// app-update
const { getPiWebReleaseUrl, isNewerStableVersion } = await jiti.import("./app-update.ts");

test("detects newer stable Pi Web versions", () => {
  assert.equal(isNewerStableVersion("0.8.8", "0.8.7"), true);
  assert.equal(isNewerStableVersion("0.9.0", "0.8.7"), true);
  assert.equal(isNewerStableVersion("1.0.0", "0.9.9"), true);
});

test("does not report equal, older, or unsupported versions as updates", () => {
  assert.equal(isNewerStableVersion("0.8.7", "0.8.7"), false);
  assert.equal(isNewerStableVersion("0.8.6", "0.8.7"), false);
  assert.equal(isNewerStableVersion("0.8.8-beta.1", "0.8.7"), false);
  assert.equal(isNewerStableVersion("invalid", "0.8.7"), false);
});

test("builds a release-notes URL only for stable versions", () => {
  assert.equal( getPiWebReleaseUrl("0.8.8"), "https://github.com/zhudatou630/pi-web/releases/tag/v0.8.8");
  assert.equal(getPiWebReleaseUrl("0.8.8-beta.1"), null);
});

// app-update-launcher
const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../bin/pi-web.js", import.meta.url), "utf8");
const filteredEntry = join("/pkg/bin", "next-server.js");

function launcher(canUpdate = true, { openBrowser = false, hostname = "127.0.0.1", waitForPage = async () => { throw new Error("unexpected probe"); } } = {}) {
  const children = [];
  const exits = [];
  const logs = [];
  const parent = Object.assign(new EventEmitter(), {
    versions: process.versions, execPath: process.execPath, stdout: { write() {} },
    env: { PI_WEB_PASSWORD: "test-password" },
    exit: (code) => exits.push(code),
  });
  const customRequire = (name) => {
    if (name === "./node-version") return { isNodeVersionSupported: () => true };
    if (name === "./pi-web-options") return { parseLaunchOptions: () => ({ port: "32123", hostname, openBrowser }) };
    if (name === "./wait-for-page") return { waitForPage };
    if (name === "./app-update") return { getGlobalNpmCli: () => canUpdate ? { npmCli: "/npm-cli.js" } : undefined };
    if (name === "./process-lifecycle") return require("../bin/process-lifecycle.js");
    if (name === "fs") return { existsSync: () => true };
    if (name === "child_process") return {
      spawn: (executable, args, options) => {
        const child = Object.assign(new EventEmitter(), {
          pid: children.length + 1, stdout: new EventEmitter(), signals: [],
          kill(signal) { this.signals.push(signal); },
          unref() {},
          executable, args, options,
        });
        children.push(child);
        return child;
      },
    };
    return require(name);
  };
  vm.runInNewContext(source, {
    require: customRequire, process: parent, __dirname: "/pkg/bin",
    console: { log: (...args) => logs.push(args.join(" ")), warn() {}, error: (...args) => logs.push(args.join(" ")) },
    setTimeout, clearTimeout,
  });
  return { children, exits, logs, parent };
}

test("browser opening waits once for the page, while no-open never probes", async () => {
  let finish;
  const urls = [];
  const state = launcher(true, { openBrowser: true, hostname: "::", waitForPage: (url) => {
    urls.push(url);
    return new Promise((resolve) => { finish = resolve; });
  } });
  const next = state.children[0];
  next.stdout.emit("data", Buffer.from("Ready"));
  next.stdout.emit("data", Buffer.from("Ready again"));
  assert.deepEqual(urls, ["http://[::1]:32123"]);
  assert.equal(state.children.length, 1);
  finish(false); // The timeout still opens the browser.
  await new Promise(setImmediate);
  assert.equal(state.children.length, 2);
  assert.equal(state.children[1].args.at(-1), "http://[::1]:32123");
  next.emit("exit", 0, null);

  const noOpen = launcher();
  noOpen.children[0].stdout.emit("data", Buffer.from("Ready"));
  await new Promise(setImmediate);
  assert.equal(noOpen.children.length, 1);
  noOpen.children[0].emit("exit", 0, null);
});

test("browser URLs map wildcard listeners to loopback without changing bind addresses", async () => {
  for (const [hostname, urlHost] of [["0.0.0.0", "127.0.0.1"], ["::", "[::1]"], ["[::]", "[::1]"],
    ["::1", "[::1]"], ["[::1]", "[::1]"], ["localhost", "localhost"], ["192.0.2.1", "192.0.2.1"]]) {
    const urls = [];
    const state = launcher(true, { openBrowser: true, hostname, waitForPage: async (url) => { urls.push(url); } });
    const next = state.children[0];
    assert.equal(next.args.at(-1), hostname);
    next.stdout.emit("data", Buffer.from("Ready"));
    await new Promise(setImmediate);
    const expected = `http://${urlHost}:32123`;
    assert.deepEqual(urls, [expected]);
    assert.equal(state.children[1].args.at(-1), expected);
    next.emit("exit", 0, null);
  }
});

test("a pending browser wait does not open or probe again during update restart", async () => {
  let finish;
  let probes = 0;
  const state = launcher(true, { openBrowser: true, waitForPage: () => {
    probes++;
    return new Promise((resolve) => { finish = resolve; });
  } });
  state.children[0].stdout.emit("data", Buffer.from("Ready"));
  state.children[0].emit("message", { type: "pi-web:update" });
  state.children[0].emit("exit", 0, null);
  state.children[1].emit("exit", 0, null);
  state.children[2].stdout.emit("data", Buffer.from("Ready"));
  finish(true);
  await new Promise(setImmediate);
  assert.equal(probes, 1);
  assert.equal(state.children.length, 3, "no browser opener after the update");
  state.children[2].emit("exit", 0, null);
});

test("update stops Next before npm, ignores duplicates, then restarts with the same settings", () => {
  const { children, exits } = launcher();
  const original = children[0];
  assert.equal(original.args[0], filteredEntry);
  original.emit("message", { type: "pi-web:update", version: "1.3.7" });
  original.emit("message", { type: "pi-web:update" });
  assert.deepEqual(original.signals, ["SIGTERM"]);
  assert.equal(children.length, 1, "must not overwrite files while Next is alive");
  original.emit("exit", 143, null);
  const installer = children[1];
  assert.deepEqual([...installer.args], ["/npm-cli.js", "install", "-g", "@calmabacus/pi-web@1.3.7"]);
  installer.emit("exit", 1, null);
  const retry = children[2];
  assert.deepEqual([...retry.args], ["/npm-cli.js", "install", "-g", "@calmabacus/pi-web@1.3.7", "--registry=https://registry.npmjs.org"]);
  retry.emit("exit", 0, null);
  children.splice(2, 1);
  assert.equal(children.length, 3);
  assert.deepEqual(children[2].args, original.args);
  assert.deepEqual(children[2].options.env, original.options.env);
  assert.equal(children[2].options.env.PI_WEB_PASSWORD, "test-password");
  assert.deepEqual(exits, []);
  children[2].emit("exit", 0, null);
});

test("failed installation keeps serving the previous version", () => {
  const { children, logs, exits } = launcher();
  children[0].emit("message", { type: "pi-web:update" });
  children[0].emit("exit", 143, null);
  children[1].emit("exit", 1, null);
  children[2].emit("exit", 1, null);
  assert.equal(children.length, 4, "restarts the old version instead of dying");
  assert.equal(children[3].args[0], filteredEntry);
  assert.deepEqual(children[3].args, children[0].args);
  assert.deepEqual(exits, [], "stays up while the recovered server runs");
  assert.ok(logs.some((line) => line.includes("npm install -g @calmabacus/pi-web@latest && pi-web")));
});

test("unsupported installs ignore update messages and user shutdown cancels a requested update", () => {
  const unsupported = launcher(false);
  unsupported.children[0].emit("message", { type: "pi-web:update" });
  assert.deepEqual(unsupported.children[0].signals, []);
  assert.equal(unsupported.children[0].options.env.PI_WEB_CAN_UPDATE, "0");
  unsupported.children[0].emit("exit", 0, null);
  const cancelled = launcher();
  cancelled.children[0].emit("message", { type: "pi-web:update" });
  cancelled.parent.emit("SIGINT");
  cancelled.children[0].emit("exit", 130, null);
  assert.equal(cancelled.children.length, 1);
  assert.deepEqual(cancelled.exits, [130]);
});

test("only the npm global install is eligible, excluding Git and pm2", () => {
  const temp = mkdtempSync(path.join(tmpdir(), "pi-web-update-"));
  try {
    const root = path.join(temp, "global");
    const pkg = path.join(root, "@calmabacus", "pi-web");
    const npmCli = process.platform === "win32"
      ? path.join(temp, "node_modules", "npm", "bin", "npm-cli.js")
      : path.join(temp, "npm");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(path.dirname(npmCli), { recursive: true });
    writeFileSync(npmCli, `console.log(${JSON.stringify(root)});`);
    const env = { ...process.env, PATH: temp, INVOCATION_ID: "", pm_id: "", PM2_HOME: "" };
    assert.deepEqual(getGlobalNpmCli(pkg, env), { npmCli });
    assert.equal(getGlobalNpmCli(temp, env), undefined);
    // systemd is allowed: the launcher respawns the child in place, so the
    // supervised main process never exits during an update.
    assert.deepEqual(getGlobalNpmCli(pkg, { ...env, INVOCATION_ID: "service" }), { npmCli });
    assert.equal(getGlobalNpmCli(pkg, { ...env, pm_id: "0" }), undefined);
    mkdirSync(path.join(pkg, ".git"));
    assert.equal(getGlobalNpmCli(pkg, env), undefined);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("read-only global installs surface a sudo hint", () => {
  // root and Windows ignore file modes for access(), so the EACCES path
  // cannot be simulated there.
  if (process.platform === "win32") return;
  if (typeof process.getuid === "function" && process.getuid() === 0) return;
  const temp = mkdtempSync(path.join(tmpdir(), "pi-web-update-ro-"));
  try {
    const root = path.join(temp, "global");
    const pkg = path.join(root, "@calmabacus", "pi-web");
    const npmCli = path.join(temp, "npm");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(path.dirname(npmCli), { recursive: true });
    writeFileSync(npmCli, `console.log(${JSON.stringify(root)});`);
    const env = { ...process.env, PATH: temp, pm_id: "", PM2_HOME: "" };
    chmodSync(root, 0o555);
    assert.deepEqual(getGlobalNpmCli(pkg, env), { reason: "readonly" });
  } finally {
    chmodSync(path.join(temp, "global"), 0o755);
    rmSync(temp, { recursive: true, force: true });
  }
});

// app-identity
const { appIconVersion, notificationIconUrl, parseAppIdentity, readAppIdentity, writeAppIdentity } = await jiti.import("./app-identity.ts");

test("parseAppIdentity trims the name and accepts only preset colors", () => {
  assert.deepEqual(parseAppIdentity({ name: "  Home  ", color: "blue" }), { name: "Home", color: "blue" });
  assert.deepEqual(parseAppIdentity({ name: "", color: "default" }), { name: "", color: "default" });
  for (const bad of [
    null,
    [],
    { name: "x" },
    { name: 1, color: "blue" },
    { name: "x", color: "chartreuse" },
    { name: "x", color: "toString" },
    { name: "x".repeat(41), color: "blue" },
  ]) assert.equal(typeof parseAppIdentity(bad), "string", JSON.stringify(bad));
});

test("readAppIdentity falls back to the default for missing or broken files", (t) => {
  const dir = makeTempDir(t, "pi-web-identity-");
  const path = join(dir, "pi-web", "app-identity.json");
  const stock = { name: "", color: "default" };
  assert.deepEqual(readAppIdentity(path), stock);
  writeAppIdentity({ name: "Work", color: "green" }, path);
  assert.deepEqual(readAppIdentity(path), { name: "Work", color: "green" });
  writeFileSync(path, "{ not json");
  assert.deepEqual(readAppIdentity(path), stock);
  writeFileSync(path, JSON.stringify({ name: "Work", color: "nope" }));
  assert.deepEqual(readAppIdentity(path), stock);
});

test("appIconVersion is null for the stock icon and changes with the color only", () => {
  assert.equal(appIconVersion({ name: "Any", color: "default" }), null);
  assert.equal(notificationIconUrl({ name: "Any", color: "default" }), null);
  const blue = appIconVersion({ name: "A", color: "blue" });
  assert.match(blue, /^[0-9a-f]{10}$/);
  assert.equal(notificationIconUrl({ name: "A", color: "blue" }), `/app-icons/192.png?v=${blue}`);
  assert.equal(appIconVersion({ name: "B", color: "blue" }), blue);
  assert.notEqual(appIconVersion({ name: "A", color: "green" }), blue);
});

// host-package-manager
const { createHostPackageManager } = await jiti.import("./host-package-manager.ts");

test("a plugin update looks versions up in pi's user npm prefix, not the selected project folder", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-host-packages-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.PI_OFFLINE; // would make pi skip the update altogether
  delete process.env.PI_OFFLINE;
  t.after(() => { if (previous !== undefined) process.env.PI_OFFLINE = previous; });

  const project = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(project);
  mkdirSync(join(agentDir, "npm", "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(agentDir, "npm", "node_modules", "pkg", "package.json"), JSON.stringify({ name: "pkg", version: "1.0.0" }));
  // Stands in for npm: `view` records where it ran (where npm would read .npmrc) and reports no update.
  const npm = join(root, "npm.cjs");
  const viewCwd = join(root, "view-cwd");
  writeFileSync(npm, `if (process.argv.includes("view")) {
  require("fs").writeFileSync(${JSON.stringify(viewCwd)}, process.cwd());
  console.log(JSON.stringify("1.0.0"));
}
`);
  const update = async (create) => {
    rmSync(viewCwd, { force: true });
    const settingsManager = SettingsManager.inMemory({ packages: ["npm:pkg"], npmCommand: [process.execPath, npm] });
    await create({ cwd: project, agentDir, settingsManager }).update("npm:pkg");
    return readFileSync(viewCwd, "utf8");
  };

  assert.equal(await update((options) => new DefaultPackageManager(options)), project, "pi itself runs it in the project");
  assert.equal(await update(createHostPackageManager), join(agentDir, "npm"));
});

test("only npm version lookups move; git keeps its checkout, even when that is the project", (t) => {
  const calls = [];
  t.mock.method(DefaultPackageManager.prototype, "spawnCaptureCommand", (command, args, options) => calls.push([command, options.cwd]));
  const agentDir = makeTempDir(t, "pi-web-host-packages-");
  const manager = createHostPackageManager({ cwd: "/plugin-checkout", agentDir, settingsManager: SettingsManager.inMemory() });
  manager.spawnCaptureCommand("git", ["rev-parse", "HEAD"], { cwd: "/plugin-checkout" });
  manager.spawnCaptureCommand("bunx", ["npm", "view", "pkg@^1", "version", "--json"], { cwd: "/plugin-checkout", timeoutMs: 1 });
  assert.deepEqual(calls, [["git", "/plugin-checkout"], ["bunx", agentDir]]);
});

// npx
test("npx sanitizes the host environment for both executable paths without using a shell", async (t) => {
  const originalEnv = process.env;
  const { PATH } = originalEnv;
  t.after(() => { process.env = originalEnv; });
  process.env = {
    PORT: "30141", NODE_ENV: "production", NEXT_RUNTIME: "nodejs", PI_WEB_PASSWORD: "secret",
    HTTPS_PROXY: "http://proxy", PATH, FORCE_COLOR: "1",
  };
  let hasCli = true;
  const existsSync = fs.existsSync;
  const exists = t.mock.method(fs, "existsSync", (file) => String(file).endsWith("npx-cli.js") ? hasCli : existsSync(file));
  let received;
  const originalExecFile = childProcess.execFile;
  childProcess.execFile = (file, args, options, done) => {
    received = { file, args, options };
    done(null, { stdout: "ok", stderr: "" });
  };
  syncBuiltinESMExports();
  t.after(() => { exists.mock.restore(); childProcess.execFile = originalExecFile; syncBuiltinESMExports(); });
  const { runNpx } = await jiti.import("./npx.ts");
  for (hasCli of [true, false]) {
    await runNpx(["skills", "find", "literal ; query"], { cwd: "/project", timeout: 123 });
    const { file, args, options } = received;
    assert.equal(file, hasCli ? process.execPath : "npx");
    assert.deepEqual(options.env, { HTTPS_PROXY: "http://proxy", PATH, FORCE_COLOR: "0" });
    assert.equal(options.cwd, "/project");
    assert.equal(options.timeout, 123);
    assert.equal(options.shell, undefined);
    assert.deepEqual(args.slice(-3), ["skills", "find", "literal ; query"]);
  }
});
