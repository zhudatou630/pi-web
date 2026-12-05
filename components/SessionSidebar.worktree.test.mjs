import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");

test("session clicks only move explorer for a different live worktree", () => {
  assert.match(source, /shouldAdoptSessionCwd/);
  assert.match(source, /sessionProjectKey: workspaceKeyOf\(s\)/);
  assert.match(source, /selectedProjectKey/);
  assert.match(source, /worktrees: worktreeState\?\.worktrees/);
  assert.doesNotMatch(source, /if \(s\.cwd\) setSelectedCwd\(s\.cwd\)/);
});

test("the sidebar has no worktree switcher: switching, creating and removing live in the new-session page", async () => {
  assert.doesNotMatch(source, /sidebar-switcher|Workspace context bar|workspace-worktree-switcher|worktreeSwitcher|handleCreateWorktree|handleRemoveWorktree/);
  const chat = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
  const control = chat.slice(chat.indexOf("function NewSessionCwdControl"), chat.indexOf("function hasSameTranscriptIdentity"));
  // The trash button only asks; the row's confirm removes, and a dirty checkout asks again to force.
  assert.match(control, /onClick=\{\(\) => setConfirmRemove\(\{ path: wt\.path, dirty: false \}\)\}/);
  assert.match(control, /removeWorktree\(wt\.path, dirty\)/);
  assert.match(control, /confirmRemove\?\.path === wt\.path/);
  assert.match(control, /if \(data\.dirty && !force\) \{\s*setConfirmRemove\(\{ path, dirty: true \}\);/);
  // Removing the checkout in use moves the draft to the project's main checkout.
  assert.match(control, /const nextCwd = path === currentWorktree\?\.path \? info\.projectRoot : cwd;/);
});

test("projects section owns workspace sessions and new-session actions", () => {
  assert.match(source, /: t\("sidebar\.projects"\)/);
  assert.ok(source.includes("{/* Projects and their sessions */}"));
  assert.match(source, /createSessionForCwd\(workspaceCwd\)/);
  assert.match(source, /const workspaceCwd = active && selectedCwd \? selectedCwd : row\.cwd/);
  // Show in Files is the project menu's; the row's only hover action is New session.
  assert.doesNotMatch(source, /sidebar\.openProjectExplorer|workspace-explorer/);
  assert.match(source, /onShowFiles\?\.\(projectMenu\.cwd\)/);
  assert.doesNotMatch(source, /dropdownProjectRows/);
  assert.match(source, /const \[projectsOpen, setProjectsOpen\]/);
  assert.doesNotMatch(source, /chatsOpen|setChatsOpen/);
  assert.match(source, /indent=\{14\b/);
  assert.doesNotMatch(source, /depth=\{1\}/);
  assert.doesNotMatch(source, /SidebarChevron/);
  assert.match(source, /<ProjectFolderIcon open=\{singleProject \? dropdownOpen : expanded\} pinnedLabel=/);
  assert.doesNotMatch(source, /inactiveWorktreeSelector/);
});

test("single-project mode lists only the current project and switches from its row", () => {
  assert.match(source, /isSidebarSingleProject\(\)/);
  assert.match(source, /workspaceProjects\.filter\(\(project\) => project\.key === \(selectedProject \?\? workspaceProjects\[0\]\)\?\.key\)/);
  assert.match(source, /families, selecting \|\| singleProject \? Infinity : WORKSPACE_SESSION_PREVIEW_LIMIT/);
  assert.match(source, /if \(singleProject\) \{\s*setDropdownOpen\(\(open\) => !open\);\s*return;/);
  assert.match(source, /onClick=\{\(\) => \{ setSelectedCwd\(project\.root\); setDropdownOpen\(false\); \}\}/);
  assert.match(source, /otherProjectActivity\.running > 0/);
});

test("project-wide deletes are replaced by selection, confirmed in the sidebar's own delete popover", () => {
  assert.doesNotMatch(source, /fetch\("\/api\/projects"|kind: "project"|useConfirm/);
  assert.match(source, /beginSelection\(projectMenu\.key\)/);
  assert.match(source, /setDeleteConfirm\(\{ kind: "selection"/);
  assert.match(source, /selecting \? t\("sidebar\.deleteProjectSessionsConfirm", \{ count: selectionSummary\.ids\.length \}\)/);
  assert.match(source, /else if \(selecting\) void deleteSelection\(selectionSummary\.ids, \{ x: deleteConfirm\.x, y: deleteConfirm\.y \}\)/);
});

test("single-project switcher navigates without destructive shortcuts", () => {
  const dropdown = source.slice(source.indexOf("{workspaceProjects.map((project, index) =>"), source.indexOf("handleCustomPathClick(); }}"));
  assert.match(dropdown, /setSelectedCwd\(project\.root\)/);
  assert.doesNotMatch(dropdown, /setDeleteConfirm|sidebar\.delete/);
});

test("header and project new-session actions recover through the shared cwd selection", () => {
  assert.ok(source.includes("missingCwdFromBody(d)?.cwd === selectedCwd"));
  assert.ok(source.includes("setRemovedCwd(missing || d.removedWorktree === true ? selectedCwd : null)"));
  assert.ok(source.includes("startNewSession = () => createSessionForCwd(selectedCwd"));
  assert.ok(source.includes("newSessionCwdOf(cwd, removedCwd, currentProjectRoot)"));
  assert.match(source, /newSessionCwdIsGone\(cwd, removedCwd, currentProjectRoot\)\) \{\s*handleCustomPathClick\("new-session"\);\s*return;/);
  assert.match(source, /setSelectedCwd\(target\);\s*openSessionForCwd\(target\);/);
  assert.match(source, /customPathMode === "new-session"\) \{[^}]*openSessionForCwd\(data\.cwd\)/);
});

test("a refused linked checkout falls back to its project", () => {
  assert.match(source, /previous\?\.worktrees\.some\(\(w\) => !w\.isMain && w\.path === known\)\) setSelectedCwd\(previous\.projectRoot\)/);
  assert.match(source, /if \(status === 403\) refused\(\);\s*else setWorktreeState\(null\);/);
});

test("clicking + on an unselected project only treats 403 as removed when a different repo root exists", async () => {
  const { stripTypeScriptTypes } = await import("node:module");
  const vm = await import("node:vm");
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { missingCwdFromBody } = await jiti.import("../lib/missing-cwd.ts");
  const { newSessionCwdIsGone, newSessionCwdOf } = await jiti.import("../lib/worktree-recovery.ts");

  const start = source.indexOf("const createSessionForCwd = (cwd: string | null) => {");
  const end = source.indexOf("\n  // Opt-in pre-1.1.3 layout:", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const code = stripTypeScriptTypes(source.slice(start, end));

  async function runCase({ cwd, projectRoot, status, body }) {
    const events = [];
    const context = vm.createContext({
      newSessionProbeRef: { current: 0 },
      selectedCwd: "/other-selected",
      removedCwd: null,
      worktreeState: null,
      projectFor: () => ({ root: projectRoot }),
      missingCwdFromBody,
      newSessionCwdOf,
      newSessionCwdIsGone,
      handleCustomPathClick: (mode) => events.push(["picker", mode]),
      setSelectedCwd: (next) => events.push(["select", next]),
      openSessionForCwd: (next) => events.push(["open", next]),
      fetch: async () => ({ status, json: async () => body }),
    });
    vm.runInContext(`${code}\nglobalThis.run = createSessionForCwd;`, context);
    context.run(cwd);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    return events;
  }

  // Added folder with no sessions yet after server restart: 403 on its own root must still open a new chat.
  assert.deepEqual(
    await runCase({ cwd: "/added-empty", projectRoot: "/added-empty", status: 403, body: { error: "Access denied" } }),
    [["select", "/added-empty"], ["open", "/added-empty"]],
  );
  // Linked worktree returning 403 with a different repo root falls back to the repo root.
  assert.deepEqual(
    await runCase({ cwd: "/repo-worktrees/feat", projectRoot: "/repo", status: 403, body: { error: "Access denied" } }),
    [["select", "/repo"], ["open", "/repo"]],
  );
  // Definitely gone project root (typed cwd-missing) opens the directory picker.
  assert.deepEqual(
    await runCase({ cwd: "/gone-project", projectRoot: "/gone-project", status: 400, body: { reason: "cwd-missing", cwd: "/gone-project" } }),
    [["picker", "new-session"]],
  );
});
