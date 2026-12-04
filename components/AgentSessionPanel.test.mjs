import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./AgentSessionPanel.tsx", import.meta.url), "utf8");

test("keeps the main session first and makes every agent session selectable", () => {
  const mainRow = source.indexOf("session={rootSession}");
  const subagentRows = source.indexOf("sortedSubagents.map");
  assert.ok(mainRow > 0);
  assert.ok(subagentRows > mainRow);
  assert.match(source, /onSelect=\{\(\) => onSelectSession\(rootSession\)\}/);
  assert.match(source, /onSelect=\{\(\) => onSelectSession\(session\)\}/);
  assert.match(source, /aria-selected=\{selected\}/);
});

test("sorts active subagents first; no search and no total in the head (the rows show it)", () => {
  assert.match(source, /const rank = statusPriority\(sessionStatus\(a,/);
  assert.match(source, /if \(rank !== 0\) return rank/);
  assert.doesNotMatch(source, /type="search"|agentSwitcher\.(search|noMatches|count)/);
  assert.match(source, /maxHeight: "min\(58dvh, 480px\)"/);
});

test("no head row; with side chats every row ends in one check slot that Delete overlays", () => {
  assert.doesNotMatch(source, /minHeight: 40|agentSwitcher\.runningCount/);
  assert.match(source, /\{!actionSlot && <MenuCheck checked=\{selected\} \/>\}/);
  assert.match(source, /<span className="menu-check-slot">\s*<MenuCheck checked=\{selected\} \/>\s*\{onDelete && \(/);
});

test("renders as a floating popover card without a centered inner width", () => {
  assert.match(source, /className="popover-surface"/);
  assert.doesNotMatch(source, /maxWidth: 680/);
});

test("shows persisted completion states while live running state takes precedence", () => {
  assert.match(source, /const status = sessionStatus\(session, running\)/);
  assert.match(source, /t\(STATUS_KEYS\[status\]\)/);
  assert.match(source, /failed: "agentSwitcher\.status\.failed"/);
  assert.match(source, /status === "failed"/);
  assert.match(source, /status === "aborted" \|\| status === "interrupted"/);
});

test("shows queued agents distinctly and sorts them before terminal runs", () => {
  assert.match(source, /if \(status === "queued"\)/);
  assert.match(source, /if \(status === "queued"\) return 1/);
});

test("subagent rows keep model and effective thinking in the existing metadata line", () => {
  assert.match(source, /const DEFAULT_SUBAGENT_PROFILE = "general-purpose"/);
  assert.match(source, /\[relation\.profile !== DEFAULT_SUBAGENT_PROFILE && relation\.profile, relation\.model\?\.id, relation\.thinkingLevel, time\]/);
  assert.match(source, /formatCompactRelativeTime\(session\.modified, locale\)/);
  assert.match(source, /title=\{secondaryTitle\}/);
});

test("running reads as the sidebar's gray breathing dot, never the unread blue", () => {
  assert.doesNotMatch(source, /var\(--accent\)/);
  assert.match(source, /return <LivePulseBeacon size=\{13\} \/>/);
  assert.match(source, /return "var\(--text-dim\)";/);
});
