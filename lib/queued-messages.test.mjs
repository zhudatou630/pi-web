import assert from "node:assert/strict";
import test from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);

// queued-messages
const {
  QueuedDeliveryError,
  snapshotAgentQueuedMessages,
  queuedPromptFromUnknown,
  parseQueuedDeliverySnapshot,
  recalledQueuedPrompts,
} = await jiti.import("./queued-messages.ts");

const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
const jpeg = Buffer.from("ffd8ffe000104a464946", "hex").toString("base64");

function userMessage(content) {
  return { role: "user", content, timestamp: 1 };
}

test("snapshots full agent queue messages without inventing a client cache", () => {
  const agent = {
    steeringQueue: {
      messages: [userMessage([{ type: "text", text: "look" }, { type: "image", data: png, mimeType: "image/png" }])],
    },
    followUpQueue: { messages: [ userMessage([{ type: "image", data: jpeg, mimeType: "image/jpeg" }]), ] },
    hasQueuedMessages() {
      return true;
    },
  };
  const snapshot = snapshotAgentQueuedMessages(agent);
  assert.equal(snapshot.steering.length, 1);
  const steering = queuedPromptFromUnknown(snapshot.steering[0]);
  assert.equal(steering.text, "look");
  assert.equal(steering.images[0].mimeType, "image/png");
  assert.equal(queuedPromptFromUnknown(snapshot.followUp[0]).images[0].data, jpeg);
});

test("throws when the private agent queues are unavailable", () => {
  assert.throws(() => snapshotAgentQueuedMessages({}), QueuedDeliveryError);
  assert.throws(() => snapshotAgentQueuedMessages(null), QueuedDeliveryError);
  assert.throws(() => snapshotAgentQueuedMessages({ steeringQueue: {}, followUpQueue: { messages: [] } }), QueuedDeliveryError);
});

test("throws when pending state disagrees with readable delivery messages", () => {
  const agent = {
    steeringQueue: { messages: [userMessage("look")] },
    followUpQueue: { messages: [] },
    hasQueuedMessages() {
      return false;
    },
  };
  assert.throws(() => snapshotAgentQueuedMessages(agent), /pending state/);
});

test("parses delivery-queue messages and keeps every image", () => {
  const pngMessage = userMessage([
    { type: "text", text: "same" },
    { type: "image", data: png, mimeType: "image/png" },
    { type: "image", data: jpeg, mimeType: "image/jpeg" },
  ]);
  const parsed = parseQueuedDeliverySnapshot({ steering: [pngMessage], followUp: [] });
  assert.equal(parsed.steering[0].images.length, 2);
  assert.equal(parsed.steering[0].text, "same");
  assert.equal(parsed.steering[0].images[1].mimeType, "image/jpeg");
});

test("empty delivery queues stay empty even if public strings still exist", () => {
  const drained = parseQueuedDeliverySnapshot({ steering: [], followUp: [] });
  assert.deepEqual(drained, { steering: [], followUp: [] });
});

test("rejects unsupported runtime shapes instead of skipping content", () => {
  assert.throws(() => queuedPromptFromUnknown("plain"), QueuedDeliveryError);
  assert.throws(() => queuedPromptFromUnknown({ role: "custom", customType: "note", content: [] }), /custom\/extension/);
  assert.throws(() => queuedPromptFromUnknown({ role: "assistant", content: "nope" }), /not a user message/);
  assert.throws(
    () => queuedPromptFromUnknown(userMessage([{ type: "image", source: { type: "url", url: "https://example" } }])),
    /cannot be restored/,
  );
  assert.throws(
    () => queuedPromptFromUnknown(userMessage([{ type: "toolCall", id: "1" }])),
    /Unsupported queued content type/,
  );
});

test("recall accepts mixed string and full-message payloads without duplicating or dropping extras", () => {
  const images = Array.from({ length: 11 }, (_, index) => ({
    data: png + Buffer.from(String(index)).toString("base64"),
    mimeType: "image/png",
  }));
  const recalled = recalledQueuedPrompts([ "plain", { text: "mixed", images }, ]);
  assert.equal(recalled.length, 2);
  assert.deepEqual(recalled[0], { text: "plain", images: [] });
  assert.equal(recalled[1].images.length, 11);
});

test("identical text with different attachments stays distinct", () => {
  const first = queuedPromptFromUnknown(userMessage([
    { type: "text", text: "same" },
    { type: "image", data: png, mimeType: "image/png" },
  ]));
  const second = queuedPromptFromUnknown(userMessage([
    { type: "text", text: "same" },
    { type: "image", data: jpeg, mimeType: "image/jpeg" },
  ]));
  assert.equal(first.text, second.text);
  assert.notEqual(first.images[0].data, second.images[0].data);
});

// queued-messages-sdk
const {
  snapshotAgentQueuedMessages: messagesSdkSnapshotAgentQueuedMessages,
  parseQueuedDeliverySnapshot: messagesSdkParseQueuedDeliverySnapshot,
  queuedPromptFromUnknown: messagesSdkQueuedPromptFromUnknown,
  stampQueuedMessagesOnDelivery,
} = await jiti.import("./queued-messages.ts");

const messagesSdkPng = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
const messagesSdkJpeg = Buffer.from("ffd8ffe000104a464946", "hex").toString("base64");

function createAgent() {
  return new Agent({
    streamFn() {
      throw new Error("queued-message tests must not send a network prompt");
    },
  });
}

test("installed Agent stores queued ImageContent on delivery-queue messages arrays", () => {
  const agent = createAgent();
  const mixed = {
    role: "user",
    content: [
      { type: "text", text: "look" },
      { type: "image", data: messagesSdkPng, mimeType: "image/png" },
      { type: "image", data: messagesSdkJpeg, mimeType: "image/jpeg" },
    ],
    timestamp: Date.now(),
  };
  agent.steer(mixed);
  agent.followUp({ role: "user", content: [{ type: "text", text: "later" }], timestamp: Date.now(), });

  assert.equal(agent.hasQueuedMessages(), true);
  assert.ok(Array.isArray(agent.steeringQueue.messages));
  assert.ok(Array.isArray(agent.followUpQueue.messages));
  assert.equal(agent.steeringQueue.mode, "one-at-a-time");
  assert.deepEqual(agent.steeringQueue.messages[0].content[1], {
    type: "image",
    data: messagesSdkPng,
    mimeType: "image/png",
  });

  const snapshot = messagesSdkSnapshotAgentQueuedMessages(agent);
  const parsed = messagesSdkParseQueuedDeliverySnapshot(snapshot);
  assert.equal(parsed.steering[0].text, "look");
  assert.equal(parsed.steering[0].images.length, 2);
  assert.equal(parsed.steering[0].images[1].mimeType, "image/jpeg");
  assert.equal(parsed.followUp[0].text, "later");
  assert.equal(agent.steeringQueue.messages.length, 1);
});

test("drain removes pending delivery messages and recall must not resurrect them", () => {
  const agent = createAgent();
  agent.steer({
    role: "user",
    content: [{ type: "text", text: "first" }, { type: "image", data: messagesSdkPng, mimeType: "image/png" }],
    timestamp: Date.now(),
  });
  agent.steer({ role: "user", content: [{ type: "text", text: "second" }], timestamp: Date.now(), });

  const drained = agent.steeringQueue.drain();
  assert.equal(drained.length, 1);
  assert.equal(messagesSdkQueuedPromptFromUnknown(drained[0]).text, "first");
  assert.equal(agent.steeringQueue.messages.length, 1);
  assert.equal(agent.hasQueuedMessages(), true);

  const remaining = messagesSdkParseQueuedDeliverySnapshot(messagesSdkSnapshotAgentQueuedMessages(agent));
  assert.deepEqual(remaining.steering.map((item) => item.text), ["second"]);
  assert.equal(remaining.steering[0].images.length, 0);

  agent.steeringQueue.drain();
  assert.equal(agent.hasQueuedMessages(), false);
  assert.deepEqual(messagesSdkParseQueuedDeliverySnapshot(messagesSdkSnapshotAgentQueuedMessages(agent)), {
    steering: [],
    followUp: [],
  });
});

test("custom queued Agent messages fail closed without treating them as user prompts", () => {
  const agent = createAgent();
  agent.steer({
    role: "custom",
    customType: "note",
    content: [{ type: "text", text: "extension" }],
    display: true,
    details: {},
    timestamp: Date.now(),
  });
  const snapshot = messagesSdkSnapshotAgentQueuedMessages(agent);
  assert.throws(() => messagesSdkParseQueuedDeliverySnapshot(snapshot), /custom\/extension/);
  assert.equal(agent.steeringQueue.messages.length, 1);
});

test("queued messages are stamped with their delivery time, not their queue time", () => {
  const agent = createAgent();
  stampQueuedMessagesOnDelivery(agent);
  agent.followUpMode = "all";
  agent.steer({ role: "user", content: "steer", timestamp: 1 });
  agent.followUp({ role: "user", content: "a", timestamp: 2 });
  agent.followUp({ role: "user", content: "b", timestamp: 3 });

  const before = Date.now();
  const [steer] = agent.steeringQueue.drain();
  const [a, b] = agent.followUpQueue.drain();
  assert.ok(steer.timestamp >= before);
  assert.ok(a.timestamp >= before);
  assert.ok(b.timestamp > a.timestamp, "batch-drained messages keep distinct timestamps");
  assert.equal(a.content, "a");
});
