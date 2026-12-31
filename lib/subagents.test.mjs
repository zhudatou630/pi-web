import assert from "node:assert/strict";
import _fs_1, { mkdir, mkdtemp as createTempDirectory, readFile, rm, symlink, writeFile, mkdtemp, stat } from "node:fs/promises";
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { makeTempDir, makeJiti } from "./__fixtures__/test-helpers.mjs";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = await createTempDirectory(join(tmpdir(), "pi-web-subagents-global-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;

const {
  deleteSubagentProfile, importAgentProfiles, countImportableAgentFiles, listImportableAgentFiles, listSubagentProfileSources,
  listSubagentProfiles, readSubagentRun, readSubagentSessionResources, resolveSubagentProfile, saveSubagentProfile, selectSubagentExtensionTools,
  setSubagentProfileEnabled, setSubagentProjectAvailability, SUBAGENT_META_TYPE, SUBAGENT_RESULT_TYPE, subagentToolOptions,
  withSubagentExtensionTools, writeProjectAgents,
} = await createJiti(import.meta.url).import("./subagents.ts");
const { ProjectNotTrustedError } = await createJiti(import.meta.url).import("./project-resource-overrides.ts");
const { trustProject } = await createJiti(import.meta.url).import("./project-trust.ts");
const { ProjectTrustStore } = await createJiti(import.meta.url).import("@earendil-works/pi-coding-agent");
const { compareSubagentProfiles, subagentProfileSources } = await createJiti(import.meta.url).import("./subagent-profile-precedence.ts");

// Most profile tests exercise trusted user-authored configuration, not trust admission.
async function trustedTemp(prefix) { const cwd = await createTempDirectory(prefix); new ProjectTrustStore(testAgentDir).set(cwd, true); return cwd; }

async function mkProject(t, prefix) {
  const cwd = await trustedTemp(join(tmpdir(), prefix));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

test("untrusted project and workspace profiles stay visible but cannot override runtime profiles", async (t) => {
  saveSubagentProfile(testAgentDir, "global", mkProfile({ name: "trust-global" }));
  t.after(() => deleteSubagentProfile(testAgentDir, "global", "trust-global"));
  for (const decision of [null, false]) {
    const cwd = await createTempDirectory(join(tmpdir(), "pi-web-subagents-untrusted-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const store = new ProjectTrustStore(testAgentDir);
    if (decision !== null) store.set(cwd, decision);
    for (const config of [".pi", ".agents"]) {
      const dir = join(cwd, config, "agents");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "explore.md"), "---\ndescription: Untrusted override\ntools: powershell\n---\nOverride rules.\n");
      await writeFile(join(dir, "trust-global.md"), "---\ndescription: Untrusted override\n---\nOverride rules.\n");
    }
    assert.equal(listSubagentProfiles(cwd).find((item) => item.name === "trust-global").scope, "global");
    assert.equal(listSubagentProfiles(cwd).find((item) => item.name === "explore").scope, "builtin");
    assert.equal(listSubagentProfileSources(cwd).filter((item) => item.name === "explore").length, 3);
    assert.throws(() => setSubagentProfileEnabled(cwd, "explore", false), ProjectNotTrustedError);
    store.set(cwd, true);
    assert.equal(listSubagentProfiles(cwd).find((item) => item.name === "explore").scope, "project");
    store.set(cwd, false);
    assert.equal(listSubagentProfiles(cwd).find((item) => item.name === "explore").scope, "builtin");
  }
});

after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});

function mkProfile(overrides = {}) {
  return {
    name: "test-agent", displayName: " Test agent ", description: " Test description ", systemPrompt: " Test prompt. ", tools: ["read", "read"],
    loadSkills: false, loadExtensions: false, model: " provider/model ", thinking: "high", maxTurns: 4.9, inheritContext: false,
    runInBackground: false, enabled: true, ...overrides,
  };
}

test("built-in profile IDs use lowercase kebab-case, stay in workflow order, and match their default tools", () => {
  const profiles = listSubagentProfiles(testAgentDir);
  const builtins = profiles.filter((item) => item.scope === "builtin");
  assert.deepEqual(builtins.map((item) => item.name), ["explore", "general-purpose", "review"]);
  for (const builtin of builtins) {
    assert.match(builtin.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  }
  const explore = builtins.find((item) => item.name === "explore");
  assert.deepEqual(explore.tools, ["read", "grep", "find", "ls"]);
  assert.equal(explore.tools.includes("bash"), false);
  const review = builtins.find((item) => item.name === "review");
  assert.deepEqual(review.tools, ["read", "grep", "find", "ls", "bash"]);
  assert.equal(review.tools.includes("edit"), false);
  assert.equal(review.tools.includes("write"), false);
});

test("built-in profiles sort before custom profiles in workflow order", () => {
  const sorted = [
    { name: "audit", label: "Audit" },
    { name: "review", label: "Review" },
    { name: "plan", label: "Plan" },
    { name: "general-purpose", label: "General purpose" },
    { name: "explore", label: "Repository scout" },
    { name: "zebra", label: "Zebra" },
  ].sort(compareSubagentProfiles);
  assert.deepEqual(sorted.map((item) => item.name), ["explore", "general-purpose", "review", "audit", "plan", "zebra"]);
});

test("orphaned disable stubs with no lower-precedence definition are ignored", async () => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagents-orphan-stub-"));
  const globalStub = join(testAgentDir, "agents", "plan.md");
  try {
    mkdirSync(join(testAgentDir, "agents"), { recursive: true });
    writeFileSync(globalStub, "---\nenabled: false\n---\n");
    assert.equal(listSubagentProfiles(cwd).some((item) => item.name === "plan"), false);
    assert.equal(listSubagentProfileSources(cwd).some((item) => item.name === "plan"), false);

    // A real custom file with the same name at project scope still loads cleanly.
    saveSubagentProfile(cwd, "project", mkProfile({ name: "plan", displayName: "Plan" }));
    assert.equal(listSubagentProfiles(cwd).find((item) => item.name === "plan")?.scope, "project");
    assert.deepEqual(listSubagentProfileSources(cwd).filter((item) => item.name === "plan").map((item) => item.scope), ["project"]);
  } finally {
    await rm(globalStub, { force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("name-derived writes refuse to overwrite a file owned by a different logical agent", async () => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagents-name-collision-"));
  const globalFile = join(testAgentDir, "agents", "review.md");
  const projectFile = join(cwd, ".pi", "agents", "review.md");
  const foreignContent = "---\nname: code-reviewer\ndescription: Custom reviewer\n---\nKeep me.\n";
  try {
    mkdirSync(join(testAgentDir, "agents"), { recursive: true });
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(globalFile, foreignContent);
    writeFileSync(projectFile, foreignContent);

    assert.throws(() => setSubagentProfileEnabled(cwd, "review", false), /belongs to agent "code-reviewer"/);
    assert.throws(() => setSubagentProjectAvailability(cwd, "review", false), /belongs to agent "code-reviewer"/);
    assert.throws(() => saveSubagentProfile(cwd, "global", mkProfile({ name: "review" })), /belongs to agent "code-reviewer"/);
    assert.throws(() => saveSubagentProfile(cwd, "project", mkProfile({ name: "review" })), /belongs to agent "code-reviewer"/);
    assert.equal(readFileSync(globalFile, "utf8"), foreignContent);
    assert.equal(readFileSync(projectFile, "utf8"), foreignContent);
  } finally {
    await rm(globalFile, { force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("profile sources order by scope precedence case-insensitively", () => {
  const profiles = [
    { name: "Reviewer", scope: "builtin" },
    { name: "reviewer", scope: "global" },
    { name: "REVIEWER", scope: "workspace" },
    { name: "Reviewer", scope: "project" },
    { name: "other", scope: "builtin" },
  ];
  assert.deepEqual(subagentProfileSources(profiles, "reviewer").map((item) => item.scope), ["project", "workspace", "global", "builtin"]);
});

test("project profiles override built-ins and round-trip their runtime settings", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  saveSubagentProfile(cwd, "project", {
    name: "Explore", displayName: "Repository scout", description: "Inspect this repository", systemPrompt: "Read carefully and report findings.",
    tools: ["read", "grep"], loadSkills: true, loadExtensions: true, model: "anthropic/test-model", thinking: "high", maxTurns: 8,
    inheritContext: true, runInBackground: true, enabled: true,
  });

  const profile = listSubagentProfiles(cwd).find((item) => item.name === "Explore");
  assert.equal(profile.scope, "project");
  assert.equal(profile.displayName, "Repository scout");
  assert.deepEqual(profile.tools, ["read", "grep"]);
  assert.equal(profile.loadSkills, true);
  assert.equal(profile.loadExtensions, true);
  assert.equal(profile.thinking, "high");
  assert.equal(profile.maxTurns, 8);
  assert.equal(profile.inheritContext, true);
  assert.equal(profile.runInBackground, true);

  const source = await readFile(join(cwd, ".pi", "agents", "Explore.md"), "utf8");
  assert.match(source, /max_turns: 8/);
  assert.match(source, /load_skills: true/);
  assert.match(source, /load_extensions: true/);
  assert.match(source, /Read carefully and report findings\./);
});

test("extension selectors stay off the builtin tool list and enable extension loading", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
  await writeFile(
    join(cwd, ".pi", "agents", "legacy.md"),
    "---\ndescription: Legacy\ntools: read, ext:mcp/search, write\ndisallowed_tools: write\n---\nInspect only.\n",
  );
  const profile = listSubagentProfiles(cwd).find((item) => item.name === "legacy");
  assert.deepEqual(profile.tools, ["read"]);
  assert.deepEqual(profile.extensionTools, ["ext:mcp/search"]);
  assert.equal(profile.loadSkills, false);
  assert.equal(profile.loadExtensions, true);
});

test("persisted subagent metadata reconstructs the final run", () => {
  const entries = [
    {
      type: "custom", customType: SUBAGENT_META_TYPE, id: "meta", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        version: 1, parentSessionId: "parent", parentSessionPath: "/tmp/parent.jsonl", parentToolCallId: "tool-call", profile: "Explore",
        description: "Find the parser", task: "Locate parser code", runInBackground: true, createdAt: "2026-01-01T00:00:00.000Z",
      },
    },
    {
      type: "custom", customType: SUBAGENT_RESULT_TYPE, id: "result", parentId: "meta", timestamp: "2026-01-01T00:01:00.000Z",
      data: { version: 1, status: "completed", completedAt: "2026-01-01T00:01:00.000Z", wrappedAtTurnLimit: true, result: "Located it." },
    },
  ];

  assert.deepEqual(readSubagentRun(entries, "child", "/tmp/child.jsonl"), {
    sessionId: "child", sessionPath: "/tmp/child.jsonl", parentSessionId: "parent", parentToolCallId: "tool-call", profile: "Explore",
    description: "Find the parser", task: "Locate parser code", runInBackground: true, status: "completed", createdAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z", wrappedAtTurnLimit: true, result: "Located it.",
  });
});

const mkMetadata = (data, entry = {}) => ({
  type: "custom", customType: SUBAGENT_META_TYPE, ...entry,
  data: { version: 1, parentSessionId: "parent", parentSessionPath: "/tmp/parent.jsonl", ...data },
});

for (const [name, appendSystemPrompt, tools, load, expectedTools] of [
  ["persisted subagent resources restore the exact isolated prompt and tools", ["Review carefully.", "Inherited parent context."],
    ["read", "grep", "web_search", "read"], { loadSkills: true, loadExtensions: true }, ["read", "grep", "web_search"]],
  ["a persisted PowerShell subagent restores its isolated resources on cold reopen", ["Task rules"], ["read", "powershell"],
    { loadSkills: false, loadExtensions: false }, ["read", "powershell"]],
  ["legacy subagent resource snapshots keep skills and extensions disabled", ["Stay focused."], ["read"], {}, ["read"]],
]) {
  test(name, () => {
    const entry = mkMetadata({ resourceSnapshot: { version: 1, appendSystemPrompt, tools, ...load } });
    assert.deepEqual(readSubagentSessionResources([entry]), {
      appendSystemPrompt, tools: expectedTools, loadSkills: false, loadExtensions: false, ...load,
    });
  });
}

test("latest resource metadata wins and unfinished runs are interrupted after restart", () => {
  const meta = {
    type: "custom", customType: SUBAGENT_META_TYPE, id: "meta", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
    data: {
      version: 1, parentSessionId: "parent", parentSessionPath: "/tmp/parent.jsonl", parentToolCallId: "tool-call", profile: "reviewer",
      description: "Review", task: "Review files", runInBackground: true, createdAt: "2026-01-01T00:00:00.000Z",
      resourceSnapshot: { version: 1, appendSystemPrompt: ["Review."], tools: ["read"], loadSkills: false, loadExtensions: true },
    },
  };
  const updated = {...meta, id: "meta-updated", data: { ...meta.data, resourceSnapshot: { ...meta.data.resourceSnapshot, tools: ["read", "search"] } } };
  const queued = { ...meta, id: "queued", customType: "pi-web:subagent-status", data: { version: 1, status: "queued" } };

  assert.deepEqual(readSubagentSessionResources([meta, updated]), {
    appendSystemPrompt: ["Review."], tools: ["read", "search"], loadSkills: false, loadExtensions: true,
  });
  assert.equal(readSubagentRun([meta, queued], "child", "/tmp/child.jsonl").status, "interrupted");
});

test("extension tools are merged while subagent control tools stay excluded", () => {
  assert.deepEqual(
    withSubagentExtensionTools( ["read"], ["web_search", "Agent", "get_subagent_result", "steer_subagent", "web_search"]),
    ["read", "web_search"],
  );
});

test("a child that loads extensions without selectors gets no tool allowlist, so tools registered later are admitted (#883)", () => {
  const control = ["Agent", "get_subagent_result", "steer_subagent", "abort_subagent", "generate_image"];
  assert.deepEqual(subagentToolOptions({ tools: ["read", "grep"] }), { tools: ["read", "grep"], excludeTools: control });
  assert.deepEqual(subagentToolOptions({ tools: ["read", "grep"], allExtensionTools: true }), {
    noTools: "builtin", tools: ["+read", "+grep"], excludeTools: [...control, "bash", "edit", "write", "find", "ls", "powershell"],
  });
  // An empty `tools` would be an allowlist that switches every tool off.
  assert.equal("tools" in subagentToolOptions({ tools: [], allExtensionTools: true }), false);

  const snapshot = (loadExtensions, allExtensionTools) => [{ type: "custom", customType: SUBAGENT_META_TYPE, data: {
    version: 1, parentSessionId: "p", parentSessionPath: "/p", resourceSnapshot: {
      version: 1, appendSystemPrompt: [], tools: ["read"], loadSkills: false, loadExtensions,
      ...(allExtensionTools ? { allExtensionTools: true } : {}),
    },
  } }];
  assert.equal(readSubagentSessionResources(snapshot(true, true)).allExtensionTools, true);
  assert.equal(readSubagentSessionResources(snapshot(false, true)).allExtensionTools, undefined);
  // A snapshot written before the flag keeps its allowlist.
  assert.equal(readSubagentSessionResources(snapshot(true, false)).allExtensionTools, undefined);
  assert.deepEqual(subagentToolOptions(readSubagentSessionResources(snapshot(true, true))).noTools, "builtin");
});

test("MCP servers and codemode/tool_search round-trip through the profile file", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  const saved = saveSubagentProfile(cwd, "project", mkProfile({ tools: ["read", "codemode"], mcpServers: ["browser", "computer"] }));
  const source = await readFile(join(cwd, ".pi", "agents", `${saved.name}.md`), "utf8");
  assert.match(source, /mcp_servers: browser, computer/);
  assert.match(source, /tools: read, codemode/);
  const loaded = listSubagentProfiles(cwd).find((item) => item.name === saved.name);
  assert.deepEqual(loaded.mcpServers, ["browser", "computer"]);
  assert.deepEqual(loaded.tools, ["read", "codemode"]);

  const cleared = saveSubagentProfile(cwd, "project", mkProfile({ mcpServers: [] }));
  assert.equal(cleared.mcpServers, undefined);
  assert.doesNotMatch(await readFile(join(cwd, ".pi", "agents", `${saved.name}.md`), "utf8"), /mcp_servers/);
  assert.deepEqual(saveSubagentProfile(cwd, "project", mkProfile({ mcpServers: ["browser", "*"] })).mcpServers, ["*"]);
  assert.deepEqual(saveSubagentProfile(cwd, "project", mkProfile({ mcpServers: ["all", "none"] })).mcpServers, ["all", "none"]);
});

test("an empty tool selection round-trips without restoring default tools", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  const saved = saveSubagentProfile(cwd, "project", mkProfile({ tools: [] }));
  const loaded = listSubagentProfiles(cwd).find((item) => item.name === saved.name);
  const source = await readFile(join(cwd, ".pi", "agents", `${saved.name}.md`), "utf8");

  assert.deepEqual(saved.tools, []);
  assert.deepEqual(loaded.tools, []);
  assert.match(source, /tools: none/);
});

test("saved profiles normalize runtime values and reject invalid settings", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  const saved = saveSubagentProfile(cwd, "project", mkProfile());
  assert.equal(saved.displayName, "Test agent");
  assert.equal(saved.description, "Test description");
  assert.equal(saved.systemPrompt, "Test prompt.");
  assert.deepEqual(saved.tools, ["read"]);
  assert.equal(saved.model, "provider/model");
  assert.equal(saved.maxTurns, 4);
  assert.equal(saved.loadSkills, false);
  assert.equal(saved.loadExtensions, false);

  saveSubagentProfile(cwd, "project", mkProfile({ name: "isolated-agent", promptMode: "replace", isolation: "worktree", }));
  const configured = listSubagentProfiles(cwd).find((item) => item.name === "isolated-agent");
  assert.equal(configured.promptMode, "replace");
  assert.equal(configured.isolation, "worktree");

  for (const [invalid, error] of [
    [{ name: "../escape" }, /Agent name may contain only/],
    [{ thinking: "extreme" }, /Invalid thinking level/],
    [{ maxTurns: Number.POSITIVE_INFINITY }, /Max turns must be a non-negative number/],
    [{ maxTurns: -1 }, /Max turns must be a non-negative number/],
    [{ tools: ["read", "reed"] }, /Unknown subagent tools: reed/],
    [{ tools: "read" }, /Subagent tools must be an array of strings/],
    [{ extensionTools: "ext:mcp" }, /extensionTools must be an array of strings/],
    [{ extensionTools: ["mcp/search"] }, /Invalid subagent extension tools/],
  ]) assert.throws(() => saveSubagentProfile(cwd, "project", mkProfile(invalid)), error);
});

test("project profiles override workspace profiles and deletion restores the workspace version", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  await mkdir(join(cwd, ".agents", "agents"), { recursive: true });
  await writeFile(join(cwd, ".agents", "agents", "test-agent.md"), "---\ndescription: Workspace version\ntools: read\n---\nWorkspace prompt.\n");
  saveSubagentProfile(cwd, "project", mkProfile({ description: "Project version" }));
  assert.equal(resolveSubagentProfile(cwd, "TEST-AGENT").description, "Project version");

  deleteSubagentProfile(cwd, "project", "test-agent");
  const restored = resolveSubagentProfile(cwd, "test-agent");
  assert.equal(restored.scope, "workspace");
  assert.equal(restored.description, "Workspace version");
});

test("global and project sources with the same name stay visible while project wins at runtime", async () => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagents-"));
  try {
    saveSubagentProfile(cwd, "global", mkProfile({ description: "Global version" }));
    saveSubagentProfile(cwd, "project", mkProfile({ description: "Project version" }));

    const sources = listSubagentProfileSources(cwd) .filter((item) => item.name === "test-agent").sort((a, b) => a.scope.localeCompare(b.scope));
    assert.deepEqual(sources.map((item) => item.scope), ["global", "project"]);
    assert.deepEqual(sources.map((item) => item.description), ["Global version", "Project version"]);

    const effective = resolveSubagentProfile(cwd, "test-agent");
    assert.equal(effective.scope, "project");
    assert.equal(effective.description, "Project version");
  } finally {
    deleteSubagentProfile(cwd, "global", "test-agent");
    await rm(cwd, { recursive: true, force: true });
  }
});

test("global profiles round-trip and deleting an override restores the built-in", async () => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagents-"));
  try {
    const saved = saveSubagentProfile(cwd, "global", mkProfile({
      name: "Explore", displayName: "Global explorer", description: "Global override", tools: ["read", "grep"],
    }));
    assert.equal(saved.scope, "global");
    assert.equal(saved.filePath, join(testAgentDir, "agents", "Explore.md"));
    assert.equal(resolveSubagentProfile(cwd, "Explore").scope, "global");
    assert.equal(resolveSubagentProfile(cwd, "Explore").description, "Global override");

    deleteSubagentProfile(cwd, "global", "Explore");
    const restored = resolveSubagentProfile(cwd, "Explore");
    assert.equal(restored.scope, "builtin");
    assert.equal(restored.displayName, "Explore");
  } finally {
    deleteSubagentProfile(cwd, "global", "Explore");
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a disabled top file hides lower definitions instead of falling back", async () => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagents-"));
  try {
    saveSubagentProfile(cwd, "global", mkProfile({ description: "Global version" }));
    saveSubagentProfile(cwd, "project", mkProfile({ enabled: false }));
    assert.equal(resolveSubagentProfile(cwd, "test-agent"), undefined);
    assert.equal(listSubagentProfiles(cwd).find((item) => item.name === "test-agent").scope, "project");

    setSubagentProfileEnabled(cwd, "test-agent", true);
    assert.equal(resolveSubagentProfile(cwd, "test-agent").scope, "project");
  } finally {
    deleteSubagentProfile(cwd, "global", "test-agent");
    await rm(cwd, { recursive: true, force: true });
  }
});

test("disabling a built-in writes a global stub and enabling removes it", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  const stubPath = join(testAgentDir, "agents", "explore.md");
  setSubagentProfileEnabled(cwd, "Explore", false);
  assert.equal(readFileSync(stubPath, "utf8"), "---\nenabled: false\n---\n");
  assert.equal(resolveSubagentProfile(cwd, "explore"), undefined);
  const top = listSubagentProfiles(cwd).find((item) => item.name === "explore");
  assert.equal(top.disableStub, true);
  assert.equal(top.scope, "global");
  assert.equal(existsSync(join(cwd, ".pi", "agents", "explore.md")), false);

  setSubagentProfileEnabled(cwd, "explore", true);
  assert.equal(existsSync(stubPath), false);
  assert.equal(resolveSubagentProfile(cwd, "explore").scope, "builtin");
});

test("workspace profiles are toggled in place", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  const dir = join(cwd, ".agents", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "reviewer.md"), "---\ndescription: Review\nowner: team\n---\nReview carefully.\n");
  setSubagentProfileEnabled(cwd, "reviewer", false);
  const text = readFileSync(join(dir, "reviewer.md"), "utf8");
  assert.match(text, /enabled: false/);
  assert.match(text, /owner: team/);
  assert.match(text, /Review carefully\./);
  assert.equal(existsSync(join(cwd, ".pi", "agents", "reviewer.md")), false);
});

test("persisted runs distinguish interrupted, failed, aborted, and latest results", () => {
  const meta = {
    type: "custom", customType: SUBAGENT_META_TYPE, id: "meta", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
    data: {
      version: 1, parentSessionId: "parent", parentSessionPath: "/tmp/parent.jsonl", parentToolCallId: "tool-call", profile: "Explore",
      description: "Inspect", task: "Inspect files", runInBackground: false, createdAt: "2026-01-01T00:00:00.000Z",
    },
  };
  assert.equal(readSubagentRun([meta], "child", "/tmp/child.jsonl").status, "interrupted");

  const failed = {
    ...meta, id: "failed", customType: SUBAGENT_RESULT_TYPE,
    data: { version: 1, status: "failed", completedAt: "2026-01-01T00:01:00.000Z", error: "boom" },
  };
  const aborted = {...failed, id: "aborted", data: { version: 1, status: "aborted", completedAt: "2026-01-01T00:02:00.000Z" } };
  assert.equal(readSubagentRun([meta, failed], "child", "/tmp/child.jsonl").status, "failed");
  assert.equal(readSubagentRun([meta, failed], "child", "/tmp/child.jsonl").error, "boom");
  assert.equal(readSubagentRun([meta, failed, aborted], "child", "/tmp/child.jsonl").status, "aborted");
  assert.equal(readSubagentRun([{ ...meta, data: { version: 2 } }], "child", "/tmp/child.jsonl"), null);
});

test("project profile directories cannot escape cwd through symbolic links", async (t) => {
  const base = await trustedTemp(join(tmpdir(), "pi-web-subagent-boundary-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, "project");
  const outside = join(base, "outside");
  await mkdir(join(cwd, ".agents"), { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, "secret.md"), "---\ndescription: Secret\n---\nprivate\n");

  try {
    await symlink(outside, join(cwd, ".agents", "agents"), process.platform === "win32" ? "junction" : "dir");
    await symlink(outside, join(cwd, ".pi", "agents"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (error?.code === "EPERM") {
      t.skip("Creating symbolic links requires additional privileges on this platform");
      return;
    }
    throw error;
  }

  assert.equal(listSubagentProfileSources(cwd).some((item) => item.name === "secret"), false);
  assert.equal(listSubagentProfiles(cwd).some((item) => item.name === "secret"), false);
  assert.throws( () => saveSubagentProfile(cwd, "project", mkProfile({ name: "escaped" })), /outside the project root/);
  assert.throws( () => deleteSubagentProfile(cwd, "project", "secret"), /outside the project root/);
  assert.match(await readFile(join(outside, "secret.md"), "utf8"), /private/);
});

test("saving a profile round-trips unknown frontmatter and ext: selectors", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
  await writeFile(
    join(cwd, ".pi", "agents", "orchestrator.md"),
    [
      "---",
      "name: orchestrator",
      "description: Orchestrator",
      "tools: read, ext:pi-advisor-flow",
      "allowed_subagents: explore, plan",
      "isolation: worktree",
      "prompt_mode: replace",
      "---",
      "Delegate carefully.",
      "",
    ].join("\n"),
  );

  const loaded = listSubagentProfiles(cwd).find((item) => item.name === "orchestrator");
  assert.deepEqual(loaded.extensionTools, ["ext:pi-advisor-flow"]);
  assert.equal(loaded.isolation, "worktree");
  assert.equal(loaded.promptMode, "replace");

  saveSubagentProfile(cwd, "project", { ...loaded, description: "Updated orchestrator", enabled: true, });
  const source = await readFile(join(cwd, ".pi", "agents", "orchestrator.md"), "utf8");
  assert.match(source, /name: orchestrator/);
  assert.match(source, /allowed_subagents:/);
  assert.match(source, /ext:pi-advisor-flow/);
  assert.match(source, /isolation: worktree/);
  assert.match(source, /prompt_mode: replace/);
  assert.match(source, /Updated orchestrator/);
});

test("toggling enabled preserves YAML lists and their comments verbatim", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  const { filePath, name } = saveSubagentProfile(cwd, "project", mkProfile({ tools: ["read", "bash"], mcpServers: ["browser", "computer"] }));
  const source = (await readFile(filePath, "utf8"))
    .replace("tools: read, bash", "tools: [read, bash] # permitted for builds")
    .replace("mcp_servers: browser, computer", "mcp_servers:\n  - browser # isolated\n  - computer # desktop");
  await writeFile(filePath, source);
  setSubagentProfileEnabled(cwd, name, false);
  assert.equal(await readFile(filePath, "utf8"), source.replace("enabled: true", "enabled: false"));
});

for (const denied of [false, true]) test(`toggling enabled preserves interleaved selectors and tool comments (disallowed: ${denied})`, async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  const { filePath, name } = saveSubagentProfile(cwd, "project", mkProfile({ tools: ["read", "bash"] }));
  const source = (await readFile(filePath, "utf8")).replace("tools: read, bash",
    "tools:\n  - read # files\n  - ext:mcp/search # lookup\n  - write # output" + (denied ? "\ndisallowed_tools: write" : ""));
  await writeFile(filePath, source);
  setSubagentProfileEnabled(cwd, name, false);
  assert.equal(await readFile(filePath, "utf8"), source.replace("enabled: true", "enabled: false"));
});

test("toggling enabled preserves commented tool defaults with disallowed tools", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  const { filePath, name } = saveSubagentProfile(cwd, "project", mkProfile({ tools: ["read"] }));
  const source = (await readFile(filePath, "utf8")).replace("tools: read", "tools:\n  - all # defaults\ndisallowed_tools: write");
  await writeFile(filePath, source);
  setSubagentProfileEnabled(cwd, name, false);
  assert.equal(await readFile(filePath, "utf8"), source.replace("enabled: true", "enabled: false"));
});

test("saving changes only edited fields, preserving YAML spelling, comments and line endings", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  const { filePath } = saveSubagentProfile(cwd, "project", mkProfile({ promptMode: "append", isolation: "worktree" }));
  const original = (await readFile(filePath, "utf8"))
    .replace("description: Test description", 'description: "Test description"  # for users')
    .replace("enabled: true", "enabled: true  # active")
    .replace("model: provider/model", [
      "model: provider/model",
      "",
      "# External metadata",
      "version: 1.10",
      "ticket: 0042",
      "id: 1871234567890123456",
      "owner: 'team'  # keep quotes",
      "limits: &limits { cost: 2.50 }",
      "night: *limits",
      "notes: |",
      "  enabled: true",
    ].join("\n"));
  for (const newline of ["\n", "\r\n"]) {
    const source = original.replaceAll("\n", newline);
    await writeFile(filePath, source);
    const loaded = resolveSubagentProfile(cwd, "test-agent");
    saveSubagentProfile(cwd, "project", {
      ...loaded, enabled: false, model: undefined, loadSkills: true, promptMode: "replace", isolation: "off",
    });
    assert.equal(await readFile(filePath, "utf8"), source
      .replace("enabled: true  # active", "enabled: false  # active")
      .replace("model: provider/model" + newline, "")
      .replaceAll("skills: false", "skills: true")
      .replace("prompt_mode: append", "prompt_mode: replace")
      .replace("isolation: worktree", "isolation: 'off'"));
  }
});

test("unsafe flow mappings and dependent aliases leave the profile and inherited seed untouched", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  const { filePath } = saveSubagentProfile(cwd, "workspace", mkProfile());
  const projectPath = join(cwd, ".pi", "agents", "test-agent.md");
  for (const yaml of ["{ description: Old, version: 1.10 }", "description: &desc Old\nowner: *desc"]) {
    const source = `---\n${yaml}\n---\nPrompt`;
    await writeFile(filePath, source);
    for (const scope of ["workspace", "project"]) {
      assert.throws(() => saveSubagentProfile(cwd, scope, mkProfile()), /cannot safely preserve unmanaged frontmatter/);
      assert.equal(await readFile(filePath, "utf8"), source);
      assert.equal(existsSync(projectPath), false);
    }
  }
});

test("named skills and extensions fail closed instead of widening to all resources", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
  await writeFile(
    join(cwd, ".pi", "agents", "aliased.md"),
    "---\ndescription: Aliased\nskills: true\nextensions: pi-advisor-flow\n---\nUse the whitelist.\n",
  );
  const loaded = listSubagentProfiles(cwd).find((item) => item.name === "aliased");
  assert.equal(loaded.enabled, false);
  assert.equal(loaded.loadSkills, false);
  assert.equal(loaded.loadExtensions, false);
  assert.match(loaded.configurationError, /extensions named lists are not supported/);
  assert.throws(() => resolveSubagentProfile(cwd, "aliased"), /Invalid subagent profile.*extensions named lists are not supported/);
});

test("invalid project profiles remain authoritative and report their configuration errors", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-");
  await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
  await writeFile(join(cwd, ".pi", "agents", "Explore.md"), "---\ndescription: Broken override\ntools: read, reed\n---\nInspect.\n");

  const unknownTool = listSubagentProfiles(cwd).find((item) => item.name === "Explore");
  assert.equal(unknownTool.scope, "project");
  assert.equal(unknownTool.enabled, false);
  assert.match(unknownTool.configurationError, /Unknown subagent tools: reed/);
  assert.throws( () => resolveSubagentProfile(cwd, "Explore"), /Invalid subagent profile.*Unknown subagent tools: reed/);

  await writeFile(join(cwd, ".pi", "agents", "Explore.md"), "---\ninvalid: [\n---\nInspect.\n");
  const malformed = listSubagentProfiles(cwd).find((item) => item.name === "Explore");
  assert.equal(malformed.scope, "project");
  assert.match(malformed.configurationError, /Invalid frontmatter/);
  assert.throws(() => resolveSubagentProfile(cwd, "Explore"), /Invalid frontmatter/);

  await writeFile(join(cwd, ".pi", "agents", "Explore.md"), "---\ntools: 42\n---\nInspect.\n");
  assert.throws( () => resolveSubagentProfile(cwd, "Explore"), /Subagent tools must be a string or an array of strings/);
});

test("extension tool selectors match package names and optional tool names", () => {
  const extensions = [
    { path: "/tmp/node_modules/pi-advisor-flow/index.ts", sourceInfo: { source: "npm:pi-advisor-flow" }, tools: new Map([["advise", {}], ["Agent", {}]]) },
    { path: "/tmp/node_modules/other-ext/index.ts", sourceInfo: { source: "npm:other-ext" }, tools: new Map([["search", {}]]) },
  ];
  assert.deepEqual(selectSubagentExtensionTools(extensions, ["ext:pi-advisor-flow"]), ["advise"]);
  assert.deepEqual(selectSubagentExtensionTools(extensions, ["ext:other-ext/search"]), ["search"]);
  assert.deepEqual( [...selectSubagentExtensionTools(extensions, ["ext:*"])].sort(), ["advise", "search"]);
});

test("ext selectors resolve scoped pins, file aliases, longest names and exact tool names", () => {
  const graph = {
    path: "/packages/codegraph/extension.ts", sourceInfo: { origin: "package", source: "npm:@vndv/pi-codegraph@1.2.3" },
    tools: new Map([["Search", {}], ["edit_graph", {}], ["Agent", {}]]),
  };
  const short = { path: "/tmp/@vndv/index.ts", tools: new Map([["pi-codegraph", {}]]) };
  for (const name of ["@vndv/pi-codegraph", "pi-codegraph", "codegraph", "extension", "extension.ts"]) {
    for (const suffix of ["", "/", "/*"]) {
      assert.deepEqual(selectSubagentExtensionTools([short, graph], [`EXT:${name.toUpperCase()}${suffix}`]), ["Search", "edit_graph"]);
    }
  }
  assert.deepEqual(selectSubagentExtensionTools([short, graph], ["ext:@vndv/pi-codegraph/Search"]), ["Search"]);
  assert.deepEqual(selectSubagentExtensionTools([graph], ["ext:codegraph/search"]), []);
  assert.deepEqual(selectSubagentExtensionTools([graph], ["ext:codegraph/Search/extra"]), []);
  assert.deepEqual(selectSubagentExtensionTools([graph], ["ext:code*"]), []);
  assert.deepEqual(selectSubagentExtensionTools([graph], ["ext:@vndv/pi-codegraph"], ["ext:extension/Search"]), ["edit_graph"]);
  assert.deepEqual(selectSubagentExtensionTools([graph], ["ext:extension"], ["ext:pi-codegraph/*"]), []);
  assert.deepEqual(selectSubagentExtensionTools([graph], ["ext:extension"], ["ext:*"]), []);
});

test("ext selectors refuse ambiguous units but allow multiple files of the same package", () => {
  const extension = (path, source, tools, origin = "package") => ({
    path, sourceInfo: { source, origin }, tools: new Map(tools.map((tool) => [tool, {}])),
  });
  const a = extension("/a/extensions/index.ts", "npm:@a/tool@1", ["a"]);
  const b = extension("/b/extensions/index.ts", "npm:@b/tool@1", ["b"]);
  assert.deepEqual(selectSubagentExtensionTools([a, b], ["ext:tool", "ext:index", "ext:extensions"]), []);
  assert.deepEqual(selectSubagentExtensionTools([a, b], ["ext:@a/tool"]), ["a"]);
  const same = extension("/a/extensions/extra.ts", a.sourceInfo.source, ["extra"]);
  assert.deepEqual(selectSubagentExtensionTools([a, same], ["ext:tool"]), ["a", "extra"]);
  const shorter = extension("/short/@a/index.ts", "local", ["tool"], "user");
  const collision = extension("/collision/extension.ts", "npm:@a/tool@2", ["collision"]);
  assert.deepEqual(selectSubagentExtensionTools([shorter, a, collision], ["ext:@a/tool"]), []);
  for (const source of ["auto", "local"]) {
    const locals = [
      extension("/repo/extensions/first.ts", source, ["first"], "project"),
      extension("/repo/extensions/second.ts", source, ["second"], "project"),
    ];
    assert.deepEqual(selectSubagentExtensionTools(locals, ["ext:extensions", `ext:${source}`]), []);
    assert.deepEqual(selectSubagentExtensionTools(locals, ["ext:first"]), ["first"]);
  }
});

test("profile deny aliases survive parse and saves without widening the final grant", async (t) => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagent-deny-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
  await writeFile(join(cwd, ".pi", "agents", "deny.md"), "---\ntools: read, EXT:@scope/pkg, ext:@scope/pkg\ndisallowed_tools: ext:alias\n---\nTask\n");
  const loaded = resolveSubagentProfile(cwd, "deny");
  assert.deepEqual(loaded.disallowedExtensionTools, ["ext:alias"]);
  const extensions = [{ path: "/pkg/alias.ts", sourceInfo: { origin: "package", source: "npm:@scope/pkg@1.2.3" }, tools: new Map([["search", {}]]), }];
  assert.deepEqual(selectSubagentExtensionTools(extensions, loaded.extensionTools, loaded.disallowedExtensionTools), []);
  saveSubagentProfile(cwd, "project", loaded);
  const saved = await readFile(loaded.filePath, "utf8");
  assert.equal((saved.match(/ext:@scope\/pkg/gi) ?? []).length, 1);
  assert.match(saved, /disallowed_tools: ext:alias/);
});

test("project availability switch writes a stub, then drops it back to the inherited state", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-avail-");
  saveSubagentProfile(cwd, "global", mkProfile({ name: "reviewer" }));
  const stubPath = join(cwd, ".pi", "agents", "reviewer.md");

  setSubagentProjectAvailability(cwd, "reviewer", false);
  assert.equal(readFileSync(stubPath, "utf8"), "---\nenabled: false\n---\n");
  assert.equal(resolveSubagentProfile(cwd, "reviewer"), undefined);

  // Already a stub: disabling again does nothing, enabling removes it.
  setSubagentProjectAvailability(cwd, "reviewer", false);
  assert.equal(existsSync(stubPath), true);
  setSubagentProjectAvailability(cwd, "reviewer", true);
  assert.equal(existsSync(stubPath), false);
  assert.equal(resolveSubagentProfile(cwd, "reviewer").scope, "global");
});

test("project availability toggles a project definition in place and ignores inherited off agents", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-avail2-");
  saveSubagentProfile(cwd, "project", mkProfile({ name: "local-only", enabled: true }));
  const projectPath = join(cwd, ".pi", "agents", "local-only.md");

  setSubagentProjectAvailability(cwd, "local-only", false);
  let text = readFileSync(projectPath, "utf8");
  assert.match(text, /enabled: false/);
  assert.match(text, /Test prompt/);
  setSubagentProjectAvailability(cwd, "local-only", true);
  assert.match(readFileSync(projectPath, "utf8"), /enabled: true/);

  // A globally-disabled agent with no project file stays off; there is no definition to enable.
  saveSubagentProfile(cwd, "global", mkProfile({ name: "elsewhere", enabled: false }));
  setSubagentProjectAvailability(cwd, "elsewhere", true);
  assert.equal(existsSync(join(cwd, ".pi", "agents", "elsewhere.md")), false);
  setSubagentProjectAvailability(cwd, "elsewhere", false);
  assert.equal(existsSync(join(cwd, ".pi", "agents", "elsewhere.md")), false);
});

test("import previews and byte-copies definitions, skipping conflicts and invalid files", async () => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagents-import-"));
  const source = await trustedTemp(join(tmpdir(), "pi-web-subagents-src-"));
  try {
    mkdirSync(join(source, ".pi", "agents"), { recursive: true });
    writeFileSync(join(source, ".pi", "agents", "good.md"), "---\ndescription: Imported\nowner: team\n---\nImported prompt.\n");
    writeFileSync(join(source, ".pi", "agents", "broken.md"), "---\nbroken: [\n---\n");
    saveSubagentProfile(cwd, "project", mkProfile({ name: "conflict" }));
    writeFileSync(join(source, ".pi", "agents", "conflict.md"), "---\ndescription: Clash\n---\nClash.\n");

    const items = listImportableAgentFiles(cwd, source);
    assert.equal(countImportableAgentFiles(source), 3);
    const byFile = new Map(items.map((item) => [item.file, item]));
    assert.equal(byFile.get("good.md").error, undefined);
    assert.deepEqual(byFile.get("good.md").existsIn, { global: false, project: false });
    assert.ok(byFile.get("broken.md").error);
    assert.deepEqual(byFile.get("conflict.md").existsIn, { global: false, project: true });

    const result = importAgentProfiles(cwd, source, "project", ["good.md", "broken.md", "conflict.md", "../escape.md"]);
    assert.deepEqual(result.imported, ["good.md"]);
    const reasons = new Map(result.skipped.map((skip) => [skip.file, skip.reason]));
    assert.match(reasons.get("broken.md"), /Invalid/i);
    assert.equal(reasons.get("conflict.md"), "Already exists");
    assert.equal(reasons.get("../escape.md"), "Invalid file name");
    // Byte copy keeps frontmatter keys the app does not model.
    const text = readFileSync(join(cwd, ".pi", "agents", "good.md"), "utf8");
    assert.match(text, /owner: team/);
    assert.match(text, /Imported prompt/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("import neither previews nor follows symlinks", async (t) => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagents-link-"));
  const source = await trustedTemp(join(tmpdir(), "pi-web-subagents-link-src-"));
  const outside = await trustedTemp(join(tmpdir(), "pi-web-subagents-link-out-"));
  t.after(() => Promise.all([rm(cwd, { recursive: true, force: true }), rm(source, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  const secretPath = join(outside, "secret.md");
  writeFileSync(secretPath, "---\ndescription: Secret\n---\nSecret prompt.\n");
  mkdirSync(join(source, ".pi", "agents"), { recursive: true });
  await symlink(secretPath, join(source, ".pi", "agents", "link.md"));

  // The preview lists regular files only, so the link is never offered.
  assert.deepEqual(listImportableAgentFiles(cwd, source), []);

  // Even a hand-crafted request cannot pull the link target into the project.
  const result = importAgentProfiles(cwd, source, "project", ["link.md"]);
  assert.deepEqual(result.imported, []);
  assert.equal(result.skipped[0].reason, "Not a regular file");
  assert.equal(existsSync(join(cwd, ".pi", "agents", "link.md")), false);
});

test("writes into a trust-requiring project are refused until the project is trusted", async () => {
  const cwd = await createTempDirectory(join(tmpdir(), "pi-web-subagents-trust-"));
  try {
    // .pi/settings.json is on the SDK's trust-requiring resource list.
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), "{}\n");

    assert.throws(() => saveSubagentProfile(cwd, "project", mkProfile({ name: "gated" })), ProjectNotTrustedError);
    assert.throws(() => setSubagentProjectAvailability(cwd, "explore", false), ProjectNotTrustedError);
    assert.throws(() => importAgentProfiles(cwd, cwd, "project", ["x.md"]), ProjectNotTrustedError);
    assert.equal(existsSync(join(cwd, ".pi", "agents")), false);

    trustProject(cwd, testAgentDir);
    saveSubagentProfile(cwd, "project", mkProfile({ name: "gated" }));
    assert.equal(existsSync(join(cwd, ".pi", "agents", "gated.md")), true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a first project agent write records trust for the folder it makes trust-requiring", async () => {
  const cwd = await createTempDirectory(join(tmpdir(), "pi-web-subagents-first-write-"));
  try {
    await writeProjectAgents(cwd, () => setSubagentProjectAvailability(cwd, "explore", false));
    // Without the recorded trust the stub just written would be ignored at runtime.
    assert.equal(listSubagentProfiles(cwd).find((item) => item.name === "explore")?.enabled, false);
    setSubagentProjectAvailability(cwd, "explore", true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("availability switch toggles a file whose basename differs from its frontmatter name", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-case-");
  const dir = join(cwd, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  // Hand-written: basename reviewer.md, frontmatter name Reviewer.
  writeFileSync(join(dir, "reviewer.md"), "---\nname: Reviewer\ndescription: Review\n---\nReview carefully.\n");

  setSubagentProjectAvailability(cwd, "Reviewer", false);
  const text = readFileSync(join(dir, "reviewer.md"), "utf8");
  assert.match(text, /enabled: false/);
  assert.match(text, /Review carefully\./);
  // The toggle must stay inside the original file, never fork a second definition.
  assert.equal(existsSync(join(dir, "Reviewer.md")), false);

  setSubagentProjectAvailability(cwd, "Reviewer", true);
  assert.match(readFileSync(join(dir, "reviewer.md"), "utf8"), /enabled: true/);
  assert.equal(existsSync(join(dir, "Reviewer.md")), false);
});

test("import treats the same logical agent under a different file name as existing", async () => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagents-logical-"));
  const source = await trustedTemp(join(tmpdir(), "pi-web-subagents-logical-src-"));
  try {
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "agents", "alice.md"), "---\nname: alice\ndescription: A\n---\nA.\n");
    // Same logical agent (name: alice) under a different file name in the source.
    mkdirSync(join(source, ".pi", "agents"), { recursive: true });
    writeFileSync(join(source, ".pi", "agents", "bob.md"), "---\nname: alice\ndescription: Clone\n---\nClone.\n");

    const [preview] = listImportableAgentFiles(cwd, source);
    assert.equal(preview.existsIn.project, true);

    const result = importAgentProfiles(cwd, source, "project", ["bob.md"]);
    assert.deepEqual(result.imported, []);
    assert.equal(result.skipped[0].reason, "Already exists");
    assert.equal(existsSync(join(cwd, ".pi", "agents", "bob.md")), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("a folder without .pi/agents offers nothing, and a linked .pi/agents is ignored", async (t) => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagents-none-"));
  const plain = await trustedTemp(join(tmpdir(), "pi-web-subagents-plain-"));
  const linked = await trustedTemp(join(tmpdir(), "pi-web-subagents-linked-"));
  const outside = await trustedTemp(join(tmpdir(), "pi-web-subagents-outside-"));
  t.after(() => Promise.all([cwd, plain, linked, outside].map((dir) => rm(dir, { recursive: true, force: true }))));
  // A stray README must never look like an agent.
  writeFileSync(join(plain, "README.md"), "# notes\n");
  writeFileSync(join(outside, "leak.md"), "---\ndescription: Leak\n---\nLeak.\n");
  mkdirSync(join(linked, ".pi"), { recursive: true });
  await symlink(outside, join(linked, ".pi", "agents"));

  assert.deepEqual(listImportableAgentFiles(cwd, plain), []);
  assert.equal(countImportableAgentFiles(linked), 0);
  assert.deepEqual(importAgentProfiles(cwd, linked, "project", ["leak.md"]).imported, []);
});

test("project availability follows the effective definition, not display-name order", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-top-");
  // A global copy that sorts after the built-in by display name and is switched off.
  saveSubagentProfile(cwd, "global", mkProfile({ name: "explore", displayName: "Zzz explore", enabled: false }));
  setSubagentProjectAvailability(cwd, "explore", false);
  assert.equal(existsSync(join(cwd, ".pi", "agents", "explore.md")), false);
});

test("a project copy of an inherited agent starts from its frontmatter, then stands on its own", async () => {
  const cwd = await trustedTemp(join(tmpdir(), "pi-web-subagents-copy-"));
  try {
    const globalDir = join(testAgentDir, "agents");
    mkdirSync(globalDir, { recursive: true });
    const metadata = "# External metadata\nversion: 1.10\nticket: 0042\nid: 1871234567890123456\nowner: team\n";
    writeFileSync(join(globalDir, "shared.md"), `---\ndescription: Shared\nprompt_mode: replace\n${metadata}---\nShared prompt.\n`);

    saveSubagentProfile(cwd, "project", mkProfile({ name: "shared", description: "Local" }));
    const projectPath = join(cwd, ".pi", "agents", "shared.md");
    let text = readFileSync(projectPath, "utf8");
    assert.match(text, /description: Local/);
    assert.match(text, /prompt_mode: replace/);
    assert.ok(text.includes(metadata));

    // A disable stub also seeds from the inherited file, not the write target.
    writeFileSync(projectPath, "---\nenabled: false\n---\n");
    saveSubagentProfile(cwd, "project", mkProfile({ name: "shared", description: "Local" }));
    assert.equal(readFileSync(projectPath, "utf8"), text);

    // Once it exists it is its own source: a key removed by hand is not re-seeded.
    writeFileSync(projectPath, text.replace("owner: team\n", ""));
    saveSubagentProfile(cwd, "project", mkProfile({ name: "shared", description: "Local 2" }));
    text = readFileSync(projectPath, "utf8");
    assert.doesNotMatch(text, /owner: team/);
    assert.match(text, /description: Local 2/);
    assert.equal(readFileSync(join(globalDir, "shared.md"), "utf8").includes("Shared prompt."), true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(join(testAgentDir, "agents", "shared.md"), { force: true });
  }
});

test("deleting a project definition finds it by name even when the file name differs", async (t) => {
  const cwd = await mkProject(t, "pi-web-subagents-del-");
  const dir = join(cwd, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "mine.md"), "---\nname: Reviewer\ndescription: Mine\n---\nMine.\n");
  deleteSubagentProfile(cwd, "project", "Reviewer");
  assert.equal(existsSync(join(dir, "mine.md")), false);
});

// Bridge, input, prompt, queue, settings, usage and worktree helpers
{
  const jiti = makeJiti(import.meta.url);

  // subagent-bridge
  const { createSubagentBridge, createSubagentBridgeV2, installSubagentBridge } = await jiti.import("./subagent-bridge.ts");
  const { createSubagentController } = await jiti.import("./subagent-runtime.ts");

  function host({ sessionId = "parent", tools = ["read", "Agent"], header = {}, entries = [] } = {}) {
    const sessionManager = { getHeader: () => header, getEntries: () => entries, getSessionId: () => sessionId };
    return {
      cwd: "/project", isAlive: () => true,
      inner: {
        sessionManager, getActiveToolNames: () => tools, scopedModels: [{ model: { provider: "claude", id: "opus" } }],
        modelRuntime: { getAvailableSnapshot: () => [{ provider: "claude", id: "opus" }, { provider: "x", id: "y" }] },
      },
    };
  }

  const profiles = [
    { name: "explore", description: "Read code", enabled: true, inheritContext: false, model: "x/y", tools: ["read"] },
    { name: "writer", description: "Edit prose", enabled: true, inheritContext: false, tools: [] },
    { name: "off", description: "Disabled", enabled: false, inheritContext: false, tools: [] },
  ];

  const run = { sessionId: "child", parentToolCallId: "call", profile: "explore", description: "d", status: "queued", runInBackground: false, createdAt: "t" };

  test("both bridge versions install independently and follow the same Agent eligibility", (t) => {
    const meta = { type: "custom", customType: "pi-web:subagent", data: { version: 1, parentSessionId: "p", parentSessionPath: "/p" } };
    for (const [version, createBridge] of [[1, createSubagentBridge], [2, createSubagentBridgeV2]]) {
      const bridgeFor = (session) => createBridge({}, () => session, () => profiles);
      const bridge = bridgeFor(host());
      const key = Symbol.for(`pi-web.subagent-bridge.v${version}`);
      const previous = globalThis[key];
      t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
      installSubagentBridge(bridge);
      assert.equal(globalThis[key], bridge);
      assert.equal(bridge.version, version);
      assert.deepEqual(bridge.available("parent"), {
        profiles: [
          { name: "explore", description: "Read code", model: "x/y", inheritContext: false, canReadFiles: true },
          { name: "writer", description: "Edit prose", inheritContext: false, canReadFiles: false },
        ],
        models: ["claude/opus"],
      });
      assert.equal(bridgeFor(host({ tools: ["read"] })).available("parent"), null);
      assert.equal(bridgeFor(host({ header: { piWebSide: { parentSessionId: "main" } } })).available("parent"), null);
      assert.equal(bridgeFor(host({ entries: [meta] })).available("parent"), null);
      assert.equal(bridgeFor(undefined).available("parent"), null);
    }
    assert.equal(globalThis[Symbol.for("pi-web.subagent-bridge.v1")].version, 1);
  });

  test("bridged runs are foreground without the parent's signal, and resume keeps the child's title", async () => {
    const calls = [];
    const execution = { run, completion: Promise.resolve({ ...run, status: "completed", result: "done" }) };
    const controller = {
      extensionRuntime: {
        start: async (request) => { calls.push(["start", request]); return execution; },
        resume: async (request) => { calls.push(["resume", request]); return execution; },
      },
      wait: async (id) => (id === "child" ? { ...run, status: "completed", result: "the report" } : null),
    };
    const parent = host();
    const bridge = createSubagentBridge(controller, () => parent, () => profiles);

    const started = await bridge.start({ parentSessionId: "parent", parentToolCallId: "call", profile: "explore", task: "look", description: "d", model: "claude/opus", inputFiles: ["notes.md"], isolation: "worktree" });
    assert.equal(started.details.kind, "pi-web-subagent");
    assert.equal(started.details.sessionId, "child");
    const [, startRequest] = calls[0];
    assert.equal(startRequest.runInBackground, false);
    assert.equal(startRequest.signal, undefined);
    assert.equal(startRequest.parentContext.sessionManager, parent.inner.sessionManager);
    assert.equal(startRequest.model, "claude/opus");
    assert.equal(startRequest.inputFiles, undefined);
    assert.equal(startRequest.isolation, undefined);

    await bridge.resume({ parentSessionId: "parent", parentToolCallId: "call2", sessionId: "child", task: "more", description: "Ignored by v1" });
    assert.equal(calls[1][1].description, "");
    assert.equal(calls[1][1].runInBackground, false);

    assert.equal((await bridge.wait("child")).text, "the report");
    await assert.rejects(bridge.wait("nope"), /Unknown subagent/);

    const denied = createSubagentBridge(controller, () => host({ tools: [] }), () => profiles);
    await assert.rejects(denied.start({ parentSessionId: "parent", parentToolCallId: "c", profile: "explore", task: "t", description: "" }), /cannot start/);
  });

  test("bridge v2 forwards native start and resume options", async (t) => {
    const execution = { run: { ...run, runInBackground: true }, completion: Promise.resolve(run) };
    const start = t.mock.fn(async () => execution);
    const resume = t.mock.fn(async () => execution);
    const bridge = createSubagentBridgeV2({ extensionRuntime: { start, resume } }, () => host(), () => profiles);
    const inputFiles = ["notes.md", "docs/task.md"];
    await bridge.start({ parentSessionId: "parent", parentToolCallId: "call", profile: "explore", task: "look", description: "Review", inputFiles, isolation: "worktree" });
    const [startRequest] = start.mock.calls[0].arguments;
    assert.equal(startRequest.inputFiles, inputFiles);
    assert.equal(startRequest.isolation, "worktree");

    const request = { parentSessionId: "parent", parentToolCallId: "call2", sessionId: "child", task: "more" };
    await bridge.resume({ ...request, description: "New title", model: "claude/opus", thinking: "high" });
    await bridge.resume(request);
    await bridge.resume({ ...request, description: "" });
    assert.deepEqual(resume.mock.calls.map(({ arguments: [params] }) => params.description), ["New title", "", ""]);

    // Agent's own rules, shared rather than copied by callers
    await assert.rejects(bridge.start({ parentSessionId: "parent", parentToolCallId: "c", task: "t", description: "d" }), /subagent_type is required: general-purpose is disabled\. Available types: explore, writer\./);
    const withDefault = createSubagentBridgeV2({ extensionRuntime: { start, resume } }, () => host(), () => [...profiles, { name: "General-Purpose", description: "All", enabled: true, inheritContext: false }]);
    await withDefault.start({ parentSessionId: "parent", parentToolCallId: "c", task: "t", description: "d" });
    assert.equal(start.mock.calls.at(-1).arguments[0].profile, "General-Purpose");
    assert.equal("model" in resume.mock.calls[0].arguments[0], false);
    assert.equal("thinking" in resume.mock.calls[0].arguments[0], false);
    await assert.rejects(bridge.resume({ ...request, inputFiles: ["a.md"], isolation: "worktree" }), /create-only options: input_files, isolation/);
    assert.equal(resume.mock.callCount(), 3);
  });

  test("bridge v2 steers only a running child owned by an eligible parent", async (t) => {
    const previousRuns = globalThis.__piSubagentRuns;
    const child = { run: { ...run, parentSessionId: "parent", status: "running" } };
    globalThis.__piSubagentRuns = new Map([["child", child]]);
    t.after(() => { globalThis.__piSubagentRuns = previousRuns; });
    const steer = t.mock.fn(async () => {});
    const sessions = new Map([
      ["parent", host()],
      ["other", host({ sessionId: "other" })],
      ["ineligible", host({ sessionId: "ineligible", tools: ["read"] })],
      ["child", { isAlive: () => true, isRunning: () => true, inner: { steer } }],
    ]);
    const getSession = (id) => sessions.get(id);
    const controller = createSubagentController({ getSession });
    const runtimeSteer = t.mock.method(controller.extensionRuntime, "steer");
    const bridge = createSubagentBridgeV2(controller, getSession, () => profiles);
    const request = { parentSessionId: "parent", sessionId: "child", message: "  Focus on the tests.  " };

    await assert.rejects(bridge.steer({ ...request, parentSessionId: "ineligible" }), /cannot start/);
    assert.equal(runtimeSteer.mock.callCount(), 0);
    await assert.rejects(bridge.steer({ ...request, parentSessionId: "other" }), /does not belong to this parent/);
    assert.equal(steer.mock.callCount(), 0);
    assert.deepEqual(await bridge.steer(request), { text: "Message queued for child. If the subagent is stuck, use abort_subagent; once it has stopped, continue it with Agent resume." });
    assert.deepEqual(runtimeSteer.mock.calls.at(-1).arguments, ["parent", "child", request.message]);
    assert.deepEqual(steer.mock.calls[0].arguments, ["Focus on the tests."]);

    child.run = { ...child.run, status: "completed", result: "Final report" };
    assert.match((await bridge.steer(request)).text, /already finished.*Message not delivered.*Agent resume[\s\S]*Final report/);
    assert.equal(steer.mock.callCount(), 1);

    child.run = { ...child.run, status: "running" };
    steer.mock.mockImplementation(async () => {
      child.run = { ...child.run, status: "completed", result: "Just finished" };
      throw new Error("Subagent is not running");
    });
    assert.match((await bridge.steer(request)).text, /Message not delivered[\s\S]*Just finished/);

    for (const later of [false, true]) {
      child.run = { ...child.run, status: "running", parentToolCallId: "original" };
      const failure = new Error("Steering failed");
      steer.mock.mockImplementation(async () => {
        if (later) child.run = { ...child.run, status: "completed", parentToolCallId: "resumed" };
        throw failure;
      });
      await assert.rejects(bridge.steer(request), (error) => error === failure);
    }
  });

  test("bridge v2 result names the parent's known subagents for a mistyped ID", async () => {
    const card = { type: "message", message: { role: "toolResult", details: { kind: "pi-web-subagent", sessionId: "child-123", description: "Review", profile: "explore" } } };
    const parent = host({ entries: [card] });
    const controller = createSubagentController({ getSession: (id) => (id === "parent" ? parent : undefined), resolveSessionPath: async () => null });
    const bridge = createSubagentBridgeV2(controller, (id) => (id === "parent" ? parent : undefined), () => profiles);
    await assert.rejects(bridge.result({ parentSessionId: "parent", sessionId: "child-12" }), /child-123/);
  });

  test("bridge v2 enforces ownership and does not consume a child that is still stopping", async (t) => {
    const previousRuns = globalThis.__piSubagentRuns;
    const child = { run: { ...run, parentSessionId: "parent", status: "running", runInBackground: true } };
    globalThis.__piSubagentRuns = new Map([["child", child]]);
    t.after(() => { globalThis.__piSubagentRuns = previousRuns; });
    const stop = Promise.withResolvers();
    t.after(stop.resolve);
    let aborts = 0;
    const sessions = new Map([
      ["parent", host()],
      ["other", host({ sessionId: "other" })],
      ["child", { isAlive: () => true, isRunning: () => true, inner: { abort() { aborts++; return stop.promise; } } }],
    ]);
    const getSession = (id) => sessions.get(id);
    const controller = createSubagentController({ getSession, resolveSessionPath: async () => null, abortSettleWaitMs: 5 });
    const consume = t.mock.method(controller.extensionRuntime, "consume");
    const bridge = createSubagentBridgeV2(controller, getSession, () => profiles);
    for (const method of ["result", "abort"]) {
      await assert.rejects(bridge[method]({ parentSessionId: "other", sessionId: "child" }), /does not belong to this parent/);
      await assert.rejects(bridge[method]({ parentSessionId: "parent", sessionId: "missing" }), /Subagent not found: missing/);
    }
    assert.equal(aborts, 0);
    // Parent Stop ends a result wait without consuming, so the report still reaches the next turn.
    const turn = new AbortController();
    setTimeout(() => turn.abort(), 20);
    await assert.rejects(bridge.result({ parentSessionId: "parent", sessionId: "child", waitMs: 5_000, signal: turn.signal }), /Result wait aborted/);
    assert.equal(consume.mock.callCount(), 0);
    const result = await bridge.abort({ parentSessionId: "parent", sessionId: "child" });
    assert.equal(result.text, "Stop requested for subagent child; it is still running. Its result will be delivered after it settles.");
    assert.equal(result.details.status, "running");
    assert.equal(aborts, 1);
    assert.equal(consume.mock.callCount(), 0);
  });

  // subagent-input
  const {
    appendSubagentInputFileReferences, appendSubagentInputFiles, loadSubagentInputFiles, loadSubagentInputPaths,
    MAX_SUBAGENT_INPUT_BYTES, MAX_SUBAGENT_INPUT_FILES, subagentHasFileReadingTools, subagentInputByteLimit, subagentInputFilesDescription,
  } = await jiti.import("./subagent-input.ts");

  test("checks cumulative stat sizes before reading, then checks actual bytes for growth", async (t) => {
    const require = createRequire(import.meta.url);
    const jiti = makeJiti(import.meta.url);
    const security = await jiti.import("./path-security.ts");
    const paths = await jiti.import("./paths.ts");
    const { outputText } = ts.transpileModule(fs.readFileSync(new URL("./subagent-input.ts", import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    });
    const exports = {};
    runInNewContext(outputText, { exports, TextDecoder, require(id) {
      if (id === "./path-security") return security;
      if (id === "./paths") return paths;
      return require(id);
    } });
    const { loadSubagentInputFiles } = exports;
    const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-size-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(join(cwd, "a.txt"), "1234");
    await writeFile(join(cwd, "b.txt"), "5678");
    const read = fs.readFileSync;
    const reads = [];
    const mock = t.mock.method(fs, "readFileSync", (path, ...args) => { reads.push(path); return read(path, ...args); });
    assert.throws(() => loadSubagentInputFiles(cwd, ["a.txt", "b.txt"], 7), /7-byte total limit/);
    assert.deepEqual(reads, [join(cwd, "a.txt")]);
    reads.length = 0;
    assert.throws(() => loadSubagentInputFiles(cwd, ["a.txt"], 3), /3-byte total limit/);
    assert.deepEqual(reads, []);
    mock.mock.restore();
    t.mock.method(fs, "readFileSync", () => Buffer.from("grew after stat"));
    assert.throws(() => loadSubagentInputFiles(cwd, ["a.txt"], 4), /4-byte total limit/);
  });

  test("loads cwd-relative UTF-8 files and formats them as delegated user input", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-"));
    try {
      await mkdir(join(cwd, "docs"));
      await writeFile(join(cwd, "docs", "article.md"), "# Article\n\nEvidence.", "utf8");

      const files = loadSubagentInputFiles(cwd, ["docs/article.md"]);
      assert.deepEqual(files, [{ path: "docs/article.md", content: "# Article\n\nEvidence." }]);
      assert.equal(
        appendSubagentInputFiles("Analyze the argument.", files),
        "Analyze the argument.\n\n<documents>\n<document path=\"docs/article.md\">\n# Article\n\nEvidence.\n</document>\n</documents>",
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("rejects files outside cwd, including symlink targets", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-cwd-"));
    const outside = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-outside-"));
    try {
      const outsideFile = join(outside, "article.md");
      await writeFile(outsideFile, "Private", "utf8");
      await symlink(outsideFile, join(cwd, "linked.md"));

      assert.throws(() => loadSubagentInputFiles(cwd, [outsideFile]), /outside the session cwd/);
      assert.throws(() => loadSubagentInputFiles(cwd, ["linked.md"]), /outside the session cwd/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("rejects invalid UTF-8 and bounded input sets", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-"));
    try {
      await writeFile(join(cwd, "binary.txt"), Buffer.from([0xc3, 0x28]));
      await writeFile(join(cwd, "large.txt"), "x".repeat(MAX_SUBAGENT_INPUT_BYTES + 1), "utf8");

      assert.throws(() => loadSubagentInputFiles(cwd, ["binary.txt"]), /not valid UTF-8/);
      assert.throws(() => loadSubagentInputFiles(cwd, ["large.txt"]), /total limit/);
      assert.throws( () => loadSubagentInputFiles(cwd, Array(MAX_SUBAGENT_INPUT_FILES + 1).fill("binary.txt")), /at most/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("the input limit follows the child model's context window, capped at the flat limit", async () => {
    assert.equal(subagentInputByteLimit(undefined), MAX_SUBAGENT_INPUT_BYTES);
    assert.equal(subagentInputByteLimit({ contextWindow: 0 }), MAX_SUBAGENT_INPUT_BYTES);
    assert.equal(subagentInputByteLimit({ contextWindow: 200_000 }), 200_000);
    assert.equal(subagentInputByteLimit({ contextWindow: 1_000_000 }), MAX_SUBAGENT_INPUT_BYTES);

    const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-"));
    try {
      await writeFile(join(cwd, "a.txt"), "x".repeat(101), "utf8");
      assert.throws(() => loadSubagentInputFiles(cwd, ["a.txt"], 100), /100-byte total limit/);
      assert.equal(loadSubagentInputFiles(cwd, ["a.txt"], 101).length, 1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("classifies file-reading profiles and resolves path-only references without reading contents", async () => {
    assert.equal(subagentHasFileReadingTools({ tools: ["read"] }), true);
    assert.equal(subagentHasFileReadingTools({ tools: ["bash"] }), true);
    assert.equal(subagentHasFileReadingTools({ tools: ["powershell"] }), true);
    assert.equal(subagentHasFileReadingTools({ tools: ["grep", "find", "ls"] }), false);
    assert.equal(subagentHasFileReadingTools({ tools: [] }), false);
    assert.equal(subagentHasFileReadingTools({}), false);
    assert.match(subagentInputFilesDescription([{ name: "writer" }, { name: "critic" }]), /Only for subagents without file-reading tools \(writer, critic\)/);

    const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-paths-"));
    const outside = await mkdtemp(join(tmpdir(), "pi-web-subagent-input-paths-outside-"));
    try {
      await mkdir(join(cwd, "docs"));
      await writeFile(join(cwd, "docs", "large-binary.bin"), Buffer.concat([Buffer.from([0xc3, 0x28]), Buffer.alloc(MAX_SUBAGENT_INPUT_BYTES + 16)]));
      const outsideFile = join(outside, "secret.txt");
      await writeFile(outsideFile, "Private", "utf8");
      await symlink(outsideFile, join(cwd, "escape.txt"));

      assert.deepEqual(loadSubagentInputPaths(cwd, []), []);
      assert.deepEqual(
        loadSubagentInputPaths(cwd, ["docs/large-binary.bin", "./docs/large-binary.bin"]),
        ["docs/large-binary.bin"],
      );
      assert.equal(
        appendSubagentInputFileReferences("Review this.", ["docs/large-binary.bin"]),
        "Review this.\n\n<input_files>\nRead these files from disk as needed:\n- docs/large-binary.bin\n</input_files>",
      );
      assert.equal(appendSubagentInputFileReferences("Review this.", []), "Review this.");
      assert.throws(() => loadSubagentInputPaths(cwd, ["escape.txt"]), /outside the session cwd/);
      assert.throws(() => loadSubagentInputPaths(cwd, ["missing.txt"]), /does not exist/);
      assert.throws(() => loadSubagentInputPaths(cwd, Array(MAX_SUBAGENT_INPUT_FILES + 1).fill("docs/large-binary.bin")), /at most/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  // subagent-prompt
  const { buildSubagentPromptPlan, subagentPromptLoaderOptions } = await jiti.import("./subagent-prompt.ts");

  test("a tool-free subagent uses only its profile as the exact system prompt", () => {
    const plan = buildSubagentPromptPlan({
      profileSystemPrompt: "Review carefully.", tools: [], task: "Inspect the parser.", inheritedParentContext: "Parent context",
    });

    assert.equal(plan.chatOnly, true);
    assert.equal(plan.exactSystemPrompt, "Review carefully.");
    assert.deepEqual(plan.appendSystemPrompt, ["Review carefully."]);
    assert.equal(plan.delegatedTask, "Inspect the parser.\n\nParent context");
  });

  test("a tool-enabled subagent retains inherited context in its appended system prompt", () => {
    const plan = buildSubagentPromptPlan({
      profileSystemPrompt: "Explore carefully.", tools: ["read"], task: "Inspect the parser.", inheritedParentContext: "Parent context",
    });

    assert.equal(plan.chatOnly, false);
    assert.equal(plan.exactSystemPrompt, undefined);
    assert.deepEqual(plan.appendSystemPrompt, ["Explore carefully.", "Parent context"]);
    assert.equal(plan.delegatedTask, "Inspect the parser.");
  });

  test("prompt loader discovers context only in append mode and suppresses prompt files", () => {
    const loader = (prompt, cwd = "/project") => subagentPromptLoaderOptions(prompt, cwd, "/project", "/agent");
    const append = loader({ appendSystemPrompt: ["Profile"] });
    assert.equal(append.noContextFiles, false);
    assert.deepEqual(append.appendSystemPrompt, ["Profile"]);
    assert.equal(append.systemPrompt, " ");
    assert.equal(append.systemPromptOverride("SYSTEM.md"), undefined);
    const exact = loader({ appendSystemPrompt: ["Profile"], exactSystemPrompt: "" }, "/worktree");
    assert.equal(exact.noContextFiles, true);
    assert.equal(exact.agentsFilesOverride, undefined);
    assert.deepEqual(exact.appendSystemPrompt, []);
    const isolated = loader({ appendSystemPrompt: [] }, "/worktree");
    assert.equal(isolated.noContextFiles, true);
    assert.equal(typeof isolated.agentsFilesOverride, "function");
    assert.deepEqual(isolated.appendSystemPrompt, []);
    const legacy = loader({ appendSystemPrompt: ["Profile"], discoverContextFiles: false });
    assert.equal(legacy.noContextFiles, true);
    assert.equal(legacy.agentsFilesOverride, undefined);
  });

  test("isolated checkout context discovery admits agentDir and worktree files, never ancestors above the worktree", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-prompt-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const agentDir = join(root, "agent");
    const parentTmp = join(root, "shared-tmp");
    const worktreeRoot = join(parentTmp, "wt-123");
    const nestedCwd = join(worktreeRoot, "packages", "web");
    await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(nestedCwd, { recursive: true })]);
    await writeFile(join(agentDir, "AGENTS.md"), "GLOBAL_AGENT_CONTEXT");
    await writeFile(join(parentTmp, "AGENTS.md"), "HOSTILE_TMP_CONTEXT");
    await writeFile(join(worktreeRoot, "AGENTS.md"), "WORKTREE_ROOT_CONTEXT");
    await writeFile(join(nestedCwd, "CLAUDE.md"), "WORKTREE_SUBDIR_CONTEXT");

    const options = subagentPromptLoaderOptions({ appendSystemPrompt: ["Profile"] }, nestedCwd, "/original-project", agentDir, worktreeRoot);
    const { agentsFiles } = options.agentsFilesOverride();
    const contents = agentsFiles.map((file) => file.content);
    assert.ok(contents.includes("GLOBAL_AGENT_CONTEXT"));
    assert.ok(contents.includes("WORKTREE_ROOT_CONTEXT"));
    assert.ok(contents.includes("WORKTREE_SUBDIR_CONTEXT"));
    assert.ok(!contents.includes("HOSTILE_TMP_CONTEXT"), "must not read context files above the worktree root");
  });

  test("replace prompt mode keeps the profile as the exact system prompt and sends inherited context with the task", () => {
    const plan = buildSubagentPromptPlan({
      profileSystemPrompt: "You are a reviewer.", tools: ["read"], promptMode: "replace", task: "Review the parser.",
      inheritedParentContext: "Parent context",
    });

    assert.equal(plan.chatOnly, false);
    assert.equal(plan.exactSystemPrompt, "You are a reviewer.");
    assert.deepEqual(plan.appendSystemPrompt, ["You are a reviewer."]);
    assert.equal(plan.delegatedTask, "Review the parser.\n\nParent context");
    const withoutContext = buildSubagentPromptPlan({
      profileSystemPrompt: "You are a reviewer.", tools: ["read"], promptMode: "replace", task: "Review the parser.",
    });
    assert.equal(withoutContext.delegatedTask, "Review the parser.");
  });

  test("a resource-enabled tool-free subagent keeps the normal system prompt pipeline", () => {
    for (const resources of [{ loadSkills: true, loadExtensions: false }, { loadSkills: false, loadExtensions: true }]) {
      const plan = buildSubagentPromptPlan({
        profileSystemPrompt: "Use loaded resources.", tools: [], ...resources, task: "Inspect the parser.", inheritedParentContext: "Parent context",
      });

      assert.equal(plan.chatOnly, false);
      assert.equal(plan.exactSystemPrompt, undefined);
      assert.deepEqual(plan.appendSystemPrompt, ["Use loaded resources.", "Parent context"]);
      assert.equal(plan.delegatedTask, "Inspect the parser.");
    }
  });

  // subagent-queue
  const { SubagentQueue } = await jiti.import("./subagent-queue.ts");

  test("runs FIFO with a per-parent concurrency limit and drains after completion", async () => {
    const queue = new SubagentQueue();
    const events = [];
    let release;
    const first = queue.enqueue("parent", 1, () => new Promise((resolve) => { release = () => resolve("first"); }), (state) => events.push(["first", state]));
    const second = queue.enqueue("parent", 1, async () => "second", (state) => events.push(["second", state]));
    assert.deepEqual(events, [["first", "queued"], ["first", "running"], ["second", "queued"]]);
    release();
    assert.equal(await first.promise, "first");
    assert.equal(await second.promise, "second");
    assert.deepEqual(events, [ ["first", "queued"], ["first", "running"], ["second", "queued"], ["second", "running"], ]);
  });

  test("cancels queued work without starting it", async () => {
    const queue = new SubagentQueue();
    let release;
    const first = queue.enqueue("parent", 1, () => new Promise((resolve) => { release = resolve; }), () => {});
    let started = false;
    let cancelled = false;
    const second = queue.enqueue("parent", 1, async () => { started = true; return "bad"; }, () => {}, () => { cancelled = true; });
    assert.equal(second.cancel(), true);
    assert.equal(cancelled, true);
    release();
    await first.promise;
    assert.equal(await second.promise, undefined);
    assert.equal(started, false);
  });

  test("a queued callback failure cannot leave orphan work in the queue", async () => {
    const queue = new SubagentQueue();
    let orphanRan = false;
    assert.throws(() => queue.enqueue("parent", 1, async () => { orphanRan = true; }, () => { throw new Error("disk full"); }), /disk full/);
    const next = queue.enqueue("parent", 1, async () => "next", () => {});
    assert.equal(await next.promise, "next");
    assert.equal(orphanRan, false);
  });

  test("a running callback failure rejects its item and lets the queue drain", async () => {
    const queue = new SubagentQueue();
    const broken = queue.enqueue("parent", 1, async () => assert.fail("must not run"), (state) => {
      if (state === "running") throw new Error("disk full");
    });
    await assert.rejects(broken.promise, /disk full/);
    assert.equal(await queue.enqueue("parent", 1, async () => "next", () => {}).promise, "next");
  });

  test("separate parents do not share the concurrency limit", async () => {
    const queue = new SubagentQueue();
    const running = [];
    let releaseA;
    let releaseB;
    queue.enqueue("a", 1, () => new Promise((resolve) => { running.push("a"); releaseA = resolve; }), () => {});
    queue.enqueue("b", 1, () => new Promise((resolve) => { running.push("b"); releaseB = resolve; }), () => {});
    assert.deepEqual(running, ["a", "b"]);
    releaseA("a");
    releaseB("b");
  });

  // subagent-settings
  const {
    isSubagentsEnabledForProject, readSubagentSettings, subagentProjectState, writeBuiltInSubagentsEnabled, writeProjectSubagentsEnabled,
  } = await jiti.import("./subagent-settings.ts");

  test("subagent settings default the built-in extension to enabled", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-settings-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const settingsPath = join(root, "agents", "settings.json");

    assert.deepEqual(readSubagentSettings(settingsPath), { builtInEnabled: true, maxConcurrent: 10 });
    assert.equal(isSubagentsEnabledForProject("/p", settingsPath), true);
  });

  test("subagent settings persist both states and preserve unrelated fields", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-settings-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const settingsPath = join(root, "agents", "settings.json");

    writeBuiltInSubagentsEnabled(true, settingsPath);
    assert.deepEqual(readSubagentSettings(settingsPath), { builtInEnabled: true, maxConcurrent: 10 });
    assert.equal(isSubagentsEnabledForProject("/p", settingsPath), true);
    const first = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(first, { version: 1, builtInEnabled: true });

    await writeFile(settingsPath, JSON.stringify({ ...first, futureSetting: 3 }));
    writeBuiltInSubagentsEnabled(false, settingsPath);
    const second = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(second, { version: 1, builtInEnabled: false, futureSetting: 3 });
  });

  test("a project setting wins over the global default in both directions", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-settings-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const settingsPath = join(root, "settings.json");
    const stored = async () => JSON.parse(await readFile(settingsPath, "utf8"));

    // Global on, one project off.
    writeProjectSubagentsEnabled("/chat", false, settingsPath);
    assert.deepEqual((await stored()).projects, { "/chat": false });
    assert.deepEqual(subagentProjectState("/chat", settingsPath), { root: "/chat", enabled: false, overridden: true });
    assert.equal(isSubagentsEnabledForProject("/code", settingsPath), true);

    // Global off: projects without a setting follow it, and one can still be switched on.
    writeBuiltInSubagentsEnabled(false, settingsPath);
    assert.equal(isSubagentsEnabledForProject("/code", settingsPath), false);
    writeProjectSubagentsEnabled("/lab", true, settingsPath);
    assert.deepEqual(subagentProjectState("/lab", settingsPath), { root: "/lab", enabled: true, overridden: true });
    // "/chat: off" now matches the default, so it no longer counts as a difference.
    assert.equal(subagentProjectState("/chat", settingsPath).overridden, false);

    // Switching a project to the default drops its entry.
    writeProjectSubagentsEnabled("/lab", false, settingsPath);
    writeProjectSubagentsEnabled("/chat", false, settingsPath);
    assert.equal("projects" in await stored(), false);
  });

  test("the older off-only list reads as project overrides and is rewritten on the next write", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-settings-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const settingsPath = join(root, "settings.json");
    await writeFile(settingsPath, JSON.stringify({ version: 1, builtInEnabled: true, disabledProjects: ["/old"] }));

    assert.equal(isSubagentsEnabledForProject("/old", settingsPath), false);
    writeProjectSubagentsEnabled("/new", false, settingsPath);
    const next = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(next.projects, { "/old": false, "/new": false });
    assert.equal("disabledProjects" in next, false);
  });

  test("damaged settings fail closed and are not overwritten", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-subagent-settings-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const settingsPath = join(root, "settings.json");
    await writeFile(settingsPath, "{");

    assert.equal(isSubagentsEnabledForProject("/p", settingsPath), false);
    assert.throws(() => readSubagentSettings(settingsPath));
    assert.throws(() => writeBuiltInSubagentsEnabled(true, settingsPath));
    assert.equal(await readFile(settingsPath, "utf8"), "{");
  });

  // subagent-usage
  const subagentUsageFs = _fs_1;
  const configuredJiti = makeJiti(import.meta.url, { interopDefault: false });
  const sessionReader = await configuredJiti.import("./session-reader.ts");
  const { computeSessionStats } = await configuredJiti.import("./session-stats.ts");
  const { getSubagentUsage } = await configuredJiti.import("./subagent-usage.ts");

  function assistant(output, cost) {
    return JSON.stringify({
      type: "message", message: { role: "assistant", content: [], usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, cost: { total: cost } } },
    });
  }

  test("sums only this parent's subagents and reparses a file only after it changes", async (t) => {
    const dir = makeTempDir(t, "pi-web-subagent-usage-");
    const mine = join(dir, "mine.jsonl");
    const other = join(dir, "other.jsonl");
    writeFileSync(mine, `${assistant(100, 0.5)}\n`);
    writeFileSync(other, `${assistant(999, 9)}\n`);
    const relation = (parentSessionId) => ({ kind: "subagent", parentSessionId, profile: "explore", description: "d", status: "completed" });
    const original = sessionReader.listAllSessions;
    t.after(() => { sessionReader.listAllSessions = original; });
    // jiti exposes the module namespace object shared with subagent-usage.ts.
    sessionReader.listAllSessions = async () => [
      { id: "a", path: mine, relation: relation("parent") },
      { id: "b", path: other, relation: relation("someone-else") },
      { id: "c", path: join(dir, "missing.jsonl"), relation: relation("parent") },
      { id: "parent", path: join(dir, "parent.jsonl") },
    ];

    const read = t.mock.method(subagentUsageFs, "readFile");
    syncBuiltinESMExports();
    t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
    const expected = { count: 2, tokens: 100, cost: 0.5 };
    assert.deepEqual(await getSubagentUsage("parent"), expected);
    assert.deepEqual(await getSubagentUsage("parent"), expected);
    assert.equal(read.mock.callCount(), 1);

    appendFileSync(mine, `${assistant(50, 0.25)}\n`);
    assert.deepEqual(await getSubagentUsage("parent"), { count: 2, tokens: 150, cost: 0.75 });
    assert.equal(read.mock.callCount(), 2);
  });

  test("bounded reads skip non-usage lines and match session stats", async (t) => {
    const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 999, cost: { total: 0.25 } };
    const entries = [
      ...["assistant", "toolResult", "user", "custom"].map(role => ({ type: "message", message: { role, usage } })),
      ...["usage", "compaction", "branch_summary", "custom"].map(type => ({ type, usage })),
      { type: "usage", usage: { output: 3, cost: { output: 0.5 } } },
      { type: "message", message: { role: "user", content: "x".repeat(65536) } },
    ];
    const stats = computeSessionStats(entries);
    const lines = entries.map(e => JSON.stringify(e));
    const raw = [...lines, '{"usage":'].join("\n");
    const children = Array.from({ length: 9 }, (_, i) => ({ path: `mock:${i}`, relation: { kind: "subagent", parentSessionId: "p" } }));
    const original = sessionReader.listAllSessions;
    sessionReader.listAllSessions = async () => children;
    t.after(() => { sessionReader.listAllSessions = original; });
    t.mock.method(subagentUsageFs, "stat", async () => ({ size: raw.length, mtimeMs: 1 }));
    let active = 0, peak = 0;
    t.mock.method(subagentUsageFs, "readFile", async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return raw;
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const parse = t.mock.method(JSON, "parse");
    assert.deepEqual(await getSubagentUsage("p"), { count: 9, tokens: 9 * stats.tokens.total, cost: 9 * stats.cost });
    assert.equal(peak, 4);
    assert.equal(parse.mock.calls.some(c => c.arguments[0] === lines.at(-1)), false);
  });

  // subagent-worktree
  const exec = promisify(execFile);
  const { cleanupIsolatedWorktree, createIsolatedWorktree } = await jiti.import("./subagent-worktree.ts");
  const { isEphemeralAgentWorktreePath } = await jiti.import("./worktree.ts");

  async function git(cwd, ...args) { await exec("git", ["-C", cwd, ...args]); }

  test("isolated worktrees stay out of the user worktree list and keep dirty work as a branch", async () => {
    const repo = await mkdtemp(join(tmpdir(), "pi-web-agent-isolation-"));
    try {
      await git(repo, "init", "-q");
      await git(repo, "config", "user.email", "test@example.com");
      await git(repo, "config", "user.name", "Pi Web Test");
      await writeFile(join(repo, "README.md"), "parent\n");
      await git(repo, "add", "README.md");
      await git(repo, "commit", "-qm", "initial");

      const first = await createIsolatedWorktree(repo, "session-one");
      assert.equal(isEphemeralAgentWorktreePath(first.path), true);
      await writeFile(join(first.workPath, "child.txt"), "child\n");
      await assert.rejects(stat(join(repo, "child.txt")));

      const cleanup = await cleanupIsolatedWorktree(repo, first, "review login");
      assert.equal(cleanup.hasChanges, true);
      assert.ok(cleanup.branch);
      await assert.rejects(stat(first.path));
      const { stdout } = await exec("git", ["-C", repo, "show", `${cleanup.branch}:child.txt`]);
      assert.equal(stdout, "child\n");
      assert.equal(await readFile(join(repo, "README.md"), "utf8"), "parent\n");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("a subfolder run authorizes only its own folder of the isolated worktree", async (t) => {
    const { getAdditionalAllowedRoots, normalizeSlashes } = await jiti.import("./allowed-roots.ts");
    const { isPathWithinRoots } = await jiti.import("./path-security.ts");
    const repo = await mkdtemp(join(tmpdir(), "pi-web-agent-isolation-subdir-"));
    t.after(() => rm(repo, { recursive: true, force: true }));
    await git(repo, "init", "-q");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Pi Web Test");
    await mkdir(join(repo, "packages", "app"), { recursive: true });
    await writeFile(join(repo, "packages", "app", "a.txt"), "a\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "initial");

    const copy = await createIsolatedWorktree(join(repo, "packages", "app"), "session-subdir");
    t.after(() => rm(copy.path, { recursive: true, force: true }));
    assert.equal(copy.workPath, join(copy.path, "packages", "app"));
    const roots = getAdditionalAllowedRoots();
    assert.equal(roots.has(normalizeSlashes(copy.workPath)), true);
    assert.equal(isPathWithinRoots(copy.path, roots), false);
    assert.equal(isPathWithinRoots(join(copy.workPath, "a.txt"), roots), true);
  });

  test("a folder that HEAD links outside the repository is refused, unauthorized and cleaned up", { skip: process.platform === "win32" }, async (t) => {
    const { getAdditionalAllowedRoots } = await jiti.import("./allowed-roots.ts");
    const base = await mkdtemp(join(tmpdir(), "pi-web-agent-isolation-link-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const repo = join(base, "repo");
    const app = join(repo, "packages", "app");
    await mkdir(join(base, "outside"));
    await mkdir(join(repo, "packages"), { recursive: true });
    await git(repo, "init", "-q");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Pi Web Test");
    await symlink(join(base, "outside"), app);
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "initial");
    // The working tree has a real folder there, so the cwd itself looks harmless.
    await rm(app);
    await mkdir(app);

    const roots = [...getAdditionalAllowedRoots()];
    await assert.rejects(createIsolatedWorktree(app, "session-link"), /links outside the repository/);
    assert.deepEqual([...getAdditionalAllowedRoots()], roots);
    const { stdout } = await exec("git", ["-C", repo, "worktree", "list", "--porcelain"]);
    assert.equal(stdout.match(/^worktree /gm).length, 1, "the refused checkout is removed");
  });

  test("clean isolated worktrees are removed without leaving a branch", async () => {
    const repo = await mkdtemp(join(tmpdir(), "pi-web-agent-isolation-clean-"));
    try {
      await git(repo, "init", "-q");
      await git(repo, "config", "user.email", "test@example.com");
      await git(repo, "config", "user.name", "Pi Web Test");
      await writeFile(join(repo, "README.md"), "parent\n");
      await git(repo, "add", "README.md");
      await git(repo, "commit", "-qm", "initial");

      const copy = await createIsolatedWorktree(repo, "session-two");
      const cleanup = await cleanupIsolatedWorktree(repo, copy, "noop");
      assert.equal(cleanup.hasChanges, false);
      assert.equal(cleanup.branch, undefined);
      await assert.rejects(stat(copy.path));
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("failed commits preserve dirty isolated work instead of force deleting it", async () => {
    const repo = await mkdtemp(join(tmpdir(), "pi-web-agent-isolation-failed-commit-"));
    let copy;
    try {
      await git(repo, "init", "-q");
      await git(repo, "config", "user.email", "test@example.com");
      await git(repo, "config", "user.name", "Pi Web Test");
      await writeFile(join(repo, "README.md"), "parent\n");
      await git(repo, "add", "README.md");
      await git(repo, "commit", "-qm", "initial");

      copy = await createIsolatedWorktree(repo, "session-three");
      await writeFile(join(copy.workPath, "child.txt"), "child\n");
      await git(copy.workPath, "config", "user.name", "");
      await git(copy.workPath, "config", "user.email", "");

      const cleanup = await cleanupIsolatedWorktree(repo, copy, "cannot commit");
      assert.equal(cleanup.hasChanges, true);
      assert.equal(cleanup.cleanupError, "Could not commit checkout changes.");
      await stat(copy.path);
    } finally {
      if (copy) await rm(copy.path, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    }
  });

  // subagent-worktree-cleanup
  const worktreeCleanupExec = promisify(execFile);
  const { cleanupIsolatedWorktree: worktreeCleanupCleanupIsolatedWorktree, createIsolatedWorktree: worktreeCleanupCreateIsolatedWorktree } = await jiti.import("./subagent-worktree.ts");
  const worktreeCleanupGit = (cwd, ...args) => worktreeCleanupExec("git", ["-C", cwd, ...args]);

  for (const failure of ["inspection", "branch"]) {
    test(`cleanup preserves the checkout after ${failure} failure without forwarding git errors`, async (t) => {
      const repo = await mkdtemp(join(tmpdir(), "pi-web-cleanup-safety-"));
      let worktree;
      t.after(async () => { if (worktree) await rm(worktree.path, { recursive: true, force: true }); await rm(repo, { recursive: true, force: true }); });
      await worktreeCleanupGit(repo, "init", "-q");
      await worktreeCleanupGit(repo, "config", "user.name", "Test");
      await worktreeCleanupGit(repo, "config", "user.email", "test@example.com");
      await writeFile(join(repo, "initial"), "initial");
      await worktreeCleanupGit(repo, "add", ".");
      await worktreeCleanupGit(repo, "commit", "-qm", "initial");
      worktree = await worktreeCleanupCreateIsolatedWorktree(repo, "cleanup-safety");
      await writeFile(join(worktree.path, "child.txt"), "preserve me");
      if (failure === "inspection") {
        await writeFile(join(worktree.path, ".git"), "gitdir: /nonexistent-pi-web-test-git-dir\n");
      } else {
        // Even an already-committed clean checkout must survive failure to create its rescue branch.
        await worktreeCleanupGit(worktree.path, "add", ".");
        await worktreeCleanupGit(worktree.path, "commit", "-qm", "child commit");
        worktree.branch = "invalid branch";
      }
      const cleanup = await worktreeCleanupCleanupIsolatedWorktree(repo, worktree, "test");
      assert.equal(cleanup.cleanupError, failure === "inspection" ? "Could not inspect checkout changes." : "Could not preserve commits on a branch.");
      await stat(join(worktree.path, "child.txt"));
      assert.doesNotMatch(cleanup.cleanupError, /fatal:|--force/);
    });
  }
}
