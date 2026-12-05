import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// === message-display.test.mjs ===
{
const jiti = createJiti(import.meta.url);

async function loadSubject() {
  return jiti.import("./message-display.ts");
}

function assistant(content) {
  return {
    role: "assistant",
    provider: "test",
    model: "test-model",
    content,
  };
}

test("a promoted step keeps its text and a split answer keeps the reply's usage", async () => {
  const { formatMessageCost, partitionAssistantMessage, PROCESS_TEXT_PROMOTE_MIN_CHARS } = await loadSubject();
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

test("thinking pieces preserve all original characters, blank lines and CRLF", async () => {
  const { splitThinkingPieces, THINKING_PIECE_CHARS: size } = await loadSubject();
  for (const text of ["", "short\ntext", "x".repeat(size), `${"x".repeat(size)}\n`,
    `${"a".repeat(size)}\n\n\r\n${"b".repeat(size)}\r\nend`,
    "line\r\n\r\n".repeat(10_000), "一段思考💡\n".repeat(10_000), "x".repeat(100_000)]) {
    const pieces = splitThinkingPieces(text);
    assert.equal(pieces.join(""), text);
    assert.ok(pieces.every((piece) => piece.length <= 2 * size));
    assert.ok(pieces.slice(0, -1).every((piece) => piece.length >= size - 1));
  }
});

test("thinking pieces prefer the first newline past 8K and hard cut at 16K", async () => {
  const { splitThinkingPieces, THINKING_PIECE_CHARS: size } = await loadSubject();
  const line = "x".repeat(size + 7) + "\n";
  assert.deepEqual(splitThinkingPieces(line + "rest"), [line, "rest"]);
  const hard = "x".repeat(2 * size);
  assert.deepEqual(splitThinkingPieces(hard + "rest"), [hard, "rest"]);
  assert.deepEqual(splitThinkingPieces(hard + "\nrest"), [hard, "\nrest"]);
});

test("thinking hard cuts never separate surrogate pairs or CRLF", async () => {
  const { splitThinkingPieces, THINKING_PIECE_CHARS: size } = await loadSubject();
  for (const separator of ["💡", "\r\n"]) {
    const prefix = "x".repeat(2 * size - 1);
    const text = prefix + separator + "end";
    assert.deepEqual(splitThinkingPieces(text), [prefix, separator + "end"]);
  }
});

test("only the last thinking piece can change as text streams, including one code unit at a time", async () => {
  const { splitThinkingPieces, THINKING_PIECE_CHARS: size } = await loadSubject();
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

test("bounds thinking previews to the first nonblank line without splitting Unicode characters", async () => {
  const { getThinkingPreview } = await loadSubject();
  assert.equal(getThinkingPreview(" \r\n **First line** \r\nSecond line"), "**First line**");
  assert.equal(getThinkingPreview("First\rSecond"), "First");
  // A provider wrote terminal styling into its reasoning (pi stores it as is).
  assert.equal(getThinkingPreview("\x1b[38;5;5mThinking:\x1b[39m \x1b[2mplan\x1b[22m\nmore"), "Thinking: plan");
  assert.equal(getThinkingPreview(" \n\t"), "");
  assert.equal(getThinkingPreview("\u{1F4A1}".repeat(300)), "\u{1F4A1}".repeat(240));
});

test("splits trailing final answer blocks from process blocks", async () => {
  const { splitFinalAssistantBlocks } = await loadSubject();
  const message = assistant([
    { type: "thinking", thinking: "work through it" },
    { type: "toolCall", toolCallId: "call-1", toolName: "bash", input: {} },
    { type: "text", text: "Final answer" },
    { type: "image", source: { type: "url", url: "https://example.com/final.png" } },
  ]);

  const result = splitFinalAssistantBlocks(message, { isStreaming: false });

  assert.deepEqual(result.answerBlocks.map((block) => block.type), ["text", "image"]);
  assert.deepEqual(result.processBlocks.map((block) => block.type), ["thinking", "toolCall"]);
});

test("keeps ask_user and its preceding text in the answer, including during streaming", async () => {
  const { partitionAssistantMessage, hasTrailingFinalAnswer } = await loadSubject();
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

test("keeps pre-tool text in process blocks", async () => {
  const { splitFinalAssistantBlocks } = await loadSubject();
  const message = assistant([
    { type: "text", text: "I will inspect the repo first." },
    { type: "toolCall", toolCallId: "call-1", toolName: "bash", input: {} },
    { type: "text", text: "Final answer" },
  ]);

  const result = splitFinalAssistantBlocks(message, { isStreaming: false });

  assert.deepEqual(result.answerBlocks.map((block) => block.type), ["text"]);
  assert.equal(result.answerBlocks[0].text, "Final answer");
  assert.deepEqual(result.processBlocks.map((block) => block.type), ["text", "toolCall"]);
});

test("does not expose text before a trailing tool call as final answer", async () => {
  const { splitFinalAssistantBlocks } = await loadSubject();
  const message = assistant([
    { type: "thinking", thinking: "work through it" },
    { type: "text", text: "I need to call a tool." },
    { type: "toolCall", toolCallId: "call-1", toolName: "bash", input: {} },
  ]);

  const result = splitFinalAssistantBlocks(message, { isStreaming: false });

  assert.deepEqual(result.answerBlocks, []);
  assert.deepEqual(result.processBlocks.map((block) => block.type), ["thinking", "text", "toolCall"]);
});

test("promotes pre-tool text longer than PROCESS_TEXT_PROMOTE_MIN_CHARS into the answer", async () => {
  const { PROCESS_TEXT_PROMOTE_MIN_CHARS, hasTrailingFinalAnswer, splitFinalAssistantBlocks } = await loadSubject();
  const longText = `${"A".repeat(PROCESS_TEXT_PROMOTE_MIN_CHARS)}X`;
  const message = assistant([
    { type: "thinking", thinking: "work through it" },
    { type: "text", text: longText },
    { type: "toolCall", toolCallId: "call-1", toolName: "edit", input: {} },
    { type: "text", text: "Saved." },
  ]);

  const result = splitFinalAssistantBlocks(message, { isStreaming: false });

  assert.deepEqual(result.processBlocks.map((block) => block.type), ["thinking", "toolCall"]);
  assert.deepEqual(result.answerBlocks.map((block) => block.type), ["text", "text"]);
  assert.equal(result.answerBlocks[0].text, longText);
  assert.equal(result.answerBlocks[1].text, "Saved.");
  assert.equal(hasTrailingFinalAnswer(message), true);
});

test("does not treat promoted pre-tool text as a trailing final answer", async () => {
  const { PROCESS_TEXT_PROMOTE_MIN_CHARS, hasTrailingFinalAnswer, splitFinalAssistantBlocks } = await loadSubject();
  const longText = `${"A".repeat(PROCESS_TEXT_PROMOTE_MIN_CHARS)}X`;
  const message = assistant([
    { type: "thinking", thinking: "work through it" },
    { type: "text", text: longText },
    { type: "toolCall", toolCallId: "call-1", toolName: "edit", input: {} },
  ]);

  const result = splitFinalAssistantBlocks(message, { isStreaming: false });

  assert.deepEqual(result.answerBlocks.map((block) => block.type), ["text"]);
  assert.equal(result.answerBlocks[0].text, longText);
  assert.equal(hasTrailingFinalAnswer(message), false);
});

test("keeps recovered provider errors on the process side", async () => {
  const { PROCESS_TEXT_PROMOTE_MIN_CHARS, partitionAssistantMessage } = await loadSubject();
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

test("keeps pre-tool text of exactly PROCESS_TEXT_PROMOTE_MIN_CHARS in process blocks", async () => {
  const { PROCESS_TEXT_PROMOTE_MIN_CHARS, splitFinalAssistantBlocks } = await loadSubject();
  const edgeText = "B".repeat(PROCESS_TEXT_PROMOTE_MIN_CHARS);
  const message = assistant([
    { type: "text", text: edgeText },
    { type: "toolCall", toolCallId: "call-1", toolName: "bash", input: {} },
  ]);

  const result = splitFinalAssistantBlocks(message, { isStreaming: false });

  assert.deepEqual(result.answerBlocks, []);
  assert.equal(result.processBlocks[0].text, edgeText);
});

test("drops empty thinking blocks after completion", async () => {
  const { getDisplayableAssistantBlocks, splitFinalAssistantBlocks } = await loadSubject();
  const message = assistant([
    { type: "thinking", thinking: "" },
    { type: "text", text: "Final answer" },
  ]);

  assert.deepEqual(
    getDisplayableAssistantBlocks(message, { isStreaming: false }).map((block) => block.type),
    ["text"],
  );

  const result = splitFinalAssistantBlocks(message, { isStreaming: false });
  assert.deepEqual(result.answerBlocks.map((block) => block.type), ["text"]);
  assert.deepEqual(result.processBlocks, []);
});

test("drops empty text blocks after completion and does not expose trailing empty text as final answer", async () => {
  const { getDisplayableAssistantBlocks, splitFinalAssistantBlocks } = await loadSubject();
  const message = assistant([
    { type: "toolCall", toolCallId: "call-1", toolName: "bash", input: {} },
    { type: "text", text: "" },
  ]);

  assert.deepEqual(
    getDisplayableAssistantBlocks(message, { isStreaming: false }).map((block) => block.type),
    ["toolCall"],
  );

  const result = splitFinalAssistantBlocks(message, { isStreaming: false });
  assert.deepEqual(result.answerBlocks, []);
  assert.deepEqual(result.processBlocks.map((block) => block.type), ["toolCall"]);
});

test("keeps empty thinking while streaming", async () => {
  const { splitFinalAssistantBlocks } = await loadSubject();
  const message = assistant([
    { type: "thinking", thinking: "" },
    { type: "text", text: "Partial answer" },
  ]);

  const result = splitFinalAssistantBlocks(message, { isStreaming: true });

  assert.deepEqual(result.answerBlocks.map((block) => block.type), ["text"]);
  assert.deepEqual(result.processBlocks.map((block) => block.type), ["thinking"]);
});

test("drops whitespace text while streaming, like the settled message", async () => {
  const { partitionAssistantMessage } = await loadSubject();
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

test("keeps deferred historical thinking placeholders", async () => {
  const { getDisplayableAssistantBlocks } = await loadSubject();
  const message = assistant([
    { type: "thinking", thinking: "", deferred: true },
    { type: "text", text: "Final answer" },
  ]);

  assert.deepEqual(
    getDisplayableAssistantBlocks(message, { isStreaming: false }).map((block) => block.type),
    ["thinking", "text"],
  );
});

test("returns completed provider errors even when the message has no content", async () => {
  const { getAssistantErrorMessage } = await loadSubject();
  const message = {
    ...assistant([]),
    stopReason: "error",
    errorMessage: "OpenAI API error (403): request forbidden",
  };

  assert.equal(
    getAssistantErrorMessage(message),
    "OpenAI API error (403): request forbidden",
  );
  assert.equal(getAssistantErrorMessage(message, { isStreaming: true }), null);
});

test("falls back when a provider error has no message", async () => {
  const { getAssistantErrorMessage } = await loadSubject();

  assert.equal(
    getAssistantErrorMessage({ ...assistant([]), stopReason: "error" }),
    "Unknown provider error",
  );
  assert.equal(
    getAssistantErrorMessage({ ...assistant([]), stopReason: "stop" }),
    null,
  );
});

test("flags a response cut off by the output limit, and only once it settles", async () => {
  const { isAssistantTruncated, partitionAssistantMessage } = await loadSubject();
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

test("treats compaction summaries as turn anchors", async () => {
  const { isMessageGroupAnchor, isMessageGroupBoundary, isSubagentNotificationMessage } = await loadSubject();

  assert.equal(isMessageGroupAnchor({ role: "user", content: "prompt" }), true);
  assert.equal(isMessageGroupAnchor({
    role: "custom",
    customType: "compaction",
    content: "summary",
    display: true,
  }), true);
  const notification = {
    role: "custom",
    customType: "pi-web:subagent-notification",
    content: "results",
    display: true,
  };
  assert.equal(isSubagentNotificationMessage(notification), true);
  assert.equal(isMessageGroupAnchor(notification), false);
  assert.equal(isMessageGroupBoundary(notification), true);
  assert.equal(isMessageGroupBoundary({ role: "custom", customType: "extension" }), false);
  assert.equal(isMessageGroupAnchor(assistant([])), false);
});

test("hides custom messages without display; fixed boundaries still require display (#1043)", async () => {
  const { isHiddenCustomMessage, isMessageGroupAnchor, isMessageGroupBoundary } = await loadSubject();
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

test("extension completion anchors a separate run, timed from the hidden trigger rather than idle time", async () => {
  const { getMessageGroupBoundaries } = await loadSubject();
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

test("in-run subagent reports stay in Steps, even after a stop message or at the live tail", async () => {
  const { getMessageGroupBoundaries } = await loadSubject();
  const ready = { ...completion, customType: "pi-web:subagent-notification", details: { delivery: "steer" } };
  const messages = [prompt, endedReply(), ready, ready];
  assert.deepEqual([...getMessageGroupBoundaries(messages, { openTail: true }).keys()], [0]);
  assert.deepEqual([...getMessageGroupBoundaries([...messages, jobReply]).keys()], [0]);
  const idle = { ...ready, details: { delivery: "followUp" } };
  assert.deepEqual([...getMessageGroupBoundaries([...messages, idle, jobReply]).keys()], [0, 4]);
});

test("visible-only and hidden-only extension wakeups split after stop and aborted", async () => {
  const { getMessageGroupBoundaries, isHiddenCustomMessage } = await loadSubject();
  for (const stopReason of ["stop", "aborted"]) {
    for (const custom of [completion, wakeup, { ...wakeup, display: undefined }]) {
      const boundaries = getMessageGroupBoundaries([prompt, endedReply(stopReason), custom, jobReply]);
      assert.deepEqual(boundaries.get(2), { anchor: !isHiddenCustomMessage(custom), startedAt: custom.timestamp });
      assert.equal(boundaries.size, 2);
    }
  }
});

test("length, error and tool-use continuations do not split, including streaming tails", async () => {
  const { getMessageGroupBoundaries } = await loadSubject();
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

test("the last visible custom anchors even with shell cards on either side; the last custom times the run", async () => {
  const { getMessageGroupBoundaries } = await loadSubject();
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

test("only a running agent opens a trailing extension stretch, not an idle notice", async () => {
  const { getMessageGroupBoundaries } = await loadSubject();
  const messages = [prompt, endedReply(), completion, wakeup];
  assert.deepEqual([...getMessageGroupBoundaries(messages).keys()], [0]);
  assert.deepEqual([...getMessageGroupBoundaries(messages, { openTail: true }).keys()], [0, 2]);
  assert.deepEqual([...getMessageGroupBoundaries([prompt, completion, wakeup], { openTail: true }).keys()], [0]);
  assert.equal(getMessageGroupBoundaries([]).size, 0);
});

test("fixed user, compaction and subagent boundaries keep their existing anchor semantics", async () => {
  const { getMessageGroupBoundaries } = await loadSubject();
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

test("an abort recorded as a provider error is told apart from a real failure", async () => {
  const { isAbortedAssistantError } = await loadSubject();
  const failed = (errorMessage) => ({ ...assistant([]), stopReason: "error", errorMessage });
  assert.equal(isAbortedAssistantError(failed("This operation was aborted")), true);
  assert.equal(isAbortedAssistantError(failed("Request was aborted.")), true);
  assert.equal(isAbortedAssistantError(failed("The operation was aborted due to timeout")), false);
  assert.equal(isAbortedAssistantError(failed("429 rate limit exceeded")), false);
  assert.equal(isAbortedAssistantError({ ...assistant([]), stopReason: "aborted", errorMessage: "This operation was aborted" }), false);
});
}

// === message-keys.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { carryMessageKeys, messageRenderKeys } = await jiti.import("./message-keys.ts");
const { mergeLoadedHistory } = await jiti.import("./chat-history-merge.ts");
const { partitionAssistantMessage } = await jiti.import("./message-display.ts");
const user = (content, timestamp = 1) => ({ role: "user", content, timestamp });
const assistant = (timestamp, content = [{ type: "text", text: "answer" }]) => ({ role: "assistant", timestamp, content });
const history = (messages, entryIds = [], aliases = new Map()) => ({ messages, entryIds, aliases });
const keys = (state) => messageRenderKeys(state.entryIds, state.messages.length, state.aliases);
const replace = (previous, next, adoptLive = true) => ({ ...next, aliases: carryMessageKeys(previous, next, adoptLive) });

test("the first run and subsequent runs keep prompt and response keys when ids arrive", () => {
  let live = history([user("hello"), assistant(2)]);
  let saved = replace(live, history([user("hello", 100), assistant(2)], ["u1", "a1"]));
  assert.deepEqual(keys(saved), keys(live));
  live = { ...saved, messages: [...saved.messages, user("next"), assistant(3)] };
  saved = replace(live, history(live.messages, ["u1", "a1", "u2", "a2"]));
  assert.deepEqual(keys(saved), keys(live));
  assert.equal(new Set(keys(saved)).size, 4);
  assert.deepEqual(keys(replace(saved, saved)), keys(saved));
});

test("identical prompts are matched by consecutive position, not a text search", () => {
  const messages = [user("repeat"), assistant(1), user("repeat"), assistant(2), user("repeat"), assistant(3)];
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
  const live = history([user("go"), assistant(2), assistant(3)]);
  const next = history([user("go"), assistant(99), assistant(3)], ["u", "a", "b"]);
  assert.deepEqual([...carryMessageKeys(live, next).keys()], ["u"]);
  assert.equal(carryMessageKeys(history([assistant(undefined)]), history([assistant(undefined)], ["a"])).size, 0);
  assert.equal(carryMessageKeys(history([assistant(1)]), history([user("go", 1)], ["u"])).size, 0);
});

test("prepending pages preserves live offsets and already adopted aliases", () => {
  const original = history([user("anchor"), user("go"), assistant(2)], ["anchor"]);
  const paged = history([user("older"), ...original.messages], ["older", ...original.entryIds]);
  assert.deepEqual(keys(paged).slice(1), keys(original));
  const saved = replace(paged, history(paged.messages, ["older", "anchor", "u", "a"]));
  assert.deepEqual(keys(saved), keys(paged));
  const next = history([user("oldest"), ...saved.messages], ["oldest", ...saved.entryIds]);
  assert.deepEqual(keys(replace(saved, next, false)).slice(1), keys(saved));
});

test("tail refresh carries keys AFTER merging already loaded older history", () => {
  const previous = { ...history([user("old"), user("anchor"), user("go"), assistant(2)], ["old", "anchor"]), oldestEntryId: "old", hasMore: true };
  const incoming = { ...history(previous.messages.slice(1), ["anchor", "u", "a"]), oldestEntryId: "anchor", hasMore: true };
  const merged = mergeLoadedHistory(previous, incoming);
  assert.deepEqual(merged.entryIds, ["old", "anchor", "u", "a"]);
  assert.deepEqual(keys(replace(previous, merged)), keys(previous));
});

test("branch replacement never adopts a sibling's identical prompt or response", () => {
  const messages = [user("common"), user("repeat"), assistant(2)];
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
  const live = history([user("common"), assistant(2)]);
  const saved = replace(live, history(live.messages, ["common", "a"]));
  const sibling = replace(saved, history([live.messages[0], assistant(3)], ["common", "b"]), false);
  assert.equal(keys(sibling)[0], keys(saved)[0]);
  assert.equal(keys(sibling)[1], "b");
  assert.equal(sibling.aliases.has("a"), false);
});

test("missing anchors fall back to entry ids instead of attaching state to the wrong tail", () => {
  const live = history([user("anchor"), user("repeat"), assistant(2)], ["anchor"]);
  const tail = history(live.messages.slice(1), ["u", "a"]);
  assert.deepEqual(keys(replace(live, tail)), tail.entryIds);
  const firstRun = history([user("repeat"), assistant(2)]);
  assert.deepEqual(keys(replace(firstRun, { ...tail, messages: [user("repeat"), assistant(2)], hasMore: true })), tail.entryIds);
});

test("split process and answer views keep distinct keys derived from the same stable message key", () => {
  const message = assistant(2, [{ type: "thinking", thinking: "plan" }, { type: "text", text: "answer" }]);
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
}
