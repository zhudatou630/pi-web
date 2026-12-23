import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const { withoutRepeatedDetails, withoutRepeatedToolDetails } = await jiti.import("./tool-result-display.ts");
const { toClientAgentEvent } = await jiti.import("./agent-event-wire.ts");
const { buildSessionContext } = await jiti.import("./session-reader.ts");

/** The details a tool result carries on every way to the browser. */
function deliveredDetails(toolName, result) {
  const message = { role: "toolResult", toolCallId: "call-1", toolName, isError: false, timestamp: 1, ...result };
  const base = { toolCallId: "call-1", toolName };
  return {
    update: toClientAgentEvent({ type: "tool_execution_update", ...base, partialResult: result }).partialResult.details,
    end: toClientAgentEvent({ type: "tool_execution_end", ...base, isError: false, result }).result.details,
    message: toClientAgentEvent({ type: "message_end", message }).message.details,
    history: buildSessionContext([
      { id: "e0", parentId: null, type: "message", timestamp: "2026-01-01T00:00:00.000Z", message },
    ], "e0").messages[0].details,
  };
}

test("repeated details stay off every path to the browser and in pi's own result", () => {
  const text = "line\n".repeat(1_000);
  const content = [{ type: "text", text }];
  for (const [toolName, details, expected] of [
    ["bash", { truncation: { content: text, truncated: true, totalLines: 2000 }, fullOutputPath: "/tmp/x" }, { truncation: { truncated: true, totalLines: 2000 }, fullOutputPath: "/tmp/x" }],
    ["read", { truncation: { content: "", truncated: true } }, { truncation: { truncated: true } }],
    ["edit", { patch: "+b", diff: "+1 b", firstChangedLine: 1 }, { patch: "+b", firstChangedLine: 1 }],
  ]) {
    const result = { content, details };
    const original = structuredClone(result);
    for (const [path, delivered] of Object.entries(deliveredDetails(toolName, result))) assert.deepEqual(delivered, expected, `${toolName} ${path}`);
    assert.deepEqual(result, original);
  }
});

test("details that repeat nothing are passed through as they are", () => {
  for (const [toolName, details] of [
    ["edit", { diff: "+1 x" }], ["edit", { diff: "+1 x", patch: "" }], ["edit", { patch: "+x" }],
    ["bash", { fullOutputPath: "/tmp/x" }], ["bash", { truncation: { truncated: true } }], ["bash", undefined],
    ["my_shell", { truncation: { content: "x" }, patch: "+x", diff: "+x" }],
  ]) {
    assert.strictEqual(withoutRepeatedDetails(toolName, details), details);
    const result = { content: [], details };
    assert.strictEqual(withoutRepeatedToolDetails(toolName, result), result);
  }
  assert.equal(withoutRepeatedToolDetails("bash", undefined), undefined);
});
