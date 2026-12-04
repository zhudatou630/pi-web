import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-reopen-"));
process.env.HOME = root;
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_OFFLINE = "1";
test.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
const { fauxAssistantMessage, fauxProvider, fauxText, getCurrentSystemPrompt } = await import("@earendil-works/pi-ai");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { getRpcSession, setRpcSessionTools, startRpcSession } = await jiti.import("./rpc-manager.ts");
const { trustProject } = await jiti.import("./project-trust.ts");
const bridge = globalThis[Symbol.for("pi-web.subagent-bridge.v1")];
const answer = (text) => fauxAssistantMessage([fauxText(text)]);
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args]);

async function fixture(t) {
  const dir = await mkdtemp(join(root, "agent-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  const cwd = join(dir, "project");
  const faux = fauxProvider({ models: [{ id: "parent-only" }] });
  globalThis.__testParentOnlyProvider = faux.provider;
  const extensions = join(dir, "extensions");
  await Promise.all([mkdir(cwd), mkdir(extensions), mkdir(join(dir, "agents"))]);
  const extension = join(extensions, "parent.js");
  await writeFile(extension, "export default pi => pi.registerProvider(globalThis.__testParentOnlyProvider);");
  const { session: parent, realSessionId: parentSessionId } = await startRpcSession(`new-${dir}`, "", cwd, {
    initialModel: { provider: faux.provider.id, modelId: "parent-only" }, persistStartupPreferences: false,
  });
  t.after(async () => {
    for (const wrapper of globalThis.__piSessions.values()) await wrapper.shutdown();
    delete globalThis.__testParentOnlyProvider;
  });
  await rm(extension); // The child cannot register this provider when it opens its resources.
  faux.setResponses([answer("Parent ready")]);
  await parent.inner.prompt("Start session");
  const start = (profile, options = {}) => bridge.start({ parentSessionId, parentToolCallId: "start", profile, task: "Inspect", description: "Inspect", ...options });
  const resume = (sessionId) => bridge.resume({ parentSessionId, parentToolCallId: "resume", sessionId, task: "Continue" });
  const profile = (name, frontmatter) => writeFile(join(dir, "agents", `${name}.md`), `---\n${frontmatter}\n---\nProfile ${name}.\n`);
  return { dir, cwd, faux, parent, start, resume, profile };
}

async function completed(execution) {
  const { run } = await bridge.wait((await execution).run.sessionId);
  assert.equal(run.status, "completed", run.error);
  return run;
}

test("resume and direct reopen reuse a live parent's extension-only model runtime", async (t) => {
  const { parent, faux, start, resume } = await fixture(t);
  faux.setResponses([answer("First report")]);
  const { sessionId, sessionPath } = await completed(start("explore"));
  const original = getRpcSession(sessionId);
  await original.shutdown();
  faux.setResponses([answer("Continued report")]);
  assert.equal((await completed(resume(sessionId))).result, "Continued report");
  const resumed = getRpcSession(sessionId);
  assert.notEqual(resumed, original);
  assert.equal(resumed.inner.model.id, "parent-only");
  assert.equal(resumed.inner.modelRuntime, parent.inner.modelRuntime);
  await resumed.shutdown();
  const { session: direct } = await startRpcSession(sessionId, sessionPath, undefined);
  assert.equal(direct.inner.modelRuntime, parent.inner.modelRuntime);
  assert.equal(direct.inner.model.id, "parent-only");
});

test("pinned read-only parents allow explore but refuse write-capable starts and live or cold resumes", async (t) => {
  const { parent, faux, start, resume } = await fixture(t);
  faux.setResponses([answer("Review report")]);
  const { sessionId, sessionPath } = await completed(start("review"));
  const child = getRpcSession(sessionId);
  assert.ok(child.inner.getActiveToolNames().includes("bash"));
  await setRpcSessionTools(parent.sessionId, parent.sessionFile, ["read", "grep", "find", "ls"]);
  assert.ok(!parent.inner.getActiveToolNames().includes("bash"));
  for (const profile of ["general-purpose", "review"]) {
    await assert.rejects(start(profile), /read-only session cannot start.*explore/);
  }
  const before = await readFile(sessionPath, "utf8");
  await assert.rejects(resume(sessionId), /read-only session cannot resume.*explore/);
  await child.shutdown();
  await assert.rejects(resume(sessionId), /read-only session cannot resume.*explore/);
  assert.equal(await readFile(sessionPath, "utf8"), before);
  faux.setResponses([answer("Exploration report"), answer("Continued exploration")]);
  const explore = await completed(start("explore"));
  await getRpcSession(explore.sessionId).shutdown();
  assert.equal((await completed(resume(explore.sessionId))).result, "Continued exploration");
});

test("unpinned read-only defaults and MCP/extension subagent profiles are refused under a read-only parent", async (t) => {
  const { faux, parent, start, resume, profile } = await fixture(t);
  await profile("mcp-reader", "tools: read\nmcp_servers: [docs]");
  await profile("ext-reader", "tools: read\nload_extensions: true");

  // Unpinned parent made read-only via live active tools (as defaultTools produces, with no tool-selection entry).
  parent.inner.setActiveToolsByName(["read", "grep", "find", "ls", "Agent"]);
  await assert.rejects(start("review"), /read-only session cannot start.*explore/);
  await assert.rejects(start("mcp-reader"), /read-only session cannot start.*explore/);
  await assert.rejects(start("ext-reader"), /read-only session cannot start.*explore/);

  // Spawn an extension-enabled child while parent is writable, then make parent read-only and verify cold resume refuses.
  parent.inner.setActiveToolsByName(["read", "bash", "edit", "write", "Agent"]);
  faux.setResponses([answer("Ext report")]);
  const extRun = await completed(start("ext-reader"));
  await getRpcSession(extRun.sessionId).shutdown();
  parent.inner.setActiveToolsByName(["read", "grep", "Agent"]);
  await assert.rejects(resume(extRun.sessionId), /read-only session cannot resume.*explore/);
  assert.equal(getRpcSession(extRun.sessionId), undefined, "refused cold resume must not leave a reopened wrapper behind");

  // Plain read-only explore still succeeds under unpinned read-only parent.
  faux.setResponses([answer("Safe explore")]);
  assert.equal((await completed(start("explore"))).result, "Safe explore");
});

test("append children freeze project context across edits and legacy snapshots do not double-load disk context", async (t) => {
  const { cwd, faux, start, resume, profile } = await fixture(t);
  await writeFile(join(cwd, "AGENTS.md"), "INITIAL_CONTEXT_V1");
  await profile("append-freeze", "tools: read");

  const prompts = [];
  const capture = (context) => {
    prompts.push(getCurrentSystemPrompt(context.messages));
    return answer("ok");
  };
  faux.setResponses([capture, capture]);
  const { sessionId, sessionPath } = await completed(start("append-freeze"));
  await getRpcSession(sessionId).shutdown();

  // Edit AGENTS.md on disk before reopening: frozen project_context keeps V1 for the existing child.
  await writeFile(join(cwd, "AGENTS.md"), "EDITED_CONTEXT_V2");
  await completed(resume(sessionId));
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /INITIAL_CONTEXT_V1/);
  assert.match(prompts[1], /INITIAL_CONTEXT_V1/);
  assert.doesNotMatch(prompts[1], /EDITED_CONTEXT_V2/);

  // Legacy general-purpose snapshot (no promptMode, old instructions baked into appendSystemPrompt) must not also load V2 from disk.
  await getRpcSession(sessionId).shutdown();
  const entries = (await readFile(sessionPath, "utf8")).trim().split("\n").map(JSON.parse);
  for (const entry of entries) {
    if (entry.customType === "pi-web:subagent") {
      delete entry.data.resourceSnapshot.promptMode;
      entry.data.resourceSnapshot.appendSystemPrompt = ["LEGACY_BAKED_INSTRUCTIONS"];
    }
  }
  await writeFile(sessionPath, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const { session: legacyChild } = await startRpcSession(sessionId, sessionPath, undefined);
  assert.deepEqual(legacyChild.inner.resourceLoader.getAgentsFiles().agentsFiles, []);
});

test("subagent context follows the actual checkout; exact and legacy exact prompts stay isolated", async (t) => {
  const { dir, cwd, faux, start, resume, profile } = await fixture(t);
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi", "settings.json"), '{"defaultThinkingLevel":"low"}');
  trustProject(cwd, dir);
  await writeFile(join(dir, "SYSTEM.md"), "GLOBAL_SYSTEM_NOT_ALLOWED");
  await writeFile(join(dir, "APPEND_SYSTEM.md"), "GLOBAL_APPEND_NOT_ALLOWED");
  await writeFile(join(cwd, "CLAUDE.md"), "CHECKOUT_CONTEXT");
  git(cwd, "init", "-q");
  git(cwd, "add", "CLAUDE.md");
  git(cwd, "-c", "user.name=PI Test", "-c", "user.email=test@example.com", "commit", "-qm", "Context fixture");
  await writeFile(join(cwd, "AGENTS.md"), "PARENT_UNCOMMITTED_CONTEXT");
  await Promise.all([
    profile("append", "tools: read"), profile("isolated", "tools: read\nisolation: worktree"),
    profile("chat", "tools: none"), profile("replace", "tools: read\nprompt_mode: replace"),
  ]);
  for (const [name, contextMarker] of [["append", "PARENT_UNCOMMITTED_CONTEXT"], ["isolated", "CHECKOUT_CONTEXT"], ["chat"], ["replace"]]) {
    const prompts = [];
    const respond = (context) => {
      prompts.push(getCurrentSystemPrompt(context.messages));
      return answer("Report");
    };
    faux.setResponses([respond, respond]);
    const { sessionId, sessionPath, worktreeCleanup } = await completed(start(name));
    const child = getRpcSession(sessionId);
    if (name === "isolated") {
      assert.notEqual(child.cwd, cwd);
      assert.equal(worktreeCleanup, "removed");
      assert.equal(child.inner.settingsManager.getDefaultThinkingLevel(), "low");
    }
    await child.shutdown();
    if (!contextMarker) {
      // A legacy snapshot may have only the appended parts (with no mode marker either).
      const entries = (await readFile(sessionPath, "utf8")).trim().split("\n").map(JSON.parse);
      for (const entry of entries) if (entry.customType === "pi-web:subagent") {
        delete entry.data.resourceSnapshot.exactSystemPrompt;
        delete entry.data.resourceSnapshot.promptMode;
      }
      await writeFile(sessionPath, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    }
    await completed(resume(sessionId));
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      if (contextMarker) {
        assert.match(prompt, new RegExp(contextMarker));
        assert.doesNotMatch(prompt, name === "isolated" ? /PARENT_UNCOMMITTED_CONTEXT/ : /CHECKOUT_CONTEXT/);
        assert.match(prompt, new RegExp(`Profile ${name}\\.`));
        assert.doesNotMatch(prompt, /GLOBAL_(SYSTEM|APPEND)_NOT_ALLOWED/);
      } else {
        assert.equal(prompt, `Profile ${name}.`);
      }
    }
  }
});
