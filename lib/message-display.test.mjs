import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseCompactionSummary } from "./compaction-summary.ts";
import { makeJiti, makeTempDir } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// message-display
const {
  formatMessageCost, partitionAssistantMessage, PROCESS_TEXT_PROMOTE_MIN_CHARS, splitThinkingPieces, THINKING_PIECE_CHARS: size,
  getThinkingPreview, splitFinalAssistantBlocks, hasTrailingFinalAnswer, getDisplayableAssistantBlocks,
  getAssistantErrorMessage, isAssistantTruncated, isMessageGroupAnchor, isMessageGroupBoundary,
  isSubagentNotificationMessage, isHiddenCustomMessage, getMessageGroupBoundaries, isAbortedAssistantError,
} = await jiti.import("./message-display.ts");

function assistant(content) { return { role: "assistant", provider: "test", model: "test-model", content }; }

test("a promoted step keeps its text and a split answer keeps the reply's usage", () => {
  const thinking = { type: "thinking", thinking: "plan" };
  const toolCall = { type: "toolCall", toolCallId: "call-1", toolName: "read", input: {} };
  const priced = (content, total, stopReason) => ({ ...assistant(content), usage: { cost: { total } }, stopReason });
  const promotedText = { type: "text", text: "a".repeat(PROCESS_TEXT_PROMOTE_MIN_CHARS + 1) };
  const step = priced([promotedText, toolCall], 0.0012, "toolUse");
  const answer = priced([thinking, { type: "text", text: "done" }], 0.0023, "stop");
  assert.deepEqual(partitionAssistantMessage(step).answerMessage.content, [promotedText]);
  for (const isStreaming of [false, true]) {
    const parts = partitionAssistantMessage(answer, { isStreaming });
    assert.equal(parts.processMessage.usage, undefined);
    assert.equal(parts.answerMessage.usage.cost.total, 0.0023);
  }

  assert.equal(formatMessageCost(0.01), "$0.01");
});

test("thinking pieces preserve all original characters, blank lines and CRLF", () => {
  for (const text of ["", "short\ntext", "x".repeat(size), `${"x".repeat(size)}\n`,
    `${"a".repeat(size)}\n\n\r\n${"b".repeat(size)}\r\nend`,
    "line\r\n\r\n".repeat(10_000), "一段思考💡\n".repeat(10_000), "x".repeat(100_000)]) {
    const pieces = splitThinkingPieces(text);
    assert.equal(pieces.join(""), text);
    assert.ok(pieces.every((piece) => piece.length <= 2 * size));
    assert.ok(pieces.slice(0, -1).every((piece) => piece.length >= size - 1));
  }
});

test("thinking pieces prefer the first newline past 8K and hard cut at 16K", () => {
  const line = "x".repeat(size + 7) + "\n";
  assert.deepEqual(splitThinkingPieces(line + "rest"), [line, "rest"]);
  const hard = "x".repeat(2 * size);
  assert.deepEqual(splitThinkingPieces(hard + "rest"), [hard, "rest"]);
  assert.deepEqual(splitThinkingPieces(hard + "\nrest"), [hard, "\nrest"]);
});

test("thinking hard cuts never separate surrogate pairs or CRLF", () => {
  for (const separator of ["💡", "\r\n"]) {
    const prefix = "x".repeat(2 * size - 1);
    const text = prefix + separator + "end";
    assert.deepEqual(splitThinkingPieces(text), [prefix, separator + "end"]);
  }
});

test("only the last thinking piece can change as text streams, including one code unit at a time", () => {
  const text = `${"x".repeat(2 * size - 1)}💡\r\n${"\n".repeat(size)}\n${"中".repeat(size)}\n${"a".repeat(3 * size)}`;
  for (const step of [1, 127, 12_000]) {
    let previous = [""];
    for (let end = 0; end < text.length + step; end += step) {
      const prefix = text.slice(0, end);
      const pieces = splitThinkingPieces(prefix);
      assert.equal(pieces.join(""), prefix);
      assert.deepEqual(pieces.slice(0, previous.length - 1), previous.slice(0, -1));
      previous = pieces;
    }
  }
});

test("bounds thinking previews to the first nonblank line without splitting Unicode characters", () => {
  assert.equal(getThinkingPreview(" \r\n **First line** \r\nSecond line"), "**First line**");
  assert.equal(getThinkingPreview("First\rSecond"), "First");
  // A provider wrote terminal styling into its reasoning (pi stores it as is).
  assert.equal(getThinkingPreview("\x1b[38;5;5mThinking:\x1b[39m \x1b[2mplan\x1b[22m\nmore"), "Thinking: plan");
  assert.equal(getThinkingPreview(" \n\t"), "");
  assert.equal(getThinkingPreview("\u{1F4A1}".repeat(300)), "\u{1F4A1}".repeat(240));
});

const say = (text) => ({ type: "text", text });
const think = (thinking, extra) => ({ type: "thinking", thinking, ...extra });
const call = (toolName) => ({ type: "toolCall", toolCallId: "call-1", toolName, input: {} });
const types = (blocks) => blocks.map((block) => block.type);
const promoteLength = PROCESS_TEXT_PROMOTE_MIN_CHARS;
const longStep = "A".repeat(promoteLength) + "X";
const reasoning = think("work through it");
const finalAnswer = say("Final answer");
const bashCall = call("bash");
const editCall = call("edit");

for (const [name, content, processTypes, answerTypes, options = {}] of [
  ["splits trailing final text and image from process", [reasoning, bashCall, finalAnswer,
    { type: "image", source: { type: "url", url: "https://example.com/final.png" } }], ["thinking", "toolCall"], ["text", "image"]],
  ["keeps pre-tool text in process", [say("I will inspect the repo first."), bashCall, finalAnswer], ["text", "toolCall"], ["text"],
    { answerText: ["Final answer"] }],
  ["does not expose text before a trailing tool call", [reasoning, say("I need to call a tool."), bashCall], ["thinking", "text", "toolCall"], []],
  ["promotes long pre-tool text", [reasoning, say(longStep), editCall, say("Saved.")], ["thinking", "toolCall"], ["text", "text"],
    { answerText: [longStep, "Saved."], trailing: true }],
  ["promoted text is not a trailing final answer", [reasoning, say(longStep), editCall], null, ["text"],
    { answerText: [longStep], trailing: false }],
  ["text at the promotion threshold stays in process", [say("B".repeat(promoteLength)), bashCall], null, [],
    { leadingProcessText: "B".repeat(promoteLength) }],
  ["drops completed empty thinking", [think(""), finalAnswer], [], ["text"], { visible: ["text"] }],
  ["completed trailing empty text is not a final answer", [bashCall, say("")], ["toolCall"], [], { visible: ["toolCall"] }],
  ["keeps empty thinking while streaming", [think(""), say("Partial answer")], ["thinking"], ["text"], { isStreaming: true }],
  ["keeps deferred historical thinking", [think("", { deferred: true }), finalAnswer], null, null, { visible: ["thinking", "text"] }],
]) {
  test(name, () => {
    const message = assistant(content);
    const { visible, isStreaming = false, answerText, trailing, leadingProcessText } = options;
    if (visible) assert.deepEqual(types(getDisplayableAssistantBlocks(message, { isStreaming })), visible);
    if (!answerTypes) return;
    const { processBlocks, answerBlocks } = splitFinalAssistantBlocks(message, { isStreaming });
    if (processTypes) assert.deepEqual(types(processBlocks), processTypes);
    assert.deepEqual(types(answerBlocks), answerTypes);
    if (answerText) assert.deepEqual(answerBlocks.map((part) => part.text), answerText);
    if (trailing !== undefined) assert.equal(hasTrailingFinalAnswer(message), trailing);
    if (leadingProcessText !== undefined) assert.equal(processBlocks[0].text, leadingProcessText);
  });
}

test("keeps ask_user and its preceding text in the answer, including during streaming", () => {
  const text = { type: "text", text: "Please clarify." };
  const question = { type: "toolCall", toolCallId: "q", toolName: "ask_user", input: {} };
  const bash = { type: "toolCall", toolCallId: "b", toolName: "bash", input: { command: "pwd" } };
  for (const isStreaming of [false, true]) {
    for (const prefix of [[], [bash]]) {
      const message = { role: "assistant", content: [...prefix, text, question] };
      const parts = partitionAssistantMessage(message, { isStreaming });
      assert.deepEqual(parts.answerMessage.content, [text, question]);
      assert.deepEqual(parts.processMessage?.content ?? [], prefix);
      assert.equal(hasTrailingFinalAnswer(message, { isStreaming }), true);
    }
    const parts = partitionAssistantMessage({ role: "assistant", content: [question] }, { isStreaming });
    assert.deepEqual(parts.answerMessage.content, [question]);
    assert.equal(parts.processMessage, null);
  }
});

test("keeps recovered provider errors on the process side", () => {
  const longText = `${"A".repeat(PROCESS_TEXT_PROMOTE_MIN_CHARS)}X`;

  const errorOnly = partitionAssistantMessage({
    ...assistant([]),
    stopReason: "error",
    errorMessage: "server_error: Our servers are currently overloaded.",
  });
  assert.equal(errorOnly.answerMessage, null);
  assert.equal(errorOnly.processMessage?.errorMessage, "server_error: Our servers are currently overloaded.");
  assert.equal(errorOnly.processMessage?.stopReason, "error");

  const promoted = partitionAssistantMessage({
    ...assistant([
      { type: "text", text: longText },
      { type: "toolCall", toolCallId: "call-1", toolName: "bash", input: {} },
    ]),
    stopReason: "error",
    errorMessage: "OpenAI API error (502)",
  });
  assert.equal(promoted.answerMessage?.errorMessage, undefined);
  assert.equal(promoted.answerMessage?.content[0].text, longText);
  assert.equal(promoted.processMessage?.errorMessage, "OpenAI API error (502)");

  const trailing = partitionAssistantMessage({
    ...assistant([
      { type: "toolCall", toolCallId: "call-1", toolName: "bash", input: {} },
      { type: "text", text: "Done." },
    ]),
    stopReason: "error",
    errorMessage: "Codex error",
  });
  assert.equal(trailing.answerMessage?.errorMessage, "Codex error");
  assert.equal(trailing.processMessage?.errorMessage, undefined);
  assert.equal(trailing.processMessage?.stopReason, "stop");
});

test("drops whitespace text while streaming, like the settled message", () => {
  // Gemini ends tool-call turns with an empty text part; a streamed-only row bounced the scroll.
  for (const text of ["", "\n "]) {
    const message = assistant([
      { type: "toolCall", toolCallId: "call-1", toolName: "bash", input: {} },
      { type: "text", text },
    ]);
    const live = partitionAssistantMessage(message, { isStreaming: true });
    assert.deepEqual(live.processMessage?.content.map((block) => block.type), ["toolCall"]);
    assert.equal(live.answerMessage, null);
  }
});

test("returns completed provider errors even when the message has no content", () => {
  const message = { ...assistant([]), stopReason: "error", errorMessage: "OpenAI API error (403): request forbidden" };
  assert.equal( getAssistantErrorMessage(message), "OpenAI API error (403): request forbidden");
  assert.equal(getAssistantErrorMessage(message, { isStreaming: true }), null);
});

test("falls back when a provider error has no message", () => {
  assert.equal( getAssistantErrorMessage({ ...assistant([]), stopReason: "error" }), "Unknown provider error");
  assert.equal( getAssistantErrorMessage({ ...assistant([]), stopReason: "stop" }), null);
});

test("flags a response cut off by the output limit, and only once it settles", () => {
  const truncated = { ...assistant([{ type: "text", text: "partial answer" }]), stopReason: "length" };
  assert.equal(isAssistantTruncated(truncated), true);
  // Still streaming: the stop reason is not final yet, so no notice.
  assert.equal(isAssistantTruncated(truncated, { isStreaming: true }), false);
  assert.equal(isAssistantTruncated({ ...assistant([]), stopReason: "stop" }), false);
  assert.equal(isAssistantTruncated({ ...assistant([]), stopReason: "error" }), false);

  // A truncated turn still exposes its partial text as the answer, so the
  // notice renders next to real content instead of replacing it.
  const parts = partitionAssistantMessage(truncated);
  assert.equal(parts.answerMessage?.content[0].text, "partial answer");
});

test("treats compaction summaries as turn anchors", () => {
  assert.equal(isMessageGroupAnchor({ role: "user", content: "prompt" }), true);
  assert.equal(isMessageGroupAnchor({ role: "custom", customType: "compaction", content: "summary", display: true }), true);
  const notification = { role: "custom", customType: "pi-web:subagent-notification", content: "results", display: true };
  assert.equal(isSubagentNotificationMessage(notification), true);
  assert.equal(isMessageGroupAnchor(notification), false);
  assert.equal(isMessageGroupBoundary(notification), true);
  assert.equal(isMessageGroupBoundary({ role: "custom", customType: "extension" }), false);
  assert.equal(isMessageGroupAnchor(assistant([])), false);
});

test("hides custom messages without display; fixed boundaries still require display (#1043)", () => {
  const custom = (customType, display) => ({ role: "custom", customType, content: "payload", display });

  assert.equal(isHiddenCustomMessage(custom("extension_debug", false)), true);
  assert.equal(isHiddenCustomMessage({ role: "custom", customType: "legacy", content: "" }), true);
  assert.equal(isHiddenCustomMessage(custom("pi-image-result", true)), false);
  assert.equal(isHiddenCustomMessage({ role: "user", content: "prompt" }), false);
  assert.equal(isMessageGroupBoundary(custom("pi-web:subagent-notification", false)), false);
  assert.equal(isMessageGroupBoundary(custom("subagent-notification", false)), false);
  assert.equal(isMessageGroupAnchor(custom("compaction", false)), false);
  // @tintinweb/pi-subagents' bare completion notice starts a turn like pi-web's own.
  assert.equal(isMessageGroupBoundary(custom("subagent-notification", true)), true);
  assert.equal(isMessageGroupAnchor(custom("subagent-notification", true)), false);
});

const prompt = { role: "user", content: "Start a job", timestamp: 0 };
const endedReply = (stopReason = "stop") => ({
  ...assistant([{ type: "text", text: "Started the job, ending this turn." }]),
  stopReason, timestamp: 1000, completedAt: 2000,
});
const completion = { role: "custom", customType: "pi-background-bash:completion", display: true, timestamp: 3000 };
const wakeup = { role: "custom", customType: "pi-background-bash:wakeup", display: false, timestamp: 3_603_000 };
const jobReply = { ...endedReply(), content: [{ type: "text", text: "The job finished." }], timestamp: 3_604_000, completedAt: 3_605_000 };

test("extension completion anchors a separate run, timed from the hidden trigger rather than idle time", () => {
  const messages = [prompt, endedReply(), completion, wakeup, jobReply];
  const boundaries = getMessageGroupBoundaries(messages);
  assert.deepEqual([...boundaries], [
    [0, { anchor: true, startedAt: 0 }],
    [2, { anchor: true, startedAt: wakeup.timestamp }],
  ]);
  assert.equal((jobReply.completedAt - boundaries.get(2).startedAt) / 1000, 2);
  // Old answer and completion belong to different groups; no promotion/fold is needed to rescue either.
  assert.deepEqual(messages.slice(0, 2).map((message) => message.role), ["user", "assistant"]);
});

test("in-run subagent reports stay in Steps, even after a stop message or at the live tail", () => {
  const ready = { ...completion, customType: "pi-web:subagent-notification", details: { delivery: "steer" } };
  const messages = [prompt, endedReply(), ready, ready];
  assert.deepEqual([...getMessageGroupBoundaries(messages, { openTail: true }).keys()], [0]);
  assert.deepEqual([...getMessageGroupBoundaries([...messages, jobReply]).keys()], [0]);
  const idle = { ...ready, details: { delivery: "followUp" } };
  assert.deepEqual([...getMessageGroupBoundaries([...messages, idle, jobReply]).keys()], [0, 4]);
});

test("visible-only and hidden-only extension wakeups split after stop and aborted", () => {
  for (const stopReason of ["stop", "aborted"]) {
    for (const custom of [completion, wakeup, { ...wakeup, display: undefined }]) {
      const boundaries = getMessageGroupBoundaries([prompt, endedReply(stopReason), custom, jobReply]);
      assert.deepEqual(boundaries.get(2), { anchor: !isHiddenCustomMessage(custom), startedAt: custom.timestamp });
      assert.equal(boundaries.size, 2);
    }
  }
});

test("length, error and tool-use continuations do not split, including streaming tails", () => {
  for (const stopReason of ["length", "error", "toolUse"]) {
    for (const tail of [[], [jobReply]]) {
      assert.deepEqual([...getMessageGroupBoundaries(
        [prompt, endedReply(stopReason), completion, wakeup, ...tail], { openTail: true },
      ).keys()], [0]);
    }
  }
  const missingReason = { ...endedReply(), stopReason: undefined };
  assert.deepEqual([...getMessageGroupBoundaries([prompt, missingReason, completion, jobReply]).keys()], [0]);
});

test("the last visible custom anchors even with shell cards on either side; the last custom times the run", () => {
  const shell = { role: "bashExecution", command: "pwd", output: "/tmp", timestamp: 4000 };
  for (const stretch of [
    [shell, completion, wakeup], [completion, shell, wakeup], [completion, wakeup, shell],
    [completion, shell, { ...completion, customType: "latest" }, wakeup],
    [shell, wakeup], [wakeup, shell],
  ]) {
    const messages = [prompt, endedReply(), ...stretch, jobReply];
    const boundaries = getMessageGroupBoundaries(messages);
    const visibleIndex = stretch.findLastIndex((message) => message.display);
    const customIndex = stretch.findLastIndex((message) => message.role === "custom");
    const expectedIndex = 2 + (visibleIndex >= 0 ? visibleIndex : customIndex);
    assert.equal(boundaries.size, 2);
    assert.deepEqual(boundaries.get(expectedIndex), { anchor: stretch.some((message) => message.display), startedAt: wakeup.timestamp });
  }
  assert.deepEqual([...getMessageGroupBoundaries([prompt, endedReply(), shell, jobReply]).keys()], [0]);
});

test("only a running agent opens a trailing extension stretch, not an idle notice", () => {
  const messages = [prompt, endedReply(), completion, wakeup];
  assert.deepEqual([...getMessageGroupBoundaries(messages).keys()], [0]);
  assert.deepEqual([...getMessageGroupBoundaries(messages, { openTail: true }).keys()], [0, 2]);
  assert.deepEqual([...getMessageGroupBoundaries([prompt, completion, wakeup], { openTail: true }).keys()], [0]);
  assert.equal(getMessageGroupBoundaries([]).size, 0);
});

test("fixed user, compaction and subagent boundaries keep their existing anchor semantics", () => {
  for (const boundary of [prompt, { ...completion, customType: "compaction" },
    { ...completion, customType: "pi-web:subagent-notification" },
    { ...completion, customType: "subagent-notification" }]) {
    const messages = [prompt, endedReply(), completion, boundary, wakeup, jobReply];
    const boundaries = getMessageGroupBoundaries(messages);
    assert.deepEqual([...boundaries.keys()], [0, 3]);
    assert.equal(boundaries.get(3).anchor, boundary.role === "user" || boundary.customType === "compaction");
  }
  assert.deepEqual([...getMessageGroupBoundaries([prompt, endedReply(), completion, prompt, jobReply]).keys()], [0, 3]);
  assert.deepEqual([...getMessageGroupBoundaries([prompt, endedReply(), completion, { role: "toolResult" }, jobReply]).keys()], [0]);
});

test("an abort recorded as a provider error is told apart from a real failure", () => {
  const failed = (errorMessage) => ({ ...assistant([]), stopReason: "error", errorMessage });
  assert.equal(isAbortedAssistantError(failed("This operation was aborted")), true);
  assert.equal(isAbortedAssistantError(failed("Request was aborted.")), true);
  assert.equal(isAbortedAssistantError(failed("The operation was aborted due to timeout")), false);
  assert.equal(isAbortedAssistantError(failed("429 rate limit exceeded")), false);
  assert.equal(isAbortedAssistantError({ ...assistant([]), stopReason: "aborted", errorMessage: "This operation was aborted" }), false);
});

// message-keys
const { carryMessageKeys, messageRenderKeys } = await jiti.import("./message-keys.ts");
const { mergeLoadedHistory } = await jiti.import("./chat-history-merge.ts");
const user = (content, timestamp = 1) => ({ role: "user", content, timestamp });
const messageKeysAssistant = (timestamp, content = [{ type: "text", text: "answer" }]) => ({ role: "assistant", timestamp, content });
const history = (messages, entryIds = [], aliases = new Map()) => ({ messages, entryIds, aliases });
const keys = (state) => messageRenderKeys(state.entryIds, state.messages.length, state.aliases);
const replace = (previous, next, adoptLive = true) => ({ ...next, aliases: carryMessageKeys(previous, next, adoptLive) });

test("the first run and subsequent runs keep prompt and response keys when ids arrive", () => {
  let live = history([user("hello"), messageKeysAssistant(2)]);
  let saved = replace(live, history([user("hello", 100), messageKeysAssistant(2)], ["u1", "a1"]));
  assert.deepEqual(keys(saved), keys(live));
  live = { ...saved, messages: [...saved.messages, user("next"), messageKeysAssistant(3)] };
  saved = replace(live, history(live.messages, ["u1", "a1", "u2", "a2"]));
  assert.deepEqual(keys(saved), keys(live));
  assert.equal(new Set(keys(saved)).size, 4);
  assert.deepEqual(keys(replace(saved, saved)), keys(saved));
});

test("identical prompts are matched by consecutive position, not a text search", () => {
  const messages = [user("repeat"), messageKeysAssistant(1), user("repeat"), messageKeysAssistant(2), user("repeat"), messageKeysAssistant(3)];
  const live = history(messages, ["u1", "a1"]);
  const saved = replace(live, history(messages, ["u1", "a1", "u2", "a2", "u3", "a3"]));
  assert.deepEqual(keys(saved), keys(live));
  assert.equal(new Set(keys(saved)).size, messages.length);
  const mismatch = replace(live, history([messages[0], messages[1], user("different"), ...messages.slice(3)], saved.entryIds));
  assert.deepEqual(keys(mismatch), saved.entryIds);
});

test("prompt attachments and custom content must agree, not only role or custom type", () => {
  const image = (data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  const prompt = (data) => user([{ type: "text", text: "look" }, image(data)]);
  const custom = (content) => ({ role: "custom", customType: "notice", content, timestamp: 4 });
  const live = history([prompt("AAA"), custom("original")]);
  const saved = replace(live, history([prompt("AAA"), custom("original")], ["u", "c"]));
  assert.deepEqual(keys(saved), keys(live));
  assert.equal(replace(live, history([prompt("BBB"), custom("original")], ["u", "c"])).aliases.size, 0);
  assert.equal(replace(live, history([prompt("AAA"), custom("other")], ["u", "c"])).aliases.size, 1);
});

test("delivered prompt images keep their keys when the reader replaces bytes with lazy URLs", () => {
  const prompt = user([{ type: "text", text: "look" }, { type: "image", source: { type: "base64", data: "AAA", media_type: "image/png" } }], 7);
  const lazy = { ...prompt, content: [prompt.content[0], { type: "image", source: { type: "url", url: "/api/sessions/session/entries/u/tool-result-image?blockIndex=1", media_type: "image/png" } }] };
  const live = history([prompt]);
  assert.deepEqual(keys(replace(live, history([lazy], ["u"]))), keys(live));
  assert.equal(replace(live, history([{ ...lazy, timestamp: 8 }], ["u"])).aliases.size, 0);
  assert.equal(replace(live, history([lazy], ["other-u"])).aliases.size, 0);
  assert.equal(replace(live, history([lazy], ["u"]), false).aliases.size, 0);
});

test("a mismatch stops key transfer even if later messages match; missing timestamps are not identities", () => {
  const live = history([user("go"), messageKeysAssistant(2), messageKeysAssistant(3)]);
  const next = history([user("go"), messageKeysAssistant(99), messageKeysAssistant(3)], ["u", "a", "b"]);
  assert.deepEqual([...carryMessageKeys(live, next).keys()], ["u"]);
  assert.equal(carryMessageKeys(history([messageKeysAssistant(undefined)]), history([messageKeysAssistant(undefined)], ["a"])).size, 0);
  assert.equal(carryMessageKeys(history([messageKeysAssistant(1)]), history([user("go", 1)], ["u"])).size, 0);
});

test("prepending pages preserves live offsets and already adopted aliases", () => {
  const original = history([user("anchor"), user("go"), messageKeysAssistant(2)], ["anchor"]);
  const paged = history([user("older"), ...original.messages], ["older", ...original.entryIds]);
  assert.deepEqual(keys(paged).slice(1), keys(original));
  const saved = replace(paged, history(paged.messages, ["older", "anchor", "u", "a"]));
  assert.deepEqual(keys(saved), keys(paged));
  const next = history([user("oldest"), ...saved.messages], ["oldest", ...saved.entryIds]);
  assert.deepEqual(keys(replace(saved, next, false)).slice(1), keys(saved));
});

test("tail refresh carries keys AFTER merging already loaded older history", () => {
  const previous = { ...history([user("old"), user("anchor"), user("go"), messageKeysAssistant(2)], ["old", "anchor"]), oldestEntryId: "old", hasMore: true };
  const incoming = { ...history(previous.messages.slice(1), ["anchor", "u", "a"]), oldestEntryId: "anchor", hasMore: true };
  const merged = mergeLoadedHistory(previous, incoming);
  assert.deepEqual(merged.entryIds, ["old", "anchor", "u", "a"]);
  assert.deepEqual(keys(replace(previous, merged)), keys(previous));
});

test("branch replacement never adopts a sibling's identical prompt or response", () => {
  const messages = [user("common"), user("repeat"), messageKeysAssistant(2)];
  const live = history(messages, ["common"]);
  const sibling = history(messages, ["common", "other-u", "other-a"]);
  assert.deepEqual(keys(replace(live, sibling, false)), sibling.entryIds);

  const saved = replace(live, history(messages, ["common", "u", "a"]));
  const switched = replace(saved, sibling, false);
  assert.equal(switched.aliases.size, 0);
  assert.deepEqual(keys(switched), sibling.entryIds);
  assert.deepEqual(keys(replace(switched, saved, false)), saved.entryIds);
});

test("shared entries retain aliases during branch navigation, while sibling aliases are removed", () => {
  const live = history([user("common"), messageKeysAssistant(2)]);
  const saved = replace(live, history(live.messages, ["common", "a"]));
  const sibling = replace(saved, history([live.messages[0], messageKeysAssistant(3)], ["common", "b"]), false);
  assert.equal(keys(sibling)[0], keys(saved)[0]);
  assert.equal(keys(sibling)[1], "b");
  assert.equal(sibling.aliases.has("a"), false);
});

test("missing anchors fall back to entry ids instead of attaching state to the wrong tail", () => {
  const live = history([user("anchor"), user("repeat"), messageKeysAssistant(2)], ["anchor"]);
  const tail = history(live.messages.slice(1), ["u", "a"]);
  assert.deepEqual(keys(replace(live, tail)), tail.entryIds);
  const firstRun = history([user("repeat"), messageKeysAssistant(2)]);
  assert.deepEqual(keys(replace(firstRun, { ...tail, messages: [user("repeat"), messageKeysAssistant(2)], hasMore: true })), tail.entryIds);
});

test("split process and answer views keep distinct keys derived from the same stable message key", () => {
  const message = messageKeysAssistant(2, [{ type: "thinking", thinking: "plan" }, { type: "text", text: "answer" }]);
  const live = history([user("go"), message]);
  const saved = replace(live, history(live.messages, ["u", "a"]));
  const viewKeys = (state) => {
    const { processMessage, answerMessage } = partitionAssistantMessage(state.messages[1]);
    const key = keys(state)[1];
    return [processMessage && `process-${key}`, answerMessage && `message-${key}`];
  };
  assert.deepEqual(viewKeys(saved), viewKeys(live));
  assert.equal(new Set(viewKeys(saved)).size, 2);
});

// ansi
const { stripAnsi, normalizeCustomPanelLines } = await import("./ansi.ts");

test("OSC hyperlinks leave only visible text with BEL or non-greedy ST terminators", () => {
  for (const end of ["\x07", "\x1b\\"]) {
    const link = `\x1b]8;;https://example.com${end}label\x1b]8;;${end}`;
    assert.equal(stripAnsi(`before ${link} middle ${link} after`), "before label middle label after");
    assert.deepEqual(normalizeCustomPanelLines([`│ ${link} │`]), [link]);
    assert.equal(stripAnsi(`\x1b]0;title${end}body\x1b[31mred\x1b[0m`), "bodyred");
  }
});

test("strips ANSI escape sequences", () => {
  assert.equal(stripAnsi("\x1b[31mred\x1b[0m plain"), "red plain");
  assert.equal(stripAnsi("\x1b[?25l\x1b[2Kowner/repo@skill  12 installs\x1b[?25h"), "owner/repo@skill  12 installs");
  assert.equal(stripAnsi("answer\x1b_pi:c\x07"), "answer");
});

test("normalizes boxed custom panel lines while preserving ANSI codes", () => {
  const lines = ["┌──────┐", "│ \x1b[32mOK\x1b[0m   │", "└──────┘"];
  const normalized = normalizeCustomPanelLines(lines);
  assert.equal(normalized.length, 1);
  assert.equal(stripAnsi(normalized[0]), "OK");
  assert.match(normalized[0], /\x1b\[32m/);
});

test("pi fake cursors disappear in plain text, boxed panels and the empty fallback", () => {
  const text = "> \x1b_pi:c\x07\x1b_pi:fc\x07中\x1b_pi:/fc\x07";
  assert.equal(stripAnsi(text), "> 中");
  assert.deepEqual(normalizeCustomPanelLines(["┌──────┐", `│ ${text} │`, "└──────┘"]), ["> 中"]);
  assert.deepEqual(normalizeCustomPanelLines(["\x1b_pi:fc\x07 \x1b_pi:/fc\x07"]), [" "]);
  for (const newline of ["\n", "\r\n", "\r"]) {
    assert.ok(stripAnsi(`cut\x1b_pi:fc${newline}body\x07 end`).includes("body"));
  }
  assert.equal(stripAnsi("a\x1b_pi:fc\x1b\\b"), "ab");
});

test("removes pi-tui cursor markers from custom panel output", () => {
  assert.deepEqual(normalizeCustomPanelLines(["> value\x1b_pi:c\x07"]), ["> value"]);
});

// bash-output
const { resolveBashOutputPath, readUtf8FileWithinLimit } = await import("./bash-output.ts");

test("accepts only pi bash logs directly inside the configured temp directory", () => {
  const tempRoot = join(tmpdir(), "pi-web-output-tests");
  const expected = resolve(tempRoot, "pi-bash-ab12.log");
  assert.equal(resolveBashOutputPath(join(tempRoot, "pi-bash-ab12.log"), tempRoot), expected);
  assert.equal(resolveBashOutputPath(join(tempRoot, "..", "pi-bash-ab12.log"), tempRoot), null);
  assert.equal(resolveBashOutputPath(join(tempRoot, "pi-bash-ab12.log.bak"), tempRoot), null);
  assert.equal(resolveBashOutputPath(join(`${tempRoot}-other`, "pi-bash-ab12.log"), tempRoot), null);
});

test("reads small output and rejects oversized inline output before buffering it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-bash-output-"));
  const filePath = join(dir, "pi-bash-ab12.log");
  try {
    await writeFile(filePath, "shell output", "utf8");
    assert.deepEqual(await readUtf8FileWithinLimit(filePath, 32), { tooLarge: false, content: "shell output", size: 12, });
    assert.deepEqual(await readUtf8FileWithinLimit(filePath, 4), { tooLarge: true, size: 12, });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects symbolic links when opening bash output", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-bash-output-link-"));
  const targetPath = join(dir, "target.log");
  const linkPath = join(dir, "pi-bash-link.log");
  try {
    await writeFile(targetPath, "not authorized through a link", "utf8");
    try {
      await symlink(targetPath, linkPath);
    } catch (error) {
      if (error?.code === "EPERM") {
        t.skip("Creating symbolic links requires additional privileges on this platform");
        return;
      }
      throw error;
    }
    await assert.rejects(() => readUtf8FileWithinLimit(linkPath));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// compaction-summary
test("separates pi file metadata tags from the visible compaction summary", () => {
  const parsed = parseCompactionSummary(`## Goal
Keep the important user intent.

<read-files>
/tmp/a.ts
/tmp/b.ts
</read-files>

<modified-files>
/tmp/changed.ts
</modified-files>`);
  assert.equal(parsed.body, "## Goal\nKeep the important user intent.");
  assert.deepEqual(parsed.readFiles, ["/tmp/a.ts", "/tmp/b.ts"]);
  assert.deepEqual(parsed.modifiedFiles, ["/tmp/changed.ts"]);
});

test("leaves normal summaries unchanged", () => {
  const summary = "## Goal\nNo file metadata here.";
  assert.deepEqual(parseCompactionSummary(summary), { body: summary, readFiles: [], modifiedFiles: [], });
});

test("keeps file-like tags that are part of the summary body", () => {
  const summary = `## Critical Context
The user asked what this compact metadata means: <read-files>example</read-files>.

More summary text after the mention.`;
  assert.deepEqual(parseCompactionSummary(summary), { body: summary, readFiles: [], modifiedFiles: [], });
});

// normalize
const { normalizeStreamingToolCalls, normalizeToolCalls, projectMessageForBrowser } = await jiti.import("./normalize.ts");

test("browser projection strips only assistant block signatures without mutating source data", () => {
  const signatures = { thinkingSignature: "thinking-secret", textSignature: "text-secret", thoughtSignature: "tool-secret" };
  const args = { ...signatures, nested: { ...signatures } };
  const message = normalizeAssistant({ type: "text", text: "answer", ...signatures });
  message.content.push(
    { type: "thinking", thinking: "", ...signatures },
    { type: "toolCall", id: "call", name: "test", arguments: args, ...signatures },
    { type: "toolCall", toolCallId: "normalized", toolName: "test", input: args, ...signatures },
  );
  message.thinkingSignature = "message-level data";
  const original = structuredClone(message);
  for (const block of message.content) Object.freeze(block);
  Object.freeze(message.content);
  Object.freeze(message);

  const projected = projectMessageForBrowser(message);
  assert.notStrictEqual(projected, message);
  assert.notStrictEqual(projected.content, message.content);
  for (let i = 0; i < projected.content.length; i++) {
    assert.notStrictEqual(projected.content[i], message.content[i]);
    for (const field of Object.keys(signatures)) assert.equal(Object.hasOwn(projected.content[i], field), false);
  }
  assert.strictEqual(projected.content[2].arguments, args);
  assert.strictEqual(projected.content[3].input, args);
  assert.equal(projected.thinkingSignature, "message-level data");
  assert.deepEqual(message, original);
  assert.strictEqual(projectMessageForBrowser(projected), projected);
});

test("browser projection preserves non-assistant and malformed messages", () => {
  for (const message of [null, undefined, "text", [], {},
    { role: "assistant", content: "legacy" },
    { role: "assistant", content: [null, "text", {}, { type: "text", text: "ok" }] },
    ...["user", "toolResult", "custom", "system"].map((role) => ({
      role, content: [{ type: "text", textSignature: "keep" }],
    })),
  ]) assert.strictEqual(projectMessageForBrowser(message), message);
});

function normalizeAssistant(block) {
  return { role: "assistant", provider: "anthropic", model: "claude-test", content: [block] };
}

test("keeps the snapshot's raw input only for an in-flight snapshot", () => {
  const message = normalizeAssistant({
    type: "toolCall",
    id: "call-1",
    name: "write",
    arguments: { path: "/tmp/file" },
    rawInput: '{"path":"/tmp/file","content":"hel',
  });
  assert.deepEqual(normalizeStreamingToolCalls(message).content[0], {
    type: "toolCall",
    toolCallId: "call-1",
    toolName: "write",
    input: { path: "/tmp/file" },
    rawInput: '{"path":"/tmp/file","content":"hel',
  });
  assert.deepEqual(normalizeToolCalls(message).content[0], {
    type: "toolCall",
    toolCallId: "call-1",
    toolName: "write",
    input: { path: "/tmp/file" },
  });
});

test("removes a client raw buffer when normalizing a completed message", () => {
  const message = normalizeAssistant({
    type: "toolCall",
    toolCallId: "call-2",
    toolName: "write",
    input: { path: "/tmp/file", content: "complete" },
    rawInput: "temporary",
  });
  assert.equal(Object.hasOwn(normalizeToolCalls(message).content[0], "rawInput"), false);
});

// notice-text
const { splitNoticeText, splitNoticeLinks } = await import("./notice-text.ts");

// qrcode-terminal's `small` output: █ ▀ ▄ and runs of spaces that must keep their width.
const QR = ["▄▄▄▄▄▄▄▄▄▄▄", "█ ▄▄▄ █▀▄ █", "█ █   █  ▄█", "█▄▄▄▄▄█▄▀▄█", "▀▀▀▀▀▀▀▀▀▀▀", ].join("\n");

test("keeps a terminal QR code in a notice apart from its prose (#755)", () => {
  const message = `请用微信扫码登录：\n\n${QR}\n\n二维码链接：https://example.com/q`;
  const parts = splitNoticeText(message);
  assert.deepEqual(parts, [
    { kind: "text", text: "请用微信扫码登录：\n\n" },
    { kind: "art", text: QR },
    { kind: "text", text: "\n\n二维码链接：https://example.com/q" },
  ]);
  assert.equal(parts.map((part) => part.text).join(""), message);
});

test("leaves a notice without block characters as one piece of prose", () => {
  assert.deepEqual(splitNoticeText("Saved   to\n  disk"), [{ kind: "text", text: "Saved   to\n  disk" }]);
  assert.deepEqual(splitNoticeText(""), []);
});

test("notice links keep punctuation outside href, parentheses and IPv6 inside", () => {
  for (const [text, links] of [
    ["Open http://localhost:39193. Or (https://a.com/x?y=1), done!", ["http://localhost:39193", "https://a.com/x?y=1"]],
    ["打开 http://a.com。然后 https://a.com/docs，谢谢（https://a.com/b）", ["http://a.com", "https://a.com/docs", "https://a.com/b"]],
    ["(https://a.com/Foo_(bar)). http://[::1]:3000/review!", ["https://a.com/Foo_(bar)", "http://[::1]:3000/review"]],
    ["https:// alone and javascript:alert(1)", []],
    ["https://x.com/" + ")".repeat(20_000), ["https://x.com/"]],
  ]) {
    const parts = splitNoticeLinks(text);
    assert.deepEqual(parts.filter((part) => part.kind === "link").map((part) => part.text), links);
    assert.equal(parts.map((part) => part.text).join(""), text);
  }
});

test("keeps aligned bar/table paragraphs in one mono block while preserving pure block art", () => {
  const usage = [
    "Gemini      █░░░░░░░░░░░ 9% used, 22.2% of time · resets 5d 10h",
    "410.1M tok · $153.93 · week ≈ $1702 · month ≈ $6806 · $0.38/M",
    "Gemini 5h   █░░░░░░░░░░░ 0.1% used, 1.5% of time · resets 4.9h",
    "Claude/GPT  unused",
  ].join("\n");
  assert.deepEqual(splitNoticeText(usage), [{ kind: "mono", text: usage }]);

  // Prose separated by a blank line stays prose; pure block art stays tight `art`.
  const mixed = `Summary:\n\n${usage}\n\nDone`;
  assert.deepEqual(splitNoticeText(mixed), [
    { kind: "text", text: "Summary:\n\n" },
    { kind: "mono", text: usage },
    { kind: "text", text: "\n\nDone" },
  ]);
  assert.equal(splitNoticeText(mixed).map((part) => part.text).join(""), mixed);
  assert.deepEqual(splitNoticeText("█▀█\n\n█▄█\nok ▌"), [
    { kind: "art", text: "█▀█" },
    { kind: "text", text: "\n\n" },
    { kind: "art", text: "█▄█" },
    { kind: "text", text: "\n" },
    { kind: "mono", text: "ok ▌" },
  ]);
});

// token-display
const { formatTokensK } = await jiti.import("./token-display.ts");

test("formats zero and negative tokens as 0", () => {
  assert.equal(formatTokensK(0), "0");
  assert.equal(formatTokensK(-10), "0");
  assert.equal(formatTokensK(null), "?");
  assert.equal(formatTokensK(undefined), "?");
});

test("formats sub-1k tokens as exact integer", () => {
  assert.equal(formatTokensK(500), "500");
  assert.equal(formatTokensK(100), "100");
  assert.equal(formatTokensK(10), "10");
});

test("formats small k values (1k - 10k) with up to 1 decimal place", () => {
  assert.equal(formatTokensK(1000), "1k");
  assert.equal(formatTokensK(1450), "1.5k");
  assert.equal(formatTokensK(3000), "3k");
  assert.equal(formatTokensK(9940), "9.9k");
});

test("formats mid-range values (10k - 1M) as rounded integer k", () => {
  assert.equal(formatTokensK(61281), "61k");
  assert.equal(formatTokensK(206841), "207k");
  assert.equal(formatTokensK(814373), "814k");
  assert.equal(formatTokensK(841735), "842k");
});

test("formats million values (>= 1M) with M unit and up to 2 decimal places", () => {
  assert.equal(formatTokensK(999499), "999k");
  assert.equal(formatTokensK(999500), "1M");
  assert.equal(formatTokensK(1000000), "1M");
  assert.equal(formatTokensK(1048576), "1.05M");
  assert.equal(formatTokensK(19089325), "19.09M");
  assert.equal(formatTokensK(19964979), "19.96M");
});

// streaming-message
{
const {
  INITIAL_STREAMING_STATE,
  applyThinkingTimings,
  streamReducer,
  splitTextFrame,
} = await jiti.import("./streaming-message.ts");

test("paces only trailing text, keeping Unicode intact and draining backlog on new events", () => {
  const event = (delta) => ({ type: "text_delta", contentIndex: 0, delta });
  const text = "a".repeat(207) + "😀" + "b".repeat(95);
  const batch = [event("already queued"), event(text)];
  let tail = splitTextFrame(batch);
  assert.deepEqual(batch, [event("already queued"), event("a".repeat(207) + "😀")]);
  assert.equal(splitTextFrame([tail, { type: "text_end", contentIndex: 0, content: text }]), undefined);
  let painted = batch[1].delta;
  let frames = 0;
  while (tail) {
    const frame = [tail];
    tail = splitTextFrame(frame);
    painted += frame[0].delta;
    frames++;
  }
  assert.equal(painted, text);
  assert.ok(frames <= 12);
});

function assistant(content = []) {
  return { role: "assistant", content, model: "claude-sonnet-4-6", provider: "anthropic", timestamp: 123 };
}

function snapshot(state, message) { return streamReducer(state, { type: "snapshot", message }); }

function delta(state, event) { return streamReducer(state, { type: "delta", event }); }

test("applies a delta batch in order with one reducer action", () => {
  const state = snapshot(INITIAL_STREAMING_STATE, assistant());
  const next = streamReducer(state, {
    type: "deltas",
    events: [
      { type: "text_start", contentIndex: 0 },
      { type: "text_delta", contentIndex: 0, delta: "Hel" },
      { type: "text_delta", contentIndex: 0, delta: "lo" },
      { type: "text_end", contentIndex: 0, content: "Hello" },
    ],
  });
  assert.deepEqual(next.streamingMessage.content, [{ type: "text", text: "Hello" }]);
});

test("builds thinking and text blocks from official assistant deltas", () => {
  let state = streamReducer(INITIAL_STREAMING_STATE, { type: "start" });
  state = snapshot(state, assistant());
  state = delta(state, { type: "thinking_start", contentIndex: 0 });
  state = delta(state, { type: "thinking_delta", contentIndex: 0, delta: "Plan" });
  state = delta(state, { type: "thinking_end", contentIndex: 0, content: "Plan." });
  state = delta(state, { type: "text_start", contentIndex: 1 });
  state = delta(state, { type: "text_delta", contentIndex: 1, delta: "Hel" });
  state = delta(state, { type: "text_delta", contentIndex: 1, delta: "lo" });
  state = delta(state, { type: "text_end", contentIndex: 1, content: "Hello" });

  assert.equal(state.isStreaming, true);
  assert.equal(state.streamingMessage.model, "claude-sonnet-4-6");
  assert.equal(state.streamingMessage.provider, "anthropic");
  assert.equal(state.streamingMessage.timestamp, 123);
  assert.equal(state.streamingMessage.content[0].type, "thinking");
  assert.equal(state.streamingMessage.content[0].thinking, "Plan.");
  assert.equal(typeof state.streamingMessage.content[0].startedAt, "number");
  assert.equal(typeof state.streamingMessage.content[0].endedAt, "number");
  assert.deepEqual(state.streamingMessage.content[1], { type: "text", text: "Hello" });
});

test("stamps a start time on snapshots that omit timestamp", () => {
  const before = Date.now();
  const state = snapshot(INITIAL_STREAMING_STATE, {
    role: "assistant",
    content: [],
    model: "claude-sonnet-4-6",
    provider: "anthropic",
  });
  const after = Date.now();
  assert.equal(typeof state.streamingMessage.timestamp, "number");
  assert.ok(state.streamingMessage.timestamp >= before);
  assert.ok(state.streamingMessage.timestamp <= after);
});

test("resume keeps the current streaming message", () => {
  const started = snapshot(INITIAL_STREAMING_STATE, assistant([{ type: "text", text: "Hello" }]));
  const resumed = streamReducer(started, { type: "resume" });
  const restarted = streamReducer(started, { type: "start" });
  assert.equal(resumed.isStreaming, true);
  assert.deepEqual(resumed.streamingMessage.content, [{ type: "text", text: "Hello" }]);
  assert.equal(restarted.streamingMessage, null);
});

test("reconnect drops a partial that ended while events were lost", () => {
  // Handshake while a tool runs: the server has no in-flight message to re-send.
  const stale = snapshot(INITIAL_STREAMING_STATE, assistant([ { type: "thinking", thinking: "old", startedAt: 100 }, ]));
  const reconnected = streamReducer(stale, { type: "reconnect" });
  assert.equal(reconnected.isStreaming, true);
  assert.equal(reconnected.streamingMessage, null);
  const next = snapshot(reconnected, { ...assistant([{ type: "thinking", thinking: "new" }]), timestamp: 456 });
  assert.equal(next.streamingMessage.content[0].startedAt, 456);
  assert.equal(next.reconnectedFrom, undefined);
});

test("reconnect keeps client thinking timings when the same message is re-sent", () => {
  let state = snapshot(INITIAL_STREAMING_STATE, assistant([
    { type: "thinking", thinking: "a", startedAt: 150, endedAt: 180 },
    { type: "thinking", thinking: "b", startedAt: 190 },
  ]));
  state = streamReducer(state, { type: "reconnect" });
  state = snapshot(state, assistant([ { type: "thinking", thinking: "a" }, { type: "thinking", thinking: "b more" }, ]));
  assert.deepEqual(
    state.streamingMessage.content.map((block) => [block.startedAt, block.endedAt]),
    [[150, 180], [190, undefined]],
  );
});

test("a reconnect snapshot replaces the old partial before deltas continue", () => {
  let state = snapshot(INITIAL_STREAMING_STATE, assistant([ { type: "text", text: "stale" }, ]));
  state = snapshot(state, assistant([ { type: "text", text: "Hello wor" }, ]));
  state = delta(state, { type: "text_delta", contentIndex: 0, delta: "ld" });
  assert.deepEqual(state.streamingMessage.content, [ { type: "text", text: "Hello world" }, ]);
});

test("text deltas update immutably so React observes each chunk", () => {
  const previous = snapshot(INITIAL_STREAMING_STATE, assistant([ { type: "text", text: "Hello" }, ]));
  const next = delta(previous, { type: "text_delta", contentIndex: 0, delta: "!" });
  assert.notStrictEqual(next, previous);
  assert.notStrictEqual(next.streamingMessage, previous.streamingMessage);
  assert.notStrictEqual(next.streamingMessage.content, previous.streamingMessage.content);
  assert.equal(previous.streamingMessage.content[0].text, "Hello");
  assert.equal(next.streamingMessage.content[0].text, "Hello!");
});

test("shows and streams a tool call after thinking, then accepts the authoritative end", () => {
  let state = snapshot(INITIAL_STREAMING_STATE, assistant([ { type: "thinking", thinking: "I will write the file." }, ]));

  state = delta(state, { type: "toolcall_start", contentIndex: 1, id: "call-1", toolName: "write", });
  assert.deepEqual(state.streamingMessage.content, [
    { type: "thinking", thinking: "I will write the file.", startedAt: 123 },
    { type: "toolCall", toolCallId: "call-1", toolName: "write", input: {}, rawInput: "" },
  ]);

  const beforeDelta = state;
  state = delta(state, { type: "toolcall_delta", contentIndex: 1, delta: '{"path":', id: "call-1", toolName: "write", });
  state = delta(state, { type: "toolcall_delta", contentIndex: 1, delta: '"/tmp/file"' });
  assert.notStrictEqual(state, beforeDelta);
  assert.equal(state.streamingMessage.content[1].rawInput, '{"path":"/tmp/file"');

  state = delta(state, {
    type: "toolcall_end",
    contentIndex: 1,
    toolCall: { type: "toolCall", id: "call-1", name: "write", arguments: { path: "/tmp/file" } },
  });
  assert.deepEqual(state.streamingMessage.content, [
    { type: "thinking", thinking: "I will write the file.", startedAt: 123 },
    { type: "toolCall", toolCallId: "call-1", toolName: "write", input: { path: "/tmp/file" } },
  ]);
  assert.equal(Object.hasOwn(state.streamingMessage.content[1], "rawInput"), false);
});

test("continues the raw tool input of a reconnect snapshot", () => {
  let state = snapshot(INITIAL_STREAMING_STATE, assistant([{
    type: "toolCall",
    id: "call-2",
    name: "write",
    arguments: { path: "/tmp/reconnected" },
    rawInput: '{"path":"/tmp/reconnected","content":"hel',
  }]));
  assert.deepEqual(state.streamingMessage.content, [{
    type: "toolCall",
    toolCallId: "call-2",
    toolName: "write",
    input: { path: "/tmp/reconnected" },
    rawInput: '{"path":"/tmp/reconnected","content":"hel',
  }]);
  state = delta(state, { type: "toolcall_delta", contentIndex: 0, delta: 'lo"}' });
  assert.equal(state.streamingMessage.content[0].rawInput, '{"path":"/tmp/reconnected","content":"hello"}');
});

test("keeps a snapshot's parsed input when it carries no raw text", () => {
  const state = snapshot(INITIAL_STREAMING_STATE, assistant([{
    type: "toolCall", id: "call-3", name: "write", arguments: { path: "/tmp/file", content: "hel" },
  }]));
  assert.strictEqual(delta(state, { type: "toolcall_delta", contentIndex: 0, delta: 'lo"}' }), state);
});

test("ignores deltas without a baseline and unknown future deltas", () => {
  const started = streamReducer(INITIAL_STREAMING_STATE, { type: "start" });
  assert.strictEqual( delta(started, { type: "text_delta", contentIndex: 0, delta: "lost" }), started);
  const withMessage = snapshot(started, assistant());
  assert.strictEqual( delta(withMessage, { type: "future_delta", contentIndex: 0, delta: "ignored" }), withMessage);
});

test("normalizes tool calls in snapshots and clears on end", () => {
  const state = snapshot(INITIAL_STREAMING_STATE, assistant([{
    type: "toolCall",
    id: "call-2",
    name: "bash",
    arguments: { command: "pwd" },
  }]));
  assert.deepEqual(state.streamingMessage.content, [{
    type: "toolCall",
    toolCallId: "call-2",
    toolName: "bash",
    input: { command: "pwd" },
  }]);
  assert.strictEqual(streamReducer(state, { type: "end" }), INITIAL_STREAMING_STATE);
});

test("stamps each thinking block with its own start and end time", () => {
  const now = [1_000, 4_000, 4_000, 9_000];
  const orig = Date.now;
  Date.now = () => now.shift() ?? 9_000;
  try {
    let state = snapshot(INITIAL_STREAMING_STATE, assistant());
    state = delta(state, { type: "thinking_start", contentIndex: 0 });
    state = delta(state, { type: "thinking_end", contentIndex: 0, content: "First." });
    state = delta(state, { type: "thinking_start", contentIndex: 1 });
    state = delta(state, { type: "thinking_end", contentIndex: 1, content: "Second." });
    assert.deepEqual(state.streamingMessage.content, [
      { type: "thinking", thinking: "First.", startedAt: 1_000, endedAt: 4_000 },
      { type: "thinking", thinking: "Second.", startedAt: 4_000, endedAt: 9_000 },
    ]);
  } finally {
    Date.now = orig;
  }
});

test("copies streamed thinking timings onto the settled message", () => {
  const timed = applyThinkingTimings(
    {
      role: "assistant", model: "claude-sonnet-4-6", provider: "anthropic", timestamp: 123,
      content: [{ type: "thinking", thinking: "First." }, { type: "thinking", thinking: "Second." }],
    },
    {
      role: "assistant", model: "claude-sonnet-4-6", provider: "anthropic", timestamp: 123,
      content: [
        { type: "thinking", thinking: "First.", startedAt: 1_000, endedAt: 4_000 },
        { type: "thinking", thinking: "Second.", startedAt: 4_000 },
      ],
    },
    9_000,
  );
  assert.deepEqual(timed.content, [
    { type: "thinking", thinking: "First.", startedAt: 1_000, endedAt: 4_000 },
    { type: "thinking", thinking: "Second.", startedAt: 4_000, endedAt: 9_000 },
  ]);
});

test("a first chunk already present in the shared partial is not duplicated (#835)", () => {
  // pi-ai documents `partial` as a shared live response-so-far object, so the
  // message_start snapshot can already carry the chunk the following delta
  // delivers again. Without a reset on *_start the block renders that chunk
  // twice until the authoritative *_end replaces it.
  let state = snapshot(INITIAL_STREAMING_STATE, {
    role: "assistant",
    content: [{ type: "text", text: "Hello" }],
    timestamp: 123,
  });
  state = delta(state, { type: "text_start", contentIndex: 0 });
  state = delta(state, { type: "text_delta", contentIndex: 0, delta: "Hello" });
  state = delta(state, { type: "text_delta", contentIndex: 0, delta: " world" });

  assert.deepEqual(state.streamingMessage.content, [{ type: "text", text: "Hello world" }]);

  // The same leak applies to thinking blocks and to streamed tool arguments.
  let thinking = snapshot(INITIAL_STREAMING_STATE, {
    role: "assistant",
    content: [{ type: "thinking", thinking: "Plan" }],
    timestamp: 123,
  });
  thinking = delta(thinking, { type: "thinking_start", contentIndex: 0 });
  thinking = delta(thinking, { type: "thinking_delta", contentIndex: 0, delta: "Plan" });
  assert.equal(thinking.streamingMessage.content[0].thinking, "Plan");

  let tool = snapshot(INITIAL_STREAMING_STATE, {
    role: "assistant",
    content: [{ type: "toolCall", toolCallId: "t1", toolName: "bash", input: {}, rawInput: '{"c' }],
    timestamp: 123,
  });
  tool = delta(tool, { type: "toolcall_start", contentIndex: 0, id: "t1", toolName: "bash" });
  tool = delta(tool, { type: "toolcall_delta", contentIndex: 0, delta: '{"c' });
  tool = delta(tool, { type: "toolcall_delta", contentIndex: 0, delta: 'md":"ls"}' });
  assert.equal(tool.streamingMessage.content[0].rawInput, '{"cmd":"ls"}');
});
}

// slash-display
{
const {
  buildSkillPrompt,
  joinSkillDraft,
  parseSkillExpansion,
  skillExpansionBody,
  skillExpansionToCommand,
  splitSkillPrefix,
} = await import("./slash-display.ts");

test("expanded display keeps the inner body, not the envelope or arguments", () => {
  for (const args of [undefined, "src\nmore"]) {
    const body = "Example:\n</skill>\nContinue.";
    assert.equal(skillExpansionBody(skillExpansion({ body, args })), `References are relative to /path/to/review.\n\n${body}`);
  }
  assert.equal(skillExpansionBody("ordinary user text"), null);
  assert.equal(skillExpansionBody('<skill name="review" location="/a">\nincomplete'), null);
});

function skillExpansion({
  name = "review",
  location = "/path/to/review/SKILL.md",
  baseDir = "/path/to/review",
  body = "Review the supplied files.",
  args,
} = {}) {
  return `<skill name="${name}" location="${location}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>${args === undefined ? "" : `\n\n${args}`}`;
}

test("restores a complete SDK skill expansion with arguments", () => {
  assert.equal( skillExpansionToCommand(skillExpansion({ args: "src/main.ts" })), "/skill:review src/main.ts");
});

test("restores a complete SDK skill expansion without arguments", () => {
  assert.equal(skillExpansionToCommand(skillExpansion()), "/skill:review");
});

for (const [name, input, expected] of [
  ["restores multiline arguments", { args: "first line\nsecond line" }, "/skill:review first line\nsecond line"],
  ["uses the final closing tag when the skill body contains an example", { body: "Example:\n</skill>\nContinue.", args: "src" }, "/skill:review src"],
]) {
  test(name, () => assert.equal( skillExpansionToCommand(skillExpansion(input)), expected, ));
}

test("does not collapse incomplete or lookalike user text", () => {
  assert.equal(
    skillExpansionToCommand('<skill name="review" location="/path/to/review/SKILL.md">\nordinary user text'),
    null,
  );
  assert.equal(
    skillExpansionToCommand('<skill name="review" location="/path/to/review/SKILL.md">\nReferences are elsewhere.\n\nbody\n</skill>'),
    null,
  );
  assert.equal(skillExpansionToCommand("ordinary user text"), null);
});

test("collapse keeps session auto-naming free of skill XML", () => {
  const firstMessage = skillExpansion({ name: "agent-md", args: "写计划" });
  const collapsed = skillExpansionToCommand(firstMessage) ?? firstMessage;
  assert.equal(collapsed, "/skill:agent-md 写计划");
  // The sidebar slices the display form to 50 chars for the fallback title.
  assert.ok(collapsed.length <= 50);
  assert.ok(!collapsed.includes("<skill"));
});

test("plain first messages pass through unchanged for naming", () => {
  assert.equal(skillExpansionToCommand("hello world") ?? "hello world", "hello world");
  assert.equal(skillExpansionToCommand("") ?? "", "");
});

test("parses and restores multiple expanded skill blocks, even with literal closing tags in bodies", () => {
  const first = skillExpansion({
    name: "tushare",
    location: "/skills/tushare/SKILL.md",
    baseDir: "/skills/tushare",
    body: "Fetch data.\nExample:\n</skill>\nKeep reading.",
  });
  const second = skillExpansion({
    name: "officecli",
    location: "/skills/officecli/SKILL.md",
    baseDir: "/skills/officecli",
    body: "Build Excel.\nExample:\n</skill>\nDone.",
    args: "拉取沪深300并导出表格",
  });
  const combined = `${first}\n\n${second}`;

  const parsed = parseSkillExpansion(combined);
  assert.ok(parsed);
  assert.deepEqual(parsed.skills.map((s) => s.name), ["tushare", "officecli"]);
  assert.equal(parsed.args, "拉取沪深300并导出表格");
  assert.match(parsed.skills[0].body, /Fetch data\./);
  assert.match(parsed.skills[1].body, /Build Excel\./);
  assert.equal(skillExpansionToCommand(combined), "/skill:tushare /skill:officecli 拉取沪深300并导出表格");
  assert.match(skillExpansionBody(combined) ?? "", /\/skill:tushare[\s\S]*\/skill:officecli/);
});

test("restores multiple expanded skill blocks without trailing arguments", () => {
  const combined = `${skillExpansion({ name: "alpha" })}\n\n${skillExpansion({ name: "beta" })}`;
  assert.equal(skillExpansionToCommand(combined), "/skill:alpha /skill:beta");
  assert.equal(parseSkillExpansion(combined)?.args, "");
});

test("preserves user arguments and quotes that contain a literal </skill> tag", () => {
  const questionWithTag = "Please explain this closing tag:\n</skill>";
  const single = skillExpansion({ name: "review", args: questionWithTag });
  assert.equal(parseSkillExpansion(single)?.args, questionWithTag);
  assert.equal(skillExpansionToCommand(single), `/skill:review ${questionWithTag}`);
  assert.equal( skillExpansionBody(single), "References are relative to /path/to/review.\n\nReview the supplied files.");

  const quotedWithTag = "<quote>\nLine 1\n</skill>\nLine 2\n</quote>\n\nWhy did this fail?";
  const multi = `${skillExpansion({ name: "tushare" })}\n\n${skillExpansion({ name: "officecli", args: quotedWithTag })}`;
  const parsed = parseSkillExpansion(multi);
  assert.ok(parsed);
  assert.deepEqual(parsed.skills.map((s) => s.name), ["tushare", "officecli"]);
  assert.equal(parsed.args, quotedWithTag);
  assert.equal(skillExpansionToCommand(multi), `/skill:tushare /skill:officecli ${quotedWithTag}`);
});

test("splitSkillPrefix and draft helpers round-trip chips without swallowing partial typing", () => {
  assert.deepEqual(splitSkillPrefix("/skill:rev"), { skills: [], rest: "/skill:rev" });
  assert.deepEqual(splitSkillPrefix("/skill:rev", { allowBareFinal: true }), { skills: ["rev"], rest: "" });

  const emptyDraft = joinSkillDraft(["tushare", "officecli"], "");
  assert.equal(emptyDraft, "/skill:tushare /skill:officecli ");
  assert.deepEqual(splitSkillPrefix(emptyDraft), { skills: ["tushare", "officecli"], rest: "" });

  const filledDraft = joinSkillDraft(["tushare", "officecli"], "做个表");
  assert.deepEqual(splitSkillPrefix(filledDraft), { skills: ["tushare", "officecli"], rest: "做个表" });

  assert.deepEqual(
    splitSkillPrefix("/skill:a /skill:b /skill:a hello", { allowBareFinal: true }),
    { skills: ["a", "b"], rest: "hello" },
  );
  assert.equal(buildSkillPrompt(["tushare", "officecli"], "  拉数据  "), "/skill:tushare /skill:officecli 拉数据");
  assert.equal(buildSkillPrompt(["tushare", "officecli"], "   "), "/skill:tushare /skill:officecli");
});
}

// ask-user
{
// ask-user-answer
const { formatAskUserAnswer, matchAskUserOptions, findAskUserAnswers } = await jiti.import("./ask-user-answer.ts");
const question = (...ids) => ({ role: "assistant", content: ids.map((id) => ({ type: "toolCall", toolCallId: id, toolName: "ask_user", input: {} })) });
const user = (content) => ({ role: "user", content });
const results = new Map(["a", "b", "c"].map((id) => [id, { role: "toolResult", toolCallId: id, details: {} }]));

test("formats selected labels as ordinary message lines and matches whole trimmed lines only", () => {
  assert.equal(formatAskUserAnswer(["中文", "English"]), "中文\nEnglish");
  assert.equal(formatAskUserAnswer([]), "");
  assert.deepEqual(matchAskUserOptions(["A", "B", "AB"], " B \r\nA\nA\nOther"), ["A", "B"]);
  assert.deepEqual(matchAskUserOptions(["A", "B"], "I prefer A"), []);
});

test("uses the first following user message, including text blocks and empty answers", () => {
  const state = findAskUserAnswers([
    question("a"), { role: "toolResult", toolCallId: "a", content: [] },
    user([{ type: "text", text: "A" }, { type: "image", data: "image" }, { type: "text", text: "B" }]),
    user("not the first answer"), question("b"), user(""), question("c"),
  ], results, true);
  assert.deepEqual([...state.answers], [["c", null], ["b", ""], ["a", "A\nB"]]);
  assert.equal(state.activeQuestionId, "c");
});

test("only the latest question can be active, never pending, running, answered or failed", () => {
  assert.equal(findAskUserAnswers([question("a", "b")], results, true).activeQuestionId, "b");
  assert.equal(findAskUserAnswers([question("a"), question("b")], results, false).activeQuestionId, null);
  assert.equal(findAskUserAnswers([question("a"), user("free answer")], results, true).activeQuestionId, null);
  assert.equal(findAskUserAnswers([question("a"), question("pending")], results, true).activeQuestionId, null);
  const failed = new Map([...results, ["b", { isError: true }]]);
  assert.equal(findAskUserAnswers([question("a", "b")], failed, true).activeQuestionId, null);
  assert.deepEqual([...findAskUserAnswers([user("hi")], results, true).answers], []);
});

test("an answer clicked on the card hides its bubble; typed, partial or image answers keep it", () => {
  const asked = (id, options) => ({ role: "assistant", content: [{ type: "toolCall", toolCallId: id, toolName: "ask_user", input: { options } }] });
  const state = findAskUserAnswers([
    asked("a", ["X", "Y", "Z"]), user("X\nZ"),
    asked("b", ["X", "Y"]), user("X, but cheaper"),
    asked("c", ["X", "Y"]), user([{ type: "text", text: "Y" }, { type: "image", data: "i" }]),
    asked("d", ["X", "Y"]), user("Y"), user("Y"),
    asked("e", ["X", "Y"]), user("X"),
    asked("f", ["X", "Y"]), user("Y"),
  ], new Map(["a", "b", "c", "d", "e"].map((id) => [id, { toolCallId: id, isError: id === "e", details: undefined }])), true);
  // e failed (no card, a plain error block) and f has no result yet: their answers keep the bubble.
  assert.deepEqual([...state.cardAnswerIndexes].sort(), [1, 7]);
});

// ask-user-extension
const { registerAskUserTool, ASK_USER_TOOL_NAME } = await jiti.import("./ask-user-extension.ts");
const { createRoutineToolExtension } = await jiti.import("./routine-tool-extension.ts");
const { RoutineStore } = await jiti.import("./routines.ts");

function fakePi() {
  const tools = [];
  return { tools, on: () => {}, registerTool: (tool) => tools.push(tool), getActiveTools: () => [] };
}

test("ask_user comes with the routines tools only, scoped to setting one up", (t) => {
  const dir = makeTempDir(t, "ask-user-");
  writeFileSync(join(dir, "routines.json"), JSON.stringify({ version: 1, toolsEnabled: true, routines: [] }));
  const pi = fakePi();
  createRoutineToolExtension(() => new RoutineStore({ path: join(dir, "routines.json") })).factory(pi);
  const tool = pi.tools.find((item) => item.name === ASK_USER_TOOL_NAME);
  assert.equal(tool.exposure, "model-only");
  assert.match(tool.description, /^While setting up a routine/);
  assert.match(pi.tools.find((item) => item.name === "create_routine").description, /ask with ask_user/);
});

test("ask_user ends the turn without waiting", async () => {
  const pi = fakePi();
  registerAskUserTool(pi);
  const tool = pi.tools.find((item) => item.name === ASK_USER_TOOL_NAME);
  const asked = await tool.execute("q1", { question: " Which? ", options: [" A ", "B"], multi_select: true });
  assert.equal(asked.terminate, true);
  assert.deepEqual(asked.details, { question: "Which?", options: ["A", "B"], multi_select: true });

  // "!x" / "/x" would run a shell or slash command when the clicked answer is sent.
  for (const options of [["A"], ["A", "A"], ["A", "B\nC"], ["A", "B".repeat(81)], ["A", "!rm -rf ~"], ["A", "/compact"]]) {
    const bad = await tool.execute("q2", { question: "Which?", options });
    assert.equal(bad.isError, true);
    assert.equal(bad.terminate, undefined);
  }
});
}
