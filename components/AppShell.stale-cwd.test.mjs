import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createJiti } from "jiti";
import ts from "typescript";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url);
const { withoutCwdParameter } = await jiti.import("../lib/initial-navigation.ts");
const { missingCwdFromBody } = await jiti.import("../lib/missing-cwd.ts");
const helper = source.slice(source.indexOf("function forgetRequestedCwd("), source.indexOf("\nexport function AppShell()"));
const compile = (code) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;

function setup(search, bindings = {}) {
  const replaced = [];
  const context = vm.createContext({
    window: { location: { pathname: "/pi/", search } },
    router: { replace: (url, options) => replaced.push({ url, scroll: options.scroll }) },
    withoutCwdParameter,
    ...bindings,
  });
  vm.runInContext(compile(helper), context);
  return { context, replaced };
}

test("forgetRequestedCwd drops only cwd and avoids replacing an unchanged URL", () => {
  for (const [search, expected] of [
    ["?cwd=%2Ftmp%2Fgone&sidebar=collapsed&cwd=other&theme=dark", "/pi/?sidebar=collapsed&theme=dark"],
    ["?cwd=%2Ftmp%2Fgone", "/pi/"],
    ["?sidebar=collapsed&theme=light%20blue", null],
    ["", null],
  ]) {
    const { context, replaced } = setup(search);
    vm.runInContext("forgetRequestedCwd(router)", context);
    assert.deepEqual(replaced, expected ? [{ url: expected, scroll: false }] : []);
  }
});

test("validation forgets only a typed missing folder, and ignores aborted requests", async () => {
  const fetchStart = source.indexOf('fetch("/api/cwd/validate"');
  const effect = source.slice(source.lastIndexOf("useEffect(", fetchStart), source.indexOf("\n  }, [", fetchStart) + 4);
  assert.match(effect, /missing = missingCwdFromBody\(data\) !== null;/);
  assert.match(effect, /if \(missing\) forgetRequestedCwd\(router\);/);
  const run = compile(`${effect});`);
  const missing = { status: 400, body: { reason: "cwd-missing", cwd: "/gone", error: "Directory does not exist" } };
  for (const [response, abort, forgets] of [
    [missing, false, true],
    [missing, true, false],
    [{ status: 400, body: { error: "EACCES", cwd: "/gone" } }, false, false],
    [{ status: 500, body: { error: "Internal error" } }, false, false],
    [null, false, false],
  ]) {
    const statuses = [];
    const { context, replaced } = setup("?cwd=/gone&theme=dark", {
      initialNavigation: { requestedCwd: "/gone" },
      requestedCwdDismissed: false,
      missingCwdFromBody,
      AbortController,
      setInitialCwdError: () => {},
      setInitialCwdStatus: (status) => statuses.push(status),
      useEffect: (callback) => { const cleanup = callback(); if (abort) cleanup(); },
      fetch: async () => {
        if (!response) throw new Error("network error");
        return { ok: false, status: response.status, json: async () => response.body };
      },
    });
    vm.runInContext(run, context);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(statuses, abort ? ["validating"] : ["validating", "error"]);
    assert.deepEqual(replaced, forgets ? [{ url: "/pi/?theme=dark", scroll: false }] : []);
  }
});

test("the recovery button dismisses the request and opens a fresh draft when the sidebar adopts a project", async () => {
  const { openDraftInTabs } = await jiti.import("../lib/chat-tab-state.ts");
  const openRecoveryComposerRef = { current: false };
  const updates = [];
  const { context, replaced } = setup("?cwd=/gone&theme=dark", {
    activeCwd: null,
    sessionCatalog: [{ id: "s1", cwd: "/project" }],
    projectPaths: ["/project"],
    setRecoveryPickerOpen: () => { throw new Error("unexpected picker"); },
    setRecoveryPickerError: () => {},
    handleNewSession: () => { throw new Error("unexpected direct new session"); },
    openRecoveryComposerRef,
    setRequestedCwdDismissed: (dismissed) => updates.push(dismissed),
    setInitialCwdError: (error) => updates.push(error),
    setInitialCwdStatus: (status) => updates.push(status),
    crypto: { randomUUID: () => "fresh" },
    cwd: "/project",
    setNewSessionDraftId: (id) => updates.push(id),
    setNewSessionCwd: (cwd) => updates.push(cwd),
    openDraftInTabs,
    setChatTabs: (update) => updates.push(update([])[0].newSessionDraftKey),
    setActiveChatTabId: (id) => updates.push(id),
    translate: (key) => key,
  });
  const button = source.slice(source.indexOf('initialCwdStatus === "error" ? ('), source.indexOf('translate("workspace.startNewSession")'));
  const click = button.match(/onClick=\{(\(\) => \{[\s\S]*?\n\s*\})\}/);
  assert.ok(click, "recovery button has a click handler");
  vm.runInContext(`(${click[1]})()`, context);
  assert.deepEqual(updates, [true, null, "idle"]);
  assert.deepEqual(replaced, [{ url: "/pi/?theme=dark", scroll: false }]);
  assert.match(source, /skipInitialProjectSelection=\{!requestedCwdDismissed && initialNavigation\.requestedCwd !== null\}/);

  const recovery = source.match(/if \(openRecoveryComposerRef\.current\) \{[\s\S]*?\n    \}/);
  assert.ok(recovery, "cwd adoption has a recovery branch");
  vm.runInContext(`(() => { ${recovery[0]} })()`, context);
  assert.deepEqual(updates.slice(3), ["fresh", "/project", "new:fresh:/project", "draft:new:fresh:/project"]);
  assert.equal(openRecoveryComposerRef.current, false);

  // Fresh install with no sessions or projects: opens the directory picker instead of a blank screen.
  let pickerOpened = false;
  const fresh = setup("?cwd=/gone", {
    activeCwd: null,
    sessionCatalog: [],
    projectPaths: [],
    setRecoveryPickerOpen: (open) => { pickerOpened = open; },
    setRecoveryPickerError: () => {},
    setActiveCwd: () => {},
    handleNewSession: () => {},
    openRecoveryComposerRef: { current: false },
    setRequestedCwdDismissed: () => { throw new Error("must not blank screen before picking"); },
    setInitialCwdError: () => {},
    setInitialCwdStatus: () => {},
  });
  vm.runInContext(`(${click[1]})()`, fresh.context);
  assert.equal(pickerOpened, true);
  assert.deepEqual(fresh.replaced, [{ url: "/pi/", scroll: false }]);

  // Added folders with zero sessions: opens directly in the first folder without arming openRecoveryComposerRef.
  const direct = [];
  const addedRef = { current: false };
  const addedOnly = setup("?cwd=/gone", {
    activeCwd: null,
    sessionCatalog: [],
    projectPaths: ["/added-folder"],
    setRecoveryPickerOpen: () => { throw new Error("unexpected picker"); },
    setRecoveryPickerError: () => {},
    setActiveCwd: (cwd) => direct.push(["active", cwd]),
    handleNewSession: (_id, cwd) => direct.push(["new", cwd]),
    openRecoveryComposerRef: addedRef,
    setRequestedCwdDismissed: (v) => direct.push(["dismissed", v]),
    setInitialCwdError: () => {},
    setInitialCwdStatus: (s) => direct.push(["status", s]),
  });
  vm.runInContext(`(${click[1]})()`, addedOnly.context);
  assert.equal(addedRef.current, false);
  assert.deepEqual(direct, [["dismissed", true], ["status", "idle"], ["active", "/added-folder"], ["new", "/added-folder"]]);
});
