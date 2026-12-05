import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";
import * as jsxRuntime from "react/jsx-runtime";

// === SettingsCopy.test.mjs ===
{
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { AgentDetail } = await jiti.import("./AgentEditor.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");
const ui = await jiti.import("./SettingsUi.tsx");
const scopeUi = await jiti.import("./SettingsScope.tsx");
const { enLocale } = await jiti.import("../lib/i18n/messages/en.ts");

const skills = ts.createSourceFile("SkillsConfig.tsx", readFileSync(new URL("./SkillsConfig.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const skillFunctions = new Set(["SkillDetail", "sourceGroup", "isPackageSkill", "isProjectFile", "shortenPath", "shortVersion", "packageDisplayName"]);
const bindings = { ...ui, ...scopeUi, useState: React.useState, useEffect: React.useEffect, useI18n: () => ({ t: (key) => enLocale.messages[key] }) };
const SkillDetail = new Function(...Object.keys(bindings), "React", ts.transpileModule(
  skills.statements.filter((node) => ts.isFunctionDeclaration(node) && skillFunctions.has(node.name?.text)).map((node) => node.getText(skills).replace(/^export /, "")).join("\n") + "\nreturn SkillDetail;",
  { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } },
).outputText)(...Object.values(bindings), React);

test("skill restrictions disable controls and badge only sources they actually belong to", () => {
  const html = (sourceInfo) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(SkillDetail, {
    cwd: "/repo", skill: { name: "Test", filePath: "/skills/test/SKILL.md", sourceInfo, removable: false, globalEnabled: true, enabled: true },
  })));
  const settingsSkill = html({ origin: "top-level", scope: "global" });
  assert.match(settingsSkill, /disabled=""[^>]*>Delete/);
  assert.doesNotMatch(settingsSkill, /From plugin|This project only/);
  const packageSkill = html({ origin: "package", scope: "global", source: "npm:test" });
  assert.match(packageSkill, /From plugin/);
  assert.match(packageSkill, /aria-label="Model can invoke automatically"[^>]*disabled=""/);
  assert.match(html({ origin: "top-level", scope: "project" }), /This project only/);
});

function detail(extra = {}) {
  const profile = { name: "reader", displayName: "Reader", enabled: true, tools: [] };
  const editor = {
    cwd: "/projects/repo", mode: "edit", targetScope: "global", draft: profile, effective: { ...profile, scope: "global" },
    shadowed: [], shown: profile, update() {}, ...extra,
  };
  return renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(AgentDetail, { editor })));
}

test("agent definition state stays separate from project availability, including disable stubs and unsaved copies", () => {
  assert.match(detail(), /Global definition/);
  assert.match(detail(), /On by default/);
  const own = detail({ effective: { scope: "project", enabled: true }, effectiveTag: "project", followsOwnCopy: true });
  assert.match(own, /Project definition/);
  assert.match(own, /↺ Use global version/);
  assert.doesNotMatch(own, /Global definition/);
  const stub = detail({ effective: { scope: "project", disableStub: true, enabled: false }, effectiveTag: "project" });
  assert.match(stub, /Global definition/);
  assert.match(stub, /Off in this project/);
  assert.match(stub, /aria-checked="false"/);
  assert.doesNotMatch(stub, /On by default/);
  assert.doesNotMatch(detail({ fixedScope: "project", canCustomize: true }), /settings-row-status/);
  assert.match(detail({ overriding: true, pendingFile: true, targetScope: "project" }), /Project definition/);
});

const project = ts.createSourceFile("ProjectConfig.tsx", readFileSync(new URL("./ProjectConfig.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function resetResources(post) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(project) === "resetResources") found = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(project);
  assert.ok(found, "test the actual page's reset callback");
  return new Function("post", ts.transpileModule(`return (${found.getText(project)});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(post);
}

test("project resets restore each item's own inherited value without touching project-only or unchanged content", async () => {
  const calls = [];
  const reset = resetResources(async (items, enabled) => calls.push([items.map((item) => item.path), enabled]));
  await reset([
    { path: "on", overridden: true, globalEnabled: true },
    { path: "off", overridden: true, globalEnabled: false },
    { path: "unchanged", overridden: false, globalEnabled: true },
    { path: "project-only", overridden: false, globalEnabled: null },
  ]);
  assert.deepEqual(calls, [[["on"], true], [["off"], false]]);
  calls.length = 0;
  await reset([]);
  assert.deepEqual(calls, []);
});

test("project reset failures propagate to the existing page error handler", async () => {
  const reset = resetResources(async () => { throw new Error("save refused"); });
  await assert.rejects(reset([{ path: "on", overridden: true, globalEnabled: true }]), /save refused/);
});
}

// === SettingsScope.test.mjs ===
{
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const ui = await jiti.import("./SettingsUi.tsx");
const { enLocale: en } = await jiti.import("../lib/i18n/messages/en.ts");
const { zhCNLocale: zh } = await jiti.import("../lib/i18n/messages/zh-CN.ts");
const compiled = ts.transpileModule(readFileSync(new URL("./SettingsScope.tsx", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function scope(locale = en) {
  const loaded = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => {
    if (name === "@/hooks/useI18n") return { useI18n: () => ({ t: (key) => locale.messages[key] }) };
    if (name === "./SettingsUi") return ui;
    if (name === "react/jsx-runtime") return jsxRuntime;
    throw new Error(`Unexpected import: ${name}`);
  }, loaded, loaded.exports);
  return loaded.exports;
}

function buttons(node, result = []) {
  if (Array.isArray(node)) { node.forEach((child) => buttons(child, result)); return result; }
  if (!React.isValidElement(node)) return result;
  if (typeof node.type === "function") return buttons(node.type(node.props), result);
  if (node.type === "button") result.push(node.props);
  buttons(node.props.children, result);
  return result;
}

for (const locale of [en, zh]) {
  test(`${locale.id}: global and project rows share labels, status, path and reset affordance`, () => {
    const { SettingsScopeRow } = scope(locale);
    const props = { checked: false, onChange() {} };
    const html = (extra) => renderToStaticMarkup(React.createElement(SettingsScopeRow, { ...props, ...extra }));
    const global = html({});
    assert.ok(global.includes(locale.messages["settings.scope.default"]));
    assert.doesNotMatch(global, /settings-row-description|settings-chat-reset/);
    for (const path of ["/home/person/pi-web", "C:\\projects\\pi-web\\"]) {
      const inherited = html({ projectPath: path, overridden: false });
      assert.match(inherited, />pi-web<|>pi-web<\/span>/);
      assert.ok(inherited.includes(`title="${path}"`));
      assert.doesNotMatch(inherited, /settings-row-status|settings-chat-reset/, "inherited rows carry no mark");
    }
    const own = html({ projectPath: "/repo", overridden: true, onReset() {} });
    assert.match(own, /settings-row-status/);
    assert.ok(own.includes(`aria-label="${locale.messages["settings.scope.reset"]}"`));
    assert.ok(own.indexOf("settings-row-status") < own.indexOf('role="switch"'), "status precedes the switch");
  });
}

test("project toggles and reset call separate existing save paths; false is still an override", () => {
  const { SettingsScopeControl } = scope();
  const changes = [];
  let resets = 0;
  const control = SettingsScopeControl({ checked: false, label: "repo", overridden: true, onChange: (next) => changes.push(next), onReset: () => resets++ });
  const [reset, toggle] = buttons(control);
  assert.equal(toggle["aria-checked"], false);
  toggle.onClick();
  assert.deepEqual(changes, [true]);
  reset.onClick();
  assert.equal(resets, 1);
  for (const state of [{ disabled: true }, { loading: true }]) {
    const locked = buttons(SettingsScopeControl({ checked: true, label: "repo", overridden: true, onChange() {}, onReset() {}, ...state }));
    assert.ok(locked.every((button) => button.disabled));
  }
});
}
