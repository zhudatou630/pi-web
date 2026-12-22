import assert from "node:assert/strict";
import test from "node:test";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const { applyBashCommandEvent, BASH_STATUS_TYPE, collectToolResults, NO_BASH_COMMANDS, withBashCommands } = await jiti.import("./bash-status.ts");
const { getMessageGroupBoundaries } = await jiti.import("./message-display.ts");

const handBack = { role: "toolResult", toolCallId: "a", toolName: "bash", content: [{ type: "text", text: "Still running" }], durationMs: 60_000 };
const ending = { toolCallId: "a", text: "built", isError: false, durationMs: 90_000 };
const status = { role: "custom", customType: BASH_STATUS_TYPE, content: "", display: false, details: { ended: [ending] } };

test("a card shows the live command, then its ending, over the hand-back", () => {
  const text = (results) => results.get("a").content[0].text;
  let views = applyBashCommandEvent(NO_BASH_COMMANDS, { type: "bash_command", toolCallId: "a", state: "running", elapsedMs: 70_000, silentMs: 5_000, output: "step 1" }, 100_000);
  assert.deepEqual([views.get("a").startedAt, views.get("a").lastOutputAt], [30_000, 95_000]);
  assert.equal(text(withBashCommands(collectToolResults([handBack]), views)), "step 1");
  views = applyBashCommandEvent(views, { type: "bash_command", toolCallId: "a", state: "ended", ending }, 120_000);
  assert.equal(views.get("a").running, false);
  assert.equal(text(withBashCommands(collectToolResults([handBack]), views)), "built");
  const reloaded = collectToolResults([handBack, status]).get("a");
  assert.deepEqual([reloaded.content[0].text, reloaded.durationMs], ["built", 90_000]);
});

test("a command that ended inside its bash call leaves no live state", () => {
  const running = applyBashCommandEvent(NO_BASH_COMMANDS, { type: "bash_command", toolCallId: "a", state: "running", elapsedMs: 0, silentMs: 0 }, 0);
  assert.equal(applyBashCommandEvent(running, { type: "bash_command", toolCallId: "a", state: "ended" }, 1).size, 0);
});

test("waiting replies stay in the turn that started the command", () => {
  const say = { role: "assistant", content: [], stopReason: "stop" };
  assert.deepEqual([...getMessageGroupBoundaries([{ role: "user" }, say, status, say]).keys()], [0]);
});
