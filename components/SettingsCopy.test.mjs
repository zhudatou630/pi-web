import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

const { AgentDetail } = await jitiJsx.import("@/components/AgentEditor.tsx");
const { SkillDetail } = await jitiJsx.import("@/components/SkillsConfig.tsx");
const { resetProjectResources } = await jitiJsx.import("@/components/ProjectConfig.tsx");
const { I18nProvider } = await jitiJsx.import("@/hooks/useI18n.tsx");
const { SettingsScopeControl, SettingsScopeRow } = await jitiJsx.import("@/components/SettingsScope.tsx");
const { enLocale: en } = await jitiJsx.import("@/lib/i18n/messages/en.ts");
const { zhCNLocale: zh } = await jitiJsx.import("@/lib/i18n/messages/zh-CN.ts");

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
  const configured = extra.configured ?? { ...profile, scope: "global" };
  const editor = {
    cwd: "/projects/repo", mode: "edit", targetScope: "global", draft: profile, configured, active: configured,
    shadowed: [], shown: profile, update() {}, ...extra,
  };
  return renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(AgentDetail, { editor })));
}

test("agent definition state stays separate from project availability, including disable stubs and unsaved copies", () => {
  assert.match(detail(), /Global definition/);
  assert.match(detail(), /On by default/);
  const own = detail({ configured: { scope: "project", enabled: true }, effectiveTag: "project", followsOwnCopy: true });
  assert.match(own, /Project definition/);
  assert.match(own, /↺ Use global version/);
  assert.doesNotMatch(own, /Global definition/);
  const stub = detail({ configured: { scope: "project", disableStub: true, enabled: false }, effectiveTag: "project" });
  assert.match(stub, /Global definition/);
  assert.match(stub, /Off in this project/);
  assert.match(stub, /aria-checked="false"/);
  assert.doesNotMatch(stub, /On by default/);
  assert.doesNotMatch(detail({ fixedScope: "project", canCustomize: true }), /settings-row-status/);
  assert.match(detail({ overriding: true, pendingFile: true, targetScope: "project" }), /Project definition/);
});

test("an unloaded project definition keeps its edit scope but shows the active global switch", () => {
  const html = detail({
    configured: { scope: "project", enabled: false }, targetScope: "project", inactive: true,
    active: { scope: "global", enabled: true }, enableBlocked: true,
  });
  assert.match(html, /Project definition/);
  assert.match(html, /Restricted mode/);
  assert.match(html, /aria-checked="true"/);
  assert.doesNotMatch(html, /Use global version|Off in this project/);
});

test("project resets restore each item's own inherited value without touching project-only or unchanged content", async () => {
  const calls = [];
  const reset = (input) => resetProjectResources(input, async (items, enabled) => calls.push([items.map((item) => item.path), enabled]));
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
  const reset = (items) => resetProjectResources(items, async () => { throw new Error("save refused"); });
  await assert.rejects(reset([{ path: "on", overridden: true, globalEnabled: true }]), /save refused/);
});

function withHooks(hooks, run) {
  const react = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const previous = react.H;
  react.H = hooks;
  try { return run(); } finally { react.H = previous; }
}

function buttons(tree) {
  return React.Children.toArray(tree.props.children).flatMap(node => {
    if (!React.isValidElement(node)) return [];
    if (node.type === "button") return [node.props];
    if (node.type === React.Fragment) return buttons(node);
    return typeof node.type === "function" ? buttons(React.createElement(React.Fragment, null, node.type(node.props))) : [];
  });
}

for (const locale of [en, zh]) {
  test(`${locale.id}: global and project rows share labels, status, path and reset affordance`, () => {
    const html = (extra) => {
      const children = React.createElement(SettingsScopeRow, { checked: false, onChange() {}, ...extra });
      const provider = withHooks({
        useState: initial => [typeof initial === "string" ? locale.id : true],
        useMemo: fn => fn(), useCallback: fn => fn, useEffect() {},
      }, () => I18nProvider({ children }));
      return renderToStaticMarkup(provider);
    };
    assert.ok(html({}).includes(locale.messages["settings.scope.default"]));
    assert.doesNotMatch(html({}), /settings-row-description|settings-chat-reset/);
    for (const path of ["/home/person/pi-web", "C:\\projects\\pi-web\\"]) {
      const inherited = html({ projectPath: path, overridden: false });
      assert.match(inherited, />pi-web<\/span>/);
      assert.ok(inherited.includes(`title="${path}"`));
      assert.doesNotMatch(inherited, /settings-row-status|settings-chat-reset/);
    }
    const own = html({ projectPath: "/repo", overridden: true, onReset() {} });
    assert.ok(own.includes(`aria-label="${locale.messages["settings.scope.reset"]}"`));
    assert.ok(own.indexOf("settings-row-status") < own.indexOf('role="switch"'));
  });
}

test("project toggles and reset call separate existing save paths; false is still an override", () => {
  const changes = [];
  let resets = 0;
  const control = SettingsScopeControl({ checked: false, label: "repo", overridden: true, onChange: (next) => changes.push(next), onReset: () => resets++ });
  const renderButtons = tree => withHooks({ useContext: () => ({ t: key => key }) }, () => buttons(tree));
  const [reset, toggle] = renderButtons(control);
  assert.equal(toggle["aria-checked"], false);
  toggle.onClick();
  assert.deepEqual(changes, [true]);
  reset.onClick();
  assert.equal(resets, 1);
  for (const state of [{ disabled: true }, { loading: true }]) {
    const locked = renderButtons(SettingsScopeControl({ checked: true, label: "repo", overridden: true, onChange() {}, onReset() {}, ...state }));
    assert.ok(locked.every((button) => button.disabled));
  }
});
