import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// chat-only
const { contextFilesSystemPrompt, createExactSystemPromptExtension } = await jiti.import("./chat-only.ts");

test("exact prompt extension replaces Pi's prompt for the next turn", () => {
  let handler;
  const extension = createExactSystemPromptExtension("context prompt");
  extension.factory({ on: (_event, next) => { handler = next; return () => {}; } });
  assert.deepEqual(handler(), { systemPrompt: "context prompt" });
});

test("a function prompt is re-read per run so /reload does not keep a stale prompt", () => {
  let handler;
  let version = 1;
  const extension = createExactSystemPromptExtension(() => `context v${version}`);
  extension.factory({ on: (_event, next) => { handler = next; return () => {}; } });
  assert.deepEqual(handler(), { systemPrompt: "context v1" });
  version = 2;
  assert.deepEqual(handler(), { systemPrompt: "context v2" });
});

test("Chat only preserves Pi context-file order without filtering CLAUDE files", () => {
  const prompt = contextFilesSystemPrompt([
    { path: "/global/AGENTS.md", content: "global agents" },
    { path: "/repo/CLAUDE.md", content: "project claude" },
    { path: "/repo/app/AGENTS.override.md", content: "nested override" },
  ]);
  assert.equal(prompt, "global agents\n\nproject claude\n\nnested override");
});

// chat-tab-state
const jsxJiti = makeJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true, });

const {
  openSessionPreview,
  pinSessionTab,
  revealSessionPane,
  mergeChatTabPanes,
  switchSessionInPlace,
  openSessionInNewTab,
  openDraftInTabs,
  closeChatTab,
  closeChatTabs,
  moveChatTab,
  promoteDraftToSession,
  chatTabMountKey,
  chatTabCwd,
  chatTabPane,
  chatTabsInPane,
  getSessionDisplayTitle,
  getDraftTabTitle,
} = await jsxJiti.import("./chat-tab-state.ts");

const session = (id) => ({ id, name: `Session ${id}`, cwd: "/repo" });
const ids = (tabs) => tabs.map((tab) => tab.id);
const previews = (tabs) => ids(tabs.filter((tab) => tab.preview));
const revealed = (id, pane) => pane === "primary" ? { activeChatTabId: id, pane } : { splitChatTabId: id, pane };

test("uses the first non-empty draft line as a bounded tab title", () => {
  assert.equal(getDraftTabTitle("\n  Draft topic  \nMore", "New session"), "Draft topic");
  assert.equal(getDraftTabTitle("  ", "New session"), "New session");
  assert.equal(Array.from(getDraftTabTitle("测".repeat(60), "New session")).length, 48);
});

test("getSessionDisplayTitle returns name if present", () => {
  assert.equal(getSessionDisplayTitle({ id: "s1", name: "My Task", firstMessage: "Hello" }), "My Task");
});

test("getSessionDisplayTitle returns truncated first message if name is missing", () => {
  assert.equal(getSessionDisplayTitle({
    id: "s1", firstMessage: "A quick brown fox jumps over the lazy dog repeatedly and silently",
  }), "A quick brown fox jumps over the lazy dog repeated");
});

test("new tabs default to primary and legacy tabs without pane belong to primary", () => {
  let tabs = openSessionInNewTab([], session("A")).tabs;
  tabs = openSessionPreview(tabs, session("B")).tabs;
  tabs = openDraftInTabs(tabs, "/draft", "d").tabs;
  assert.deepEqual(tabs.map((tab) => tab.pane), ["primary", "primary", "primary"]);
  const legacy = { ...tabs[0] };
  delete legacy.pane;
  tabs = [legacy, ...tabs.slice(1)];
  assert.equal(chatTabPane(legacy), "primary");
  assert.deepEqual(ids(chatTabsInPane(tabs, "primary")), ["A", "B", "draft:d"]);
  assert.deepEqual(chatTabsInPane(tabs, "secondary"), []);
  assert.deepEqual(revealSessionPane(tabs, "A", "secondary"), revealed("A", "primary"));
  tabs = openSessionPreview(tabs, session("C")).tabs;
  assert.deepEqual(ids(tabs), ["A", "C", "draft:d"]);
  assert.equal(tabs[0], legacy);
});

test("chatTabCwd reads the session or draft directory", () => {
  assert.equal(chatTabCwd(null), null);
  assert.equal(chatTabCwd(openSessionInNewTab([], session("A")).tabs[0]), "/repo");
  assert.equal(chatTabCwd(openDraftInTabs([], "/tmp/draft", "d").tabs[0]), "/tmp/draft");
});

test("switchSessionInPlace replaces the current session tab and remounts", () => {
  let tabs = openSessionInNewTab([], session("A")).tabs;
  tabs = tabs.map((tab) => tab.id === "A" ? { ...tab, mountKey: "mounted-A" } : tab);
  const result = switchSessionInPlace(tabs, "A", session("B"));
  assert.deepEqual(ids(result.tabs), ["B"]);
  assert.equal(result.tabId, "B");
  assert.equal(result.tabs[0].preview, undefined);
  assert.equal(result.tabs[0].pane, "primary");
  assert.equal(result.tabs[0].title, "Session B");
  assert.equal(chatTabMountKey(result.tabs[0]), "B");
});

test("switchSessionInPlace reuses an open tab without pinning it", () => {
  let tabs = openSessionInNewTab([], session("A")).tabs;
  tabs = openSessionPreview(tabs, session("B")).tabs;
  const result = switchSessionInPlace(tabs, "A", session("B"));
  assert.deepEqual(ids(result.tabs), ["A", "B"]);
  assert.equal(result.tabId, "B");
  assert.equal(result.tabs[1].preview, true);
});

test("switchSessionInPlace falls back to preview when the current tab is a draft", () => {
  const tabs = openDraftInTabs([], "/tmp", "d").tabs;
  const result = switchSessionInPlace(tabs, "draft:d", session("A"));
  assert.deepEqual(ids(result.tabs), ["draft:d", "A"]);
  assert.equal(result.tabs[1].preview, true);
});

test("switchSessionInPlace replaces only the focused pane tab", () => {
  let tabs = openSessionInNewTab([], session("A"), "primary").tabs;
  tabs = openSessionInNewTab(tabs, session("B"), "secondary").tabs;
  const result = switchSessionInPlace(tabs, "B", session("C"), "secondary");
  assert.deepEqual(ids(result.tabs), ["A", "C"]);
  assert.equal(result.tabs[1].pane, "secondary");
});

for (const pane of ["primary", "secondary"]) {
  const otherPane = pane === "primary" ? "secondary" : "primary";
  test(`${pane}: pinned A survives previews B/C, hidden A is revealed in its group, and pinning preserves identity`, () => {
    let tabs = openSessionPreview([], session("other-preview"), otherPane).tabs;
    tabs = openSessionInNewTab(tabs, session("A"), pane).tabs;
    const otherPreview = tabs[0];
    const pinnedA = tabs[1];
    let result = openSessionPreview(tabs, session("B"), pane);
    assert.equal(result.tabId, "B");
    assert.deepEqual(ids(result.tabs), ["other-preview", "A", "B"]);
    assert.deepEqual(revealSessionPane(result.tabs, "B", pane), revealed("B", pane));
    tabs = openDraftInTabs(result.tabs, "/draft", "d", "Draft title", pane).tabs;
    const draft = tabs[3];
    result = openSessionPreview(tabs, session("C"), pane);
    tabs = result.tabs;
    assert.equal(result.tabId, "C");
    assert.deepEqual(ids(tabs), ["other-preview", "A", "C", "draft:d"]);
    assert.equal(tabs[0], otherPreview);
    assert.equal(tabs[1], pinnedA);
    assert.equal(tabs[3], draft);
    assert.equal(tabs[2].pane, pane);
    assert.deepEqual(previews(chatTabsInPane(tabs, pane)), ["C"]);

    // A is hidden behind C. Clicking from either group reveals A in its owning group.
    const refreshedA = { ...session("A"), name: "Renamed A", projectKey: "/project" };
    result = openSessionPreview(tabs, refreshedA, otherPane);
    tabs = result.tabs;
    assert.equal(result.tabId, "A");
    assert.deepEqual(ids(tabs), ["other-preview", "A", "C", "draft:d"]);
    assert.equal(tabs[1].pane, pane);
    assert.equal(tabs[1].preview, undefined);
    assert.equal(tabs[1].title, "Renamed A");
    assert.equal(tabs[1].session, refreshedA);
    assert.equal(tabs[1].projectKey, "/project");
    for (const focus of [pane, otherPane]) {
      assert.deepEqual(revealSessionPane(tabs, "A", focus), revealed("A", pane));
    }
    tabs = openSessionPreview(tabs, session("C"), otherPane).tabs;
    assert.equal(tabs[2].pane, pane);
    assert.equal(tabs[2].preview, true);
    assert.deepEqual(revealSessionPane(tabs, "C", otherPane), revealed("C", pane));

    tabs = tabs.map((tab) => tab.id === "C" ? { ...tab, mountKey: "mounted-C" } : tab);
    const beforePin = tabs;
    tabs = pinSessionTab(tabs, "C");
    assert.deepEqual(tabs[2], { ...beforePin[2], preview: false });
    assert.equal(beforePin[2].preview, true);
    assert.equal(chatTabMountKey(tabs[2]), "mounted-C");
    assert.equal(pinSessionTab(tabs, "C"), tabs);
    assert.equal(pinSessionTab(tabs, "missing"), tabs);
    tabs = openSessionPreview(tabs, session("D"), pane).tabs;
    assert.deepEqual(ids(tabs), ["other-preview", "A", "C", "draft:d", "D"]);
    assert.deepEqual(previews(tabs), ["other-preview", "D"]);
    assert.equal(tabs[0], otherPreview);
    assert.equal(tabs[3], draft);
  });
  test(`${pane}: new sessions follow focus; explicitly reopening pins in the original group`, () => {
    let tabs = openSessionInNewTab([], session("other"), otherPane).tabs;
    assert.deepEqual(revealSessionPane(tabs, "A", pane), revealed("A", pane));
    tabs = openSessionPreview(tabs, session("A"), pane).tabs;
    const original = tabs[1];
    const result = openSessionInNewTab(tabs, { ...session("A"), name: "Updated" }, otherPane);
    assert.equal(result.tabId, "A");
    assert.deepEqual(ids(result.tabs), ["other", "A"]);
    assert.equal(result.tabs[1].pane, pane);
    assert.equal(result.tabs[1].preview, false);
    assert.equal(result.tabs[1].title, "Updated");
    assert.equal(chatTabMountKey(result.tabs[1]), chatTabMountKey(original));
    assert.deepEqual(revealSessionPane(result.tabs, "A", otherPane), revealed("A", pane));
    tabs = openSessionPreview(result.tabs, session("B"), pane).tabs;
    const added = openSessionInNewTab(tabs, session("C"), pane);
    assert.equal(added.tabId, "C");
    assert.deepEqual(ids(added.tabs), ["other", "A", "B", "C"]);
    assert.equal(added.tabs[3].pane, pane);
    assert.ok(!added.tabs[3].preview);
    assert.deepEqual(previews(added.tabs), ["B"]);
  });
  for (const mountKey of [undefined, "existing-mount"]) {
    test(`${pane}: draft promotion preserves pane and ${mountKey ?? "draft mount identity"}`, () => {
      let tabs = openSessionPreview([], session("other"), otherPane).tabs;
      const opened = openDraftInTabs(tabs, "/draft", "d", "Draft title", pane);
      assert.equal(opened.tabId, "draft:d");
      assert.equal(opened.tabs[1].title, "Draft title");
      assert.equal(opened.tabs[1].pane, pane);
      assert.equal(opened.tabs[1].dirty, false);
      const reused = openDraftInTabs(opened.tabs, "/ignored", "d", "Ignored", otherPane);
      assert.equal(reused.tabs, opened.tabs);
      assert.equal(reused.tabId, opened.tabId);
      tabs = opened.tabs.map((tab) => tab.id === opened.tabId ? { ...tab, dirty: true, mountKey } : tab);
      tabs = openSessionInNewTab(tabs, session("A"), pane).tabs;
      const draft = tabs[1];
      const realSession = { ...session("real"), projectKey: "/project" };
      const promoted = promoteDraftToSession(tabs, opened.tabId, realSession);
      assert.equal(promoted.newTabId, "real");
      assert.deepEqual(ids(promoted.tabs), ["other", "real", "A"]);
      assert.deepEqual(promoted.tabs[1], {
        ...draft, id: "real", kind: "session", title: "Session real", session: realSession,
        newSessionCwd: null, newSessionDraftKey: null, projectKey: "/project",
        mountKey: mountKey ?? "draft:d",
      });
      assert.equal(chatTabMountKey(promoted.tabs[1]), chatTabMountKey(draft));
      assert.equal(promoted.tabs[0], tabs[0]);
      assert.equal(promoted.tabs[2], tabs[2]);
      assert.equal(draft.kind, "draft");
      tabs = openSessionPreview(promoted.tabs, session("B"), pane).tabs;
      assert.deepEqual(ids(tabs), ["other", "real", "A", "B"]);
      assert.equal(tabs[1], promoted.tabs[1]);
      assert.deepEqual(revealSessionPane(tabs, "real", otherPane), revealed("real", pane));
    });
  }
  test(`${pane}: closing selects only group neighbors, then an empty group collapses while retaining the other group`, () => {
    // Interleave groups so global-array adjacency would select an unrelated tab.
    let tabs = openSessionInNewTab([], session("A"), pane).tabs;
    tabs = openSessionInNewTab(tabs, session("other-pinned"), otherPane).tabs;
    tabs = openSessionInNewTab(tabs, session("B"), pane).tabs;
    tabs = openSessionPreview(tabs, session("other-visible"), otherPane).tabs;
    tabs = openSessionInNewTab(tabs, session("C"), pane).tabs;
    const retained = [tabs[1], tabs[3]];
    let active = pane === "primary" ? "B" : "other-visible";
    let split = pane === "secondary" ? "B" : "other-visible";

    const missing = closeChatTab(tabs, "missing", active, split);
    assert.equal(missing.tabs, tabs);
    assert.equal(missing.nextActiveTabId, active);
    assert.equal(missing.nextSplitTabId, split);
    const hidden = closeChatTab(tabs, "A", active, split);
    assert.deepEqual(ids(hidden.tabs), ["other-pinned", "B", "other-visible", "C"]);
    assert.equal(hidden.nextActiveTabId, active);
    assert.equal(hidden.nextSplitTabId, split);

    for (const [closing, neighbor] of [["B", "C"], ["C", "A"]]) {
      const result = closeChatTab(tabs, closing, active, split);
      assert.equal(result.nextActiveTabId, pane === "primary" ? neighbor : "other-visible");
      assert.equal(result.nextSplitTabId, pane === "secondary" ? neighbor : "other-visible");
      assert.deepEqual(chatTabsInPane(result.tabs, otherPane), retained);
      tabs = result.tabs;
      active = result.nextActiveTabId;
      split = result.nextSplitTabId;
    }
    const collapsed = closeChatTab(tabs, "A", active, split);
    assert.equal(collapsed.nextActiveTabId, "other-visible");
    assert.equal(collapsed.nextSplitTabId, null);
    assert.deepEqual(collapsed.tabs, retained.map((tab) => ({ ...tab, pane: "primary", preview: tab.preview })));
    assert.deepEqual(previews(collapsed.tabs), ["other-visible"]);
    const next = closeChatTab(collapsed.tabs, "other-visible", collapsed.nextActiveTabId);
    assert.equal(next.nextActiveTabId, "other-pinned");
    assert.equal(next.nextSplitTabId, null);
    assert.deepEqual(closeChatTab(next.tabs, "other-pinned", next.nextActiveTabId), {
      tabs: [], nextActiveTabId: null, nextSplitTabId: null,
    });
  });
}

for (const [focus, keptPreview] of [
  ["left-preview", "left-preview"],
  ["right-preview", "right-preview"],
  ["left-pinned", "left-preview"],
  ["right-pinned", "left-preview"],
  ["missing", "left-preview"],
  [null, "left-preview"],
]) {
  test(`merge orders left then right and keeps ${keptPreview} when focus is ${focus}`, () => {
    let tabs = openSessionInNewTab([], session("right-pinned"), "secondary").tabs;
    tabs = openSessionInNewTab(tabs, session("left-pinned"), "primary").tabs;
    tabs = openSessionPreview(tabs, session("right-preview"), "secondary").tabs;
    tabs = openSessionPreview(tabs, session("left-preview"), "primary").tabs;
    tabs = openDraftInTabs(tabs, "/right", "right", "Right draft", "secondary").tabs;
    tabs = openDraftInTabs(tabs, "/left", "left", "Left draft", "primary").tabs;
    tabs = promoteDraftToSession(tabs, "draft:right", session("promoted-right")).tabs;
    const before = structuredClone(tabs);
    const merged = mergeChatTabPanes(tabs, focus);
    assert.deepEqual(ids(merged), [
      "left-pinned", "left-preview", "draft:left", "right-pinned", "right-preview", "promoted-right",
    ]);
    assert.deepEqual(previews(merged), [keptPreview]);
    for (const tab of merged) {
      const original = tabs.find((item) => item.id === tab.id);
      assert.deepEqual(tab, {
        ...original, pane: "primary",
        preview: original.preview ? tab.id === keptPreview : original.preview,
      });
      assert.equal(chatTabMountKey(tab), chatTabMountKey(original));
    }
    assert.deepEqual(tabs, before);
    assert.deepEqual(mergeChatTabPanes(merged, focus), merged);
    // After merging, the next preview replaces the retained slot; the other is pinned.
    const next = openSessionPreview(merged, session("next")).tabs;
    assert.deepEqual(ids(next), ids(merged).map((id) => id === keptPreview ? "next" : id));
    assert.deepEqual(previews(next), ["next"]);
  });
}

test("merge handles empty groups and creates no preview when all tabs are pinned", () => {
  assert.deepEqual(mergeChatTabPanes([], null), []);
  for (const pane of ["primary", "secondary"]) {
    let tabs = openSessionInNewTab([], session("A"), pane).tabs;
    tabs = openDraftInTabs(tabs, "/draft", "d", "Draft", pane).tabs;
    const merged = mergeChatTabPanes(tabs, "A");
    assert.deepEqual(merged, tabs.map((tab) => ({ ...tab, pane: "primary", preview: tab.preview })));
    assert.deepEqual(previews(merged), []);
  }
});

test("moveChatTab reorders within a group and moves across groups", () => {
  const mk = (id, pane, extra = {}) => ({ id, kind: "session", title: id, session: session(id), pane, ...extra });
  const tabs = [mk("A", "primary"), mk("B", "primary"), mk("C", "secondary"), mk("D", "secondary", { preview: true })];
  const paneIds = (list, pane) => ids(chatTabsInPane(list, pane));

  // Reorder: A before nothing = end of its group; dropping in place returns the same array.
  const reordered = moveChatTab(tabs, "A", "primary", null, "A", "C");
  assert.deepEqual(paneIds(reordered.tabs, "primary"), ["B", "A"]);
  assert.deepEqual(paneIds(reordered.tabs, "secondary"), ["C", "D"]);
  assert.equal(moveChatTab(tabs, "A", "primary", "B", "A", "C").tabs, tabs);
  assert.equal(moveChatTab(tabs, "A", "primary", "A", "A", "C").tabs, tabs);

  // Cross-group: A leaves the active slot, B becomes the left current; A is the right current.
  const crossed = moveChatTab(tabs, "A", "secondary", "D", "A", "C");
  assert.deepEqual(paneIds(crossed.tabs, "primary"), ["B"]);
  assert.deepEqual(paneIds(crossed.tabs, "secondary"), ["C", "A", "D"]);
  assert.equal(crossed.nextActiveTabId, "B");
  assert.equal(crossed.nextSplitTabId, "A");

  // A preview moving into a group that already has a preview is pinned.
  const previewed = [mk("A", "primary", { preview: true }), mk("B", "primary"), ...tabs.slice(2)];
  const pinned = moveChatTab(previewed, "A", "secondary", null, "A", "C").tabs;
  assert.deepEqual(previews(pinned), ["D"]);

  // Emptying a group collapses the split and keeps every tab.
  const collapsed = moveChatTab([mk("A", "primary"), mk("C", "secondary")], "A", "secondary", null, "A", "C");
  assert.equal(collapsed.nextSplitTabId, null);
  assert.equal(collapsed.nextActiveTabId, "A");
  assert.deepEqual(ids(collapsed.tabs).sort(), ["A", "C"]);
  assert.ok(collapsed.tabs.every((tab) => chatTabPane(tab) === "primary"));

  // Unsplit -> "split right this tab": only the chosen tab goes right.
  const split = moveChatTab([mk("A", "primary"), mk("B", "primary"), mk("C", "primary")], "B", "secondary", null, "A", null);
  assert.deepEqual(paneIds(split.tabs, "primary"), ["A", "C"]);
  assert.deepEqual(paneIds(split.tabs, "secondary"), ["B"]);
  assert.equal(split.nextActiveTabId, "A");
  assert.equal(split.nextSplitTabId, "B");
});

test("closeChatTabs closes several tabs in one group and leaves the other group alone", () => {
  const mk = (id, pane) => ({ id, kind: "session", title: id, session: session(id), pane });
  const tabs = [mk("A", "primary"), mk("B", "primary"), mk("C", "primary"), mk("D", "secondary"), mk("E", "secondary")];

  // Close others of B in the left group: only B remains there and becomes current.
  const others = closeChatTabs(tabs, ["A", "C"], "A", "D");
  assert.deepEqual(ids(others.tabs), ["B", "D", "E"]);
  assert.equal(others.nextActiveTabId, "B");
  assert.equal(others.nextSplitTabId, "D");

  // Close to the right of A while a closed tab was current: A becomes current.
  const right = closeChatTabs(tabs, ["B", "C"], "C", "D");
  assert.deepEqual(ids(right.tabs), ["A", "D", "E"]);
  assert.equal(right.nextActiveTabId, "A");

  // A left current tab that survives stays current.
  assert.equal(closeChatTabs(tabs, ["B", "C"], "A", "D").nextActiveTabId, "A");
  assert.equal(closeChatTabs(tabs, [], "A", "D").tabs, tabs);
});

test("mergeCatalogRow takes the server row, clears transient, and keeps identity when unchanged", async () => {
  const { mergeCatalogRow } = await jsxJiti.import("./chat-tab-state.ts");
  const fresh = { id: "s1", path: "", cwd: "/p", created: "", modified: "a", messageCount: 0, firstMessage: "", transient: true };
  const row = { id: "s1", path: "/s1.jsonl", cwd: "/p", created: "", modified: "b", messageCount: 2, firstMessage: "hi", projectKey: "k" };
  const merged = mergeCatalogRow(fresh, row);
  assert.equal(merged.transient, false);
  assert.equal(merged.path, "/s1.jsonl");
  assert.equal(merged.projectKey, "k");
  assert.equal(mergeCatalogRow(merged, row), merged);
});

// chat-workspace-state
const { serializeChatWorkspace, restoreChatWorkspace } = await jiti.import("./chat-workspace-state.ts");
const { openSessionInNewTab: workspaceStateOpenSessionInNewTab, openDraftInTabs: workspaceStateOpenDraftInTabs } = await jiti.import("./chat-tab-state.ts");
const { unnamedSideChatNumbers } = await jiti.import("./session-family.ts");
const sessions = ["a", "b", "side"].map((id) => ({ id, cwd: "/repo", name: id, created: "2026-01-01" }));
function workspace() {
  let tabs = workspaceStateOpenSessionInNewTab([], sessions[0]).tabs;
  tabs = workspaceStateOpenSessionInNewTab(tabs, sessions[1], "secondary").tabs;
  tabs = workspaceStateOpenDraftInTabs(tabs, "/repo", "draft-key", "Draft").tabs;
  return { tabs, activeId: "a", splitId: "b", focusedPane: "secondary", splitRatio: 0.6 };
}
test("workspace round trip keeps groups, order, selection, previews and drafts without transcripts", () => {
  const state = workspace();
  state.tabs[0].preview = true;
  const raw = serializeChatWorkspace(state);
  assert.ok(!raw.includes('"session":'));
  const restored = restoreChatWorkspace(raw, sessions, null);
  assert.deepEqual(restored.tabs.map((tab) => [tab.id, tab.pane]), state.tabs.map((tab) => [tab.id, tab.pane]));
  assert.equal(restored.tabs[0].preview, true);
  assert.equal(restored.tabs[2].newSessionDraftKey, "draft-key");
  assert.equal(restored.focusedPane, "secondary");
  assert.equal(restored.splitRatio, 0.6);
});
test("deleted sessions disappear, missing pane selections fall back, empty panes merge", () => {
  const raw = serializeChatWorkspace(workspace());
  const restored = restoreChatWorkspace(raw, [sessions[0]], null);
  assert.deepEqual(restored.tabs.map((tab) => tab.id), ["a", "draft:draft-key"]);
  assert.equal(restored.splitId, null);
  assert.equal(restored.focusedPane, "primary");
  const rightOnly = workspace(); rightOnly.tabs = rightOnly.tabs.filter((tab) => tab.id === "b");
  const single = restoreChatWorkspace(serializeChatWorkspace(rightOnly), sessions, null);
  assert.equal(single.activeId, "b");
  assert.equal(single.tabs[0].pane, "primary");
});
test("URL session takes focus in its existing group, or appends without replacing previews", () => {
  const state = workspace();
  const raw = serializeChatWorkspace(state);
  assert.equal(restoreChatWorkspace(raw, sessions, "a").focusedPane, "primary");
  assert.equal(restoreChatWorkspace(raw, sessions, "b").focusedPane, "secondary");
  const linked = restoreChatWorkspace(raw, sessions, "side");
  assert.equal(linked.activeId, "side");
  assert.equal(linked.splitId, "b");
  assert.deepEqual(linked.tabs.map((tab) => tab.id), [...state.tabs.map((tab) => tab.id), "side"]);
  assert.equal(restoreChatWorkspace(raw, sessions, "deleted").splitId, "b");
});
test("corrupt and duplicate metadata cannot restore ghost or duplicate tabs", () => {
  for (const raw of [null, "{", "{}", '{"version":2,"tabs":[]}']) assert.equal(restoreChatWorkspace(raw, sessions, null), null);
  const raw = JSON.stringify({ version: 1, tabs: [{ id: "a", kind: "session", preview: true }, { id: "a", kind: "session" }, { id: "b", kind: "session", preview: true }, { id: "bad", kind: "draft", draftKey: "wrong" }, null], splitRatio: 99 });
  const result = restoreChatWorkspace(raw, sessions, null);
  assert.deepEqual(result.tabs.map((tab) => tab.id), ["a", "b"]);
  assert.equal(result.tabs.filter((tab) => tab.preview).length, 1);
  assert.equal(result.splitRatio, 0.8);
});
test("unnamed side numbers match across tab and Agents surfaces and ignore open-tab order", () => {
  const sides = [
    { id: "later", created: "2026-02", name: "Side: ", relation: { kind: "side", parentSessionId: "root" } },
    { id: "first", created: "2026-01", relation: { kind: "side", parentSessionId: "root" } },
    { id: "named", created: "2026-03", name: "Question", relation: { kind: "side", parentSessionId: "root" } },
    { id: "other", created: "2026-04", relation: { kind: "side", parentSessionId: "other-root" } },
  ];
  assert.deepEqual([...unnamedSideChatNumbers(sides)], [["first", 1], ["later", 2], ["other", 1]]);
  assert.deepEqual(unnamedSideChatNumbers(sides), unnamedSideChatNumbers([...sides].reverse()));
});

// initial-navigation
const { getInitialNavigation, withoutCwdParameter } = await import("./initial-navigation.ts");

for (const [name, params, requestedCwd, sessionId] of [
  ["cwd takes priority over session", { cwd: " /work/project ", session: "saved-session" }, "/work/project", null],
  ["restores session without cwd", { session: "saved-session" }, null, "saved-session"],
  ["treats a blank cwd as absent", { cwd: "  ", session: "saved-session" }, null, "saved-session"],
  ["decodes Windows cwd", "cwd=C%3A%5CProjects%5Cpi-web", "C:\\Projects\\pi-web", null],
]) test(name, () => assert.deepEqual(getInitialNavigation(new URLSearchParams(params)), { requestedCwd, sessionId, routines: null }));

test("withoutCwdParameter removes only cwd and omits the leading question mark", () => {
  assert.equal(withoutCwdParameter("?cwd=%2Fgone"), "");
  assert.equal(withoutCwdParameter("?sidebar=collapsed&cwd=%2Fgone&theme=dark&cwd="), "sidebar=collapsed&theme=dark");
  assert.equal(withoutCwdParameter("?theme=custom%20dark"), "theme=custom%20dark");
  assert.equal(withoutCwdParameter(""), "");
});

test("restores the Routines view: the list or one routine", () => {
  assert.equal(getInitialNavigation(new URLSearchParams("routines")).routines, "");
  assert.equal(getInitialNavigation(new URLSearchParams({ routines: "r1" })).routines, "r1");
});

// workspace-key
const { workspaceKeyOf } = await jiti.import("./workspace-key.ts");

test("workspace identity prefers the server-resolved key", () => {
  assert.equal(workspaceKeyOf({ cwd: "/worktree", projectRoot: "/repo", projectKey: "repo-key" }), "repo-key");
});

test("workspace identity falls back through project root to cwd", () => {
  assert.equal(workspaceKeyOf({ cwd: "/worktree", projectRoot: "/repo" }), "/repo");
  assert.equal(workspaceKeyOf({ cwd: "/standalone" }), "/standalone");
});

// tab-labels
{
const { disambiguatePathLabels } = await jiti.import("./tab-labels.ts");

const labels = (items) => Object.fromEntries(disambiguatePathLabels(items));
const labeled = (...paths) => labels(paths.map((path, i) => ({ id: i === 0 ? "a" : "b", path })));
for (const [name, a, b, expected] of [
  ["unique names stay as basenames", "/repo/app/page.tsx", "/repo/lib/rpc-manager.ts", { a: "page.tsx", b: "rpc-manager.ts" }],
  ["conflicts append the shortest distinguishing parent", "/repo/app/api/sessions/route.ts", "/repo/app/api/agent/route.ts",
    { a: "route.ts · sessions", b: "route.ts · agent" }],
  ["conflicts with the same parent walk up the path", "/repo/app/sessions/route.ts", "/repo/lib/sessions/route.ts",
    { a: "route.ts · app/sessions", b: "route.ts · lib/sessions" }],
]) test(name, () => assert.deepEqual(labeled(a, b), expected));

test("root and Windows paths keep browser slash rules", () => {
  assert.deepEqual(labels([ { id: "root", path: "/route.ts" }, { id: "nested", path: "/var/route.ts" }, ]), { root: "route.ts", nested: "route.ts · var" });
  assert.deepEqual(labels([{ id: "c", path: "C:\\repo\\app\\route.ts" }, { id: "d", path: "D:\\repo\\app\\route.ts" }]), { c: "route.ts · C:/repo/app", d: "route.ts · D:/repo/app" });
});

test("file and terminal tabs in one set disambiguate together", () => {
  assert.deepEqual(labels([ { id: "file", path: "/work/apps/pi-web" }, { id: "term", path: "/other/apps/pi-web" }, ]), { file: "pi-web · work/apps", term: "pi-web · other/apps" });
});

test("closing one conflict restores the short name", () => {
  const both = labels([ { id: "a", path: "/repo/app/route.ts" }, { id: "b", path: "/repo/lib/route.ts" }, ]);
  assert.equal(both.a, "route.ts · app");
  assert.deepEqual(labels([{ id: "a", path: "/repo/app/route.ts" }]), { a: "route.ts" });
});

test("each conflict uses its own shortest unique parent suffix", () => {
  assert.deepEqual(labels([
    { id: "sessions", path: "/repo/app/api/sessions/route.ts" },
    { id: "app-agent", path: "/repo/app/api/agent/route.ts" },
    { id: "lib-agent", path: "/repo/lib/api/agent/route.ts" },
  ]), {
    sessions: "route.ts · sessions",
    "app-agent": "route.ts · app/api/agent",
    "lib-agent": "route.ts · lib/api/agent",
  });
});

test("keeps a non-basename custom label when it is already unique", () => {
  assert.deepEqual(labels([
    { id: "notes", path: "/repo/docs/README.md", label: "notes" },
    { id: "route", path: "/repo/app/api/sessions/route.ts", label: "route.ts" },
  ]), { notes: "notes", route: "route.ts" });
});

test("groups and disambiguates by the existing label, not the path basename", () => {
  assert.deepEqual(labels([
    { id: "work", path: "/work/apps/pi-web", label: "workspace" },
    { id: "other", path: "/other/apps/pi-web", label: "workspace" },
    { id: "file", path: "/work/apps/pi-web/README.md", label: "README.md" },
  ]), { work: "workspace · work/apps", other: "workspace · other/apps", file: "README.md" });
});

test("identical paths stay on the original label instead of a fake absolute path", () => {
  assert.deepEqual(labels([
    { id: "file", path: "/repo/app/route.ts", label: "route.ts" },
    { id: "term", path: "/repo/app/route.ts", label: "route.ts" },
    { id: "other", path: "/repo/lib/route.ts", label: "route.ts" },
  ]), { file: "route.ts", term: "route.ts", other: "route.ts · lib" });
});
}
