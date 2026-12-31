import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

const { subagentProfileRows } = await jitiJsx.import("@/lib/subagent-profile-precedence.ts");
const { agentToolOptions, EMPTY_PROFILE, profileTag, useAgentEditor } = await jitiJsx.import("@/components/AgentEditor.tsx");

test("untrusted local agents stay visible but never win availability or override tags", () => {
  const profiles = ["builtin", "global", "workspace", "project"].map((scope) => ({
    scope, name: "explore", displayName: scope, enabled: scope !== "global",
  }));
  const [trusted] = subagentProfileRows(profiles, true);
  assert.equal(trusted.active.scope, "project");
  assert.equal(profileTag(trusted.active, trusted.sources), "project");
  const [row] = subagentProfileRows(profiles, false);
  assert.deepEqual(row.sources.map((p) => p.scope), ["project", "workspace", "global", "builtin"]);
  assert.equal(row.label, "global");
  assert.equal(row.active.enabled, false);
  assert.equal(profileTag(row.active, row.sources), "modified");
  const [builtin] = subagentProfileRows(profiles.filter((p) => p.scope !== "global"), false);
  assert.equal(builtin.label, "builtin");
  assert.equal(profileTag(builtin.active, builtin.sources), null);
  const [local] = subagentProfileRows(profiles.slice(2), false);
  assert.equal(local.label, "project");
  assert.equal(local.active, undefined);
});

test("agent import only allows global scope when project resources are not loaded", async (t) => {
  const { AgentsConfig } = await jitiJsx.import("@/components/AgentsConfig.tsx");
  const { AgentsImportDialog } = await jitiJsx.import("@/components/AgentsImportDialog.tsx");
  for (const name of ["useState", "useMemo", "useCallback", "useRef", "useEffect"]) t.mock.method(React, name, hooks[name]);
  t.mock.method(React, "useContext", () => ({ t: (key) => key }));
  t.mock.method(globalThis, "fetch", async (url) => Response.json({ enabled: true, projectResourcesLoaded: url.endsWith("trusted") }));
  function* elements(node) {
    if (Array.isArray(node)) for (const child of node) yield* elements(child);
    else if (React.isValidElement(node)) { yield node; yield* elements(node.props.action); yield* elements(node.props.children); }
  }
  for (const cwd of ["/restricted", "/trusted"]) {
    const view = hooks.renderHook(AgentsConfig, { cwd });
    await new Promise(setImmediate);
    view.flush();
    [...elements(view.result)].find((node) => node.props.children === "agents.import").props.onClick();
    view.flush();
    const dialog = [...elements(view.result)].find((node) => node.type === AgentsImportDialog);
    assert.equal(dialog.props.fixedScope, cwd === "/restricted" ? "global" : undefined);
    view.unmount();
  }
});

test("restricted agents are read-only but can be copied globally", (t) => {
  for (const name of ["useState", "useMemo", "useCallback"]) t.mock.method(React, name, hooks[name]);
  t.mock.method(React, "useContext", () => ({ t: (key) => key }));
  const profiles = ["project", "workspace", "global"].map((scope) => ({ ...EMPTY_PROFILE, name: scope, scope }));
  const props = { cwd: "/repo", profiles, projectResourcesLoaded: false };
  const view = hooks.renderHook(useAgentEditor, props);
  for (const scope of ["project", "workspace"]) {
    view.result.open(scope);
    view.flush();
    assert.equal(view.result.mode, "view");
    assert.equal(view.result.disabled, true);
    view.result.beginDuplicate();
    view.flush();
    assert.equal(view.result.editing, true);
    assert.equal(view.result.targetScope, "global");
    assert.equal(view.result.canPickScope, false);
  }
  view.result.open("global");
  view.flush();
  assert.equal(view.result.editing, true);
  assert.equal(view.result.canPickScope, false);
  view.rerender({ ...props, fixedScope: "project" });
  view.result.open("global");
  view.flush();
  assert.equal(view.result.canCustomize, false);
  view.rerender({ ...props, fixedScope: "project", projectResourcesLoaded: true });
  assert.equal(view.result.canCustomize, true);
});

test("PowerShell remains available for an existing profile without entering new-profile defaults", () => {
  const defaults = agentToolOptions([]);
  assert.ok(!defaults.includes("powershell") && !EMPTY_PROFILE.tools.includes("powershell"));
  assert.deepEqual(agentToolOptions(["powershell"]), [...defaults, "powershell"]);
  assert.deepEqual(agentToolOptions([], ["powershell"]), [...defaults, "powershell"]);
});
