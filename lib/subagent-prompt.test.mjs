import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { buildSubagentPromptPlan, subagentPromptLoaderOptions } = await createJiti(import.meta.url).import("./subagent-prompt.ts");

test("a tool-free subagent uses only its profile as the exact system prompt", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "Review carefully.",
    tools: [],
    task: "Inspect the parser.",
    inheritedParentContext: "Parent context",
  });

  assert.equal(plan.chatOnly, true);
  assert.equal(plan.exactSystemPrompt, "Review carefully.");
  assert.deepEqual(plan.appendSystemPrompt, ["Review carefully."]);
  assert.equal(plan.delegatedTask, "Inspect the parser.\n\nParent context");
});

test("a tool-enabled subagent retains inherited context in its appended system prompt", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "Explore carefully.",
    tools: ["read"],
    task: "Inspect the parser.",
    inheritedParentContext: "Parent context",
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

  const options = subagentPromptLoaderOptions(
    { appendSystemPrompt: ["Profile"] },
    nestedCwd,
    "/original-project",
    agentDir,
    worktreeRoot,
  );
  const { agentsFiles } = options.agentsFilesOverride();
  const contents = agentsFiles.map((file) => file.content);
  assert.ok(contents.includes("GLOBAL_AGENT_CONTEXT"));
  assert.ok(contents.includes("WORKTREE_ROOT_CONTEXT"));
  assert.ok(contents.includes("WORKTREE_SUBDIR_CONTEXT"));
  assert.ok(!contents.includes("HOSTILE_TMP_CONTEXT"), "must not read context files above the worktree root");
});

test("replace prompt mode uses the profile as the exact system prompt", () => {
  const plan = buildSubagentPromptPlan({
    profileSystemPrompt: "You are a reviewer.",
    tools: ["read"],
    promptMode: "replace",
    task: "Review the parser.",
    inheritedParentContext: "Parent context",
  });

  assert.equal(plan.chatOnly, false);
  assert.equal(plan.exactSystemPrompt, "You are a reviewer.\n\nParent context");
  assert.deepEqual(plan.appendSystemPrompt, ["You are a reviewer.", "Parent context"]);
  assert.equal(plan.delegatedTask, "Review the parser.");
});

test("a resource-enabled tool-free subagent keeps the normal system prompt pipeline", () => {
  for (const resources of [
    { loadSkills: true, loadExtensions: false },
    { loadSkills: false, loadExtensions: true },
  ]) {
    const plan = buildSubagentPromptPlan({
      profileSystemPrompt: "Use loaded resources.",
      tools: [],
      ...resources,
      task: "Inspect the parser.",
      inheritedParentContext: "Parent context",
    });

    assert.equal(plan.chatOnly, false);
    assert.equal(plan.exactSystemPrompt, undefined);
    assert.deepEqual(plan.appendSystemPrompt, ["Use loaded resources.", "Parent context"]);
    assert.equal(plan.delegatedTask, "Inspect the parser.");
  }
});
