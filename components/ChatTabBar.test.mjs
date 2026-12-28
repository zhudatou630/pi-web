import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

const { ChatTabBar, closeTabFromMenu, MergePanesMenuItem } = await jitiJsx.import("@/components/ChatTabBar.tsx");
const { I18nProvider } = await jitiJsx.import("@/hooks/useI18n");
const noop = () => {};
const session = (id, title = id) => ({ id, kind: "session", title, session: { id } });
const draft = (id, title, dirty = false) => ({ id: `draft:${id}`, kind: "draft", title, dirty, session: null, newSessionCwd: "/test", newSessionDraftKey: id });
const ssr = (Component, props) => renderToStaticMarkup(h(I18nProvider, null, h(Component, props)));
const render = (tabs, props = {}) => ssr(ChatTabBar, { tabs, activeTabId: tabs[0]?.id, runningSessionIds: new Set(["s2"]), onSelectTab: noop, onCloseTab: noop, onNewTab: noop, ...props });
const nodes = (html) => html.split('role="tab"').slice(1);
const pair = [session("s1", "First"), session("s2", "Last")];

for (const [label, index, mode, expected] of [
  ["first", 0, "overflow", "b"], ["middle", 1, "overflow", "c"], ["last", 2, "overflow", "b"],
  ["overflow ends", 1, "fit", "chat"], ["discard cancelled", 1, "cancel", "b"],
]) {
  test(`menu close restores focus: ${label}`, () => {
    const rows = ["a", "b", "c"];
    let focused = rows[index], menuOpen = true, afterCommit;
    closeTabFromMenu(() => {
      if (mode === "cancel") return false;
      rows.splice(index, 1);
    }, (fn) => { afterCommit = fn; }, () => mode === "overflow" ? rows.map((id) => ({ focus() { focused = id; } })) : undefined,
    index, () => { menuOpen = false; focused = "chat"; });
    afterCommit?.();
    assert.equal(focused, expected);
    assert.equal(menuOpen, mode !== "fit");
    assert.equal(rows.length, mode === "cancel" ? 3 : 2);
    assert.equal(Boolean(afterCommit), mode !== "cancel");
  });
}

test("renders accessible titles, selected panes, new tab button, and no header split control", () => {
  const html = render([...pair, draft("d1", "新会话")], { splitTabId: "s2" });
  assert.match(html, /role="tablist"/);
  assert.match(html, /aria-label="New chat tab"/);
  assert.doesNotMatch(html, /aria-label="Split right"/);
  const tabs = nodes(html);
  assert.equal(tabs.length, 3);
  assert.match(tabs[0], /aria-selected="true"[^]*First/);
  assert.match(tabs[1], /aria-selected="true"[^]*Last/);
  assert.match(tabs[1], /class="session-status-dot" data-status="running"/);
  assert.match(tabs[2], /新会话/);
});

test("mirrors sidebar status precedence, including an idle parent with running subagents", () => {
  const tabs = ["s1", "s2", "s3", "s4", "s5"].map((id) => session(id));
  const sessionMarkers = { unread: new Set(["s3", "s4"]), awaitingInput: new Set(["s2"]), error: new Set(["s4"]), subagentsActive: new Set(["s5"]) };
  const dots = nodes(render(tabs, { sessionMarkers })).map((html) => html.match(/class="session-status-dot" data-status="(\w+)"/)?.[1]);
  assert.deepEqual(dots, [undefined, "awaiting", "unread", "error", "running"]);
});

test("desktop close slots keep their width and only the focused pane's shown tab is current", () => {
  const [shown, hidden] = nodes(render(pair));
  assert.match(shown, /data-shown="true" data-current="true"/);
  assert.match(hidden, /data-shown="false"/);
  assert.doesNotMatch(hidden, /data-current/);
  assert.match(hidden, /Close tab: Last/);
  const [other] = nodes(render(pair, { activePane: "secondary" }));
  assert.match(other, /data-shown="true"/);
  assert.doesNotMatch(other, /data-current/);
});

test("close slot and preview tab CSS preserve hover, unsent-dot, and shown-state precedence", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /\.chat-tab\[data-shown="false"\]:not\(:hover\):not\(:focus-visible\) \.chat-tab-close:not\(\[data-dirty\]\) \{\s*opacity: 0;/);
  assert.match(css, /\.chat-tab-close\[data-dirty\]:not\(:hover\) \.chat-tab-close-x,\s*\.chat-tab-close\[data-dirty\]:hover \.chat-tab-close-dot \{\s*display: none;/);
  const preview = css.indexOf('.chat-tab[data-preview="true"]:not(:hover)');
  assert.ok(preview >= 0 && css.search(/\.chat-tab\[data-shown="true"\]:not\(\[data-current="true"\]\) \{\s*color: var\(--text\);/) > preview);
});

test("mobile strip keeps touch panning and only puts a close button on the active tab", () => {
  const html = render(pair, { isMobile: true });
  assert.doesNotMatch(html, /Split right|box-shadow:-4px 0 10px/);
  assert.match(html, /touch-action:\s*pan-x/i);
  assert.match(html, /width:\s*100%/i);
  const tabs = nodes(html);
  assert.equal(tabs.length, 2);
  assert.match(tabs[0], /Close tab: First/);
  assert.doesNotMatch(tabs[1], /Close tab: Last/);
});

test("unsent drafts have accessible labels, a close-slot dot when shown and a bare dot on phones otherwise", () => {
  const tabs = [pair[0], draft("d1", "Investigate cache", true), draft("d2", "Empty")];
  const [, desktop] = nodes(render(tabs));
  assert.match(desktop, /aria-label="Investigate cache, Unsent draft"/);
  assert.match(desktop, /class="file-tab-close chat-tab-close" data-dirty="true"[^>]*>[^]*?<span class="chat-tab-close-dot"/);
  const [, unsent, empty] = nodes(render(tabs, { isMobile: true }));
  assert.doesNotMatch(unsent, /Close tab/);
  assert.match(unsent, /<span class="chat-tab-close-dot" data-chat-tab-draft-dot="true" aria-hidden="true"/);
  assert.doesNotMatch(empty, /chat-tab-close-dot/);
  const [, shown] = nodes(render(tabs, { isMobile: true, activeTabId: "draft:d1" }));
  assert.match(shown, /data-dirty="true"[^>]*>[^]*?<span class="chat-tab-close-dot" aria-hidden="true"/);
  assert.doesNotMatch(shown, /data-chat-tab-draft-dot/);
});

test("desktop tabs compress evenly without inline rules; dragging is desktop-only and opt-in", () => {
  const desktop = render(pair, { unifiedHeader: true, onMoveTab: noop });
  const styles = [...desktop.matchAll(/class="chat-tab"[^>]*style="([^"]*)"/g)].map(([, style]) => style);
  assert.equal(styles.length, 2);
  for (const style of styles) {
    assert.doesNotMatch(style, /border-right|box-shadow|background:/);
    assert.match(style, /flex-shrink:1;/);
  }
  assert.match(styles[0], /min-width:120px/);
  assert.equal(nodes(desktop).filter((node) => node.includes('draggable="true"')).length, 2);
  assert.doesNotMatch(render(pair), /draggable="true"/);
  const mobile = render(pair, { isMobile: true, onMoveTab: noop });
  assert.doesNotMatch(mobile, /draggable="true"/);
  assert.match(nodes(mobile)[1], /flex-shrink:0;/);
});

test("split context menu offers Merge panes only when available; drafts have no left icon", () => {
  assert.match(ssr(MergePanesMenuItem, { onMerge: noop }), /role="menuitem"[^>]*>Merge panes/i);
  assert.equal(ssr(MergePanesMenuItem, {}), "");
  const [tab] = nodes(render([draft("d1", "Draft")]));
  assert.doesNotMatch(tab.slice(0, tab.indexOf("Draft</span>")), /<svg/);
});
