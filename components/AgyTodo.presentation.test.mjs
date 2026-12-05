import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const { AgyTodoChecklist, ToolCallBlock } = await jitiJsx.import("@/components/MessageView.tsx");
const { I18nProvider, useI18n } = await jitiJsx.import("@/hooks/useI18n.tsx");
const { readAgyTodoPlan } = await jitiJsx.import("@/lib/agy-todo.ts");

// Render the real process panel without loading the chat/session stack.
const source = ts.createSourceFile("ChatWindow.tsx", await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const panel = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "ProcessDetailsGroup");
const panelCode = ts.transpileModule(panel.getText(source), { compilerOptions: { jsx: ts.JsxEmit.React } }).outputText;
const ProcessDetailsGroup = new Function("React", "useState", "useLayoutEffect", "useRef", "AgyTodoChecklist", "LivePulseBeacon", `${panelCode}\nreturn ProcessDetailsGroup;`)(
  React, React.useState, React.useLayoutEffect, React.useRef, AgyTodoChecklist, () => null,
);

const todo = (...entries) => ({ type: "toolCall", toolCallId: "plan", toolName: "agy_todo", input: { entries } });
const old = { content: "Check scope", status: "done" };
const pending = { content: "Write notes", status: "pending" };
const current = { content: "Run tests", status: "in_progress" };
const mixed = todo(old, current, pending);
const done = todo(old, { ...current, status: "completed" });
const render = (element) => renderToStaticMarkup(React.createElement(I18nProvider, null, element));
const row = (block, props) => render(React.createElement(ToolCallBlock, { block, ...props }));
function Panel({ block, ...props }) {
  const { t } = useI18n();
  return React.createElement(ProcessDetailsGroup, { plan: readAgyTodoPlan(block), t, ...props });
}
const panelHtml = (block, props = { defaultExpanded: true }) => render(React.createElement(Panel, { block, ...props }));

test("live header replaces Thinking with the completed count and current step, open or not", () => {
  for (const defaultExpanded of [false, true]) {
    const html = panelHtml(mixed, { isStreaming: true, activeStepSummary: "Thinking", defaultExpanded });
    assert.match(html, /title="1\/3 · Run tests"[^>]*>1\/3 · Run tests<\/span>/);
  }
  const html = panelHtml(mixed, { isStreaming: true, activeStepSummary: "Thinking" });
  assert.doesNotMatch(html, /In progress ·|Thinking/);
  assert.match(panelHtml(todo(), { isStreaming: true }), /No steps in the latest plan/);
  assert.match(render(React.createElement(() => React.createElement(ProcessDetailsGroup, { isStreaming: true, t: useI18n().t }))), /Thinking/);
});

test("expanded live plan is a compact checklist with status marks, not a numbered card", () => {
  const html = panelHtml(todo(old, current, pending, { content: "Odd", status: "blocked" }));
  assert.match(html, /<ul class="agy-plan" aria-label="Plan">/);
  const mark = (label, shape) => new RegExp(`<span role="img" aria-label="${label}"><svg[^>]*aria-hidden="true">${shape}</svg></span>`);
  const check = "<polyline[^>]*></polyline>", ring = '<circle cx="5" cy="5" r="3.5"></circle>', dot = '<circle cx="5" cy="5" r="1.2"[^>]*></circle>';
  assert.match(html, /<li title="Check scope">/);
  assert.match(html, mark("Completed", check));
  assert.match(html, new RegExp(`<li title="Run tests" aria-current="step">${mark("In progress", ring + dot).source}`));
  assert.match(html, new RegExp(`<li title="Write notes">${mark("Pending", ring).source}<span>Write notes</span>`));
  assert.match(html, /<li title="Odd"><span><\/span><span>Odd<\/span><\/li>/);
  assert.doesNotMatch(html, /[✓◐○]/);
  assert.equal((html.match(/aria-current=/g) ?? []).length, 1);
  assert.doesNotMatch(html, /<ol|bg-bg-subtle|· Completed|\d+\/\d+ completed|<details|snapshots/i);
  // Without an in-progress item the first open one is current.
  assert.match(panelHtml(todo(old, pending)), new RegExp(`aria-current="step">${mark("Pending", ring + dot).source}`));
  assert.match(panelHtml(todo()), /class="agy-plan-empty">No steps in the latest plan/);
});

test("settled plan row is `Plan n/m completed` and expands to the same checklist", () => {
  const html = row(mixed);
  assert.match(html, /class="step-label">Plan<\/span>/);
  assert.match(html, /class="step-preview">1\/3 completed<\/span>/);
  assert.doesNotMatch(html, /agy_todo|Check scope|Run tests|Current/);
  assert.match(row(done), /2\/2 completed<\/span>/);
  assert.match(row(todo()), /0\/0 completed<\/span>/);
  const expanded = row(mixed, { defaultExpanded: true });
  assert.match(expanded, /<div class="step-body"><ul class="agy-plan"[\s\S]*Check scope[\s\S]*Run tests[\s\S]*Write notes/);
  assert.doesNotMatch(expanded, /entries|in_progress/);
});

test("failed, unrun, or unsupported tool calls do not get a plan summary", () => {
  const result = { role: "toolResult", toolCallId: mixed.toolCallId, isError: true, content: [{ type: "text", text: "Update failed" }] };
  const failed = row(mixed, { result, defaultExpanded: true });
  assert.match(failed, /class="is-error"[\s\S]*Update failed/);
  assert.match(failed, />agy_todo<\/span>/);
  for (const html of [failed, row(mixed, { notRun: true }), row(todo(null)), row({ ...mixed, rawInput: '{"entries":[' }), row({ ...mixed, toolName: "other" })]) {
    assert.doesNotMatch(html, /class="step-label">Plan<\/span>|\d+\/\d+ completed|agy-plan/);
  }
});
