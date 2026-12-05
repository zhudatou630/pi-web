import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSessionServices, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { splitAgyTodo } from "./agy-todo.ts";

// === agy.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { AGY_EXTENSION_PATH, agyExtensionPaths, findAgyCli, isAgyEnabled, setAgyEnabled } = await jiti.import("./agy.ts");
const { providerExtensionPath, recordProviderExtensions } = await jiti.import("./provider-extensions.ts");

test("the built-in agy loads only while switched on and no pi-agy-acp package provides it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agy-switch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = (packages, projectPackages) => {
    const manager = SettingsManager.inMemory({ packages });
    if (projectPackages) manager.getProjectSettings = () => ({ packages: projectPackages });
    return manager;
  };
  assert.equal(isAgyEnabled(dir), false, "off by default");
  assert.deepEqual(agyExtensionPaths(settings([]), dir), []);
  setAgyEnabled(true, dir);
  assert.deepEqual(agyExtensionPaths(settings([]), dir), [AGY_EXTENSION_PATH]);
  assert.deepEqual(agyExtensionPaths(settings(["git:github.com/zhudatou630/pi-agy-acp"]), dir), []);
  assert.deepEqual(agyExtensionPaths(settings([{ source: "/home/me/pi-agy-acp" }]), dir), []);
  assert.deepEqual(agyExtensionPaths(settings(["npm:pi-agy-acp@0.5.1"]), dir), []);
  assert.deepEqual(agyExtensionPaths(settings(["git:github.com/x/pi-agy-acp@v0.5.1"]), dir), []);
  // pi loads global and project packages both; a project list does not hide the global one.
  assert.deepEqual(agyExtensionPaths(settings(["git:github.com/x/pi-agy-acp"], ["npm:other"]), dir), []);
  assert.deepEqual(agyExtensionPaths(settings([], ["../pi-agy-acp"]), dir), []);
  assert.deepEqual(agyExtensionPaths(settings(["npm:pi-agy-acp-tools", "git:github.com/x/my-pi-agy-acp"]), dir), [AGY_EXTENSION_PATH]);
  setAgyEnabled(false, dir);
  assert.deepEqual(agyExtensionPaths(settings([]), dir), []);
});

test("the bundled extension loads by path, and registers antigravity without the CLI", async (t) => {
  assert.ok(existsSync(AGY_EXTENSION_PATH), AGY_EXTENSION_PATH);
  const dir = await mkdtemp(join(tmpdir(), "agy-load-"));
  const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, bin: process.env.PI_AGY_BIN, path: process.env.PATH };
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_AGY_BIN = join(dir, "missing-agy");
  process.env.PATH = "";
  t.after(async () => {
    for (const [key, value] of [["PI_CODING_AGENT_DIR", previous.agentDir], ["PI_AGY_BIN", previous.bin], ["PATH", previous.path]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: [AGY_EXTENSION_PATH], extensionsOverride: recordProviderExtensions,
    },
  });
  assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
  assert.ok(services.modelRuntime.getModels().some((model) => model.provider === "antigravity"));
  assert.equal(providerExtensionPath("antigravity"), AGY_EXTENSION_PATH);
});

test("findAgyCli finds agy.exe on Windows PATH and prefers it over a bare agy shim", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agy-cli-"));
  const bin = join(dir, "bin");
  const exe = join(bin, "agy.exe");
  const bare = join(bin, "agy");
  await mkdir(bin);
  await writeFile(exe, "");
  await chmod(exe, 0o755);
  const previous = { home: process.env.PI_AGY_ACP_HOME, bin: process.env.PI_AGY_BIN, path: process.env.PATH };
  process.env.PI_AGY_ACP_HOME = join(dir, "home");
  delete process.env.PI_AGY_BIN;
  process.env.PATH = bin;
  t.after(async () => {
    for (const [key, value] of [["PI_AGY_ACP_HOME", previous.home], ["PI_AGY_BIN", previous.bin], ["PATH", previous.path]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal(findAgyCli(dir, "win32"), exe);
  await writeFile(bare, "");
  await chmod(bare, 0o755);
  assert.equal(findAgyCli(dir, "win32"), exe, "Windows prefers agy.exe over an unextended shim in the same directory");
  assert.equal(findAgyCli(dir, "linux"), bare);
});
}

// === agy-todo.test.mjs ===
{
const assistant = (...content) => ({ role: "assistant", content, stopReason: "toolUse" });
const call = (toolName, toolCallId, input = {}) => ({ type: "toolCall", toolName, toolCallId, input });
const todo = (id, ...entries) => call("agy_todo", id, { entries });
const step = (content, status) => ({ content, status });

const results = new Map();

test("takes plan updates out of a mixed batch without reordering its other events", () => {
  const old = todo("one", step("Inspect code", "in_progress"));
  const latest = todo("two", step("Inspect code", "completed"), step("Publish", "pending"), step("Run tests", "in_progress"));
  const bash = call("agy_bash", "bash", { command: "npm test" });
  const note = { type: "text", text: "Run the focused tests." };
  const read = call("agy_read", "read");
  const original = assistant(old, bash, note, latest, read);
  const split = splitAgyTodo(original, results);

  assert.equal(split.plan.current.content, "Run tests");
  assert.deepEqual(split.timeline.content, [bash, note, read]);
  assert.equal(split.timeline.content[1], note);
  assert.equal("history" in split, false);
  assert.deepEqual(original.content, [old, bash, note, latest, read]);
  // A settled turn keeps only the last update, in place.
  const kept = splitAgyTodo(original, results, true);
  assert.deepEqual(kept.timeline.content, [bash, note, latest, read]);
  assert.equal(kept.timeline.content[2], latest);
  assert.equal(splitAgyTodo(assistant(latest), results, true).timeline.content[0], latest);
});

test("uses live inputs as soon as complete, and still shows the last step of a finished plan", () => {
  const pending = todo("live", step("Run tests", "pending"));
  const partial = { ...pending, rawInput: '{"entries":[' };
  const streaming = assistant(partial);
  assert.equal(splitAgyTodo(streaming, results).timeline, streaming);
  const live = splitAgyTodo(assistant(pending), results);
  assert.equal(live.plan.current.content, "Run tests");
  assert.equal(live.timeline, null);
  const finished = todo("done", step("Inspect code", "done"), step("Run tests", "completed"));
  assert.equal(splitAgyTodo(assistant(finished), results).plan.current.content, "Run tests");
  assert.deepEqual(splitAgyTodo(assistant(finished, todo("clear")), results).plan.steps, []);
});

test("keeps failed or unsupported plan calls in the regular timeline", () => {
  const previous = todo("old", step("Known step", "in_progress"));
  const failed = todo("failed", step("Failed update", "in_progress"));
  const malformed = todo("malformed", null);
  const failureResult = { role: "toolResult", toolCallId: "failed", isError: true, content: [{ type: "text", text: "Failed" }] };
  const withFailure = new Map([["failed", failureResult]]);
  const split = splitAgyTodo(assistant(previous, failed, malformed), withFailure);
  assert.equal(split.plan.current.content, "Known step");
  assert.deepEqual(split.timeline.content, [failed, malformed]);
  assert.deepEqual(splitAgyTodo(assistant(previous, failed, malformed), withFailure, true).timeline.content, [previous, failed, malformed]);
  assert.equal(withFailure.get("failed"), failureResult);

  const stopped = { ...assistant(failed), stopReason: "aborted" };
  assert.equal(splitAgyTodo(stopped, results).timeline, stopped);
});
}
