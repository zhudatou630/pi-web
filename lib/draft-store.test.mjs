import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  clearDraft,
  clearAllDrafts,
  discardSessionDraft,
  getDraftEditTarget,
  holdIssuedCommand,
  rekeyDraft,
  setDraftEditTarget,
  exceedsAttachedImageSendLimit,
  getDraft,
  mergeRecalledPromptTexts,
  mergeRestoredSubmissionDraft,
  mergeRestoredSubmissionText,
  restoreDraftSubmission,
  setDraft,
} = await createJiti(import.meta.url).import("./draft-store.ts");
const { MAX_ATTACHED_IMAGES } = await createJiti(import.meta.url).import("./image-attachments.ts");

const png = "AQID";

function images(count) {
  return Array.from({ length: count }, (_, index) => ({
    data: png + Buffer.from(String(index)).toString("base64"),
    mimeType: "image/png",
  }));
}

test("restored drafts keep every image even above the send limit", () => {
  const submitted = images(8);
  const current = images(5);
  const restored = mergeRestoredSubmissionDraft("queued", submitted, "draft", current);

  assert.equal(restored.images.length, 13);
  assert.deepEqual(restored.images.slice(0, 8), submitted);
  assert.deepEqual(restored.images.slice(8), current);
  assert.equal(exceedsAttachedImageSendLimit(restored.images.length), true);
  assert.equal(exceedsAttachedImageSendLimit(MAX_ATTACHED_IMAGES), false);
});

test("restoreDraftSubmission concatenates stored images without truncating", () => {
  const key = "draft-store-restore-limit";
  clearDraft(key);
  restoreDraftSubmission(key, "current", images(6));
  const restored = restoreDraftSubmission(key, "recalled", images(7));

  assert.equal(restored.value, "recalled\n\ncurrent");
  assert.equal(restored.images.length, 13);
  assert.equal(getDraft(key).images.length, 13);
  clearDraft(key);
});

test("typing writes only text; image changes update storage", (t) => withStorage((stored) => {
  const key = "draft:/project one";
  const name = "pi-chat-draft:" + encodeURIComponent(key);
  const imageKey = `${name}:images`;
  const write = t.mock.method(window.sessionStorage, "setItem");
  const stringify = t.mock.method(JSON, "stringify");
  const save = (value, count) => assert.equal(setDraft(key, { value, images: images(count) }), true);
  save("one", 1);
  write.mock.resetCalls();
  stringify.mock.resetCalls();
  save("two", 1);
  assert.deepEqual(write.mock.calls.map(c => c.arguments[0]), [name]);
  assert.deepEqual(stringify.mock.calls.map(c => c.arguments[0]), [{ value: "two" }]);
  save("two", 2);
  assert.deepEqual(JSON.parse(stored.get(imageKey)), images(2));
  save("two", 0);
  assert.equal(stored.has(imageKey), false);
  save("", 1);
  clearDraft(key);
  assert.equal(stored.size, 0);
}));

test("legacy drafts migrate on save and split drafts restore without rewriting images", (t) => withStorage((stored) => {
  const draft = { value: "old", images: images(1) };
  stored.set("pi-chat-draft:legacy", JSON.stringify(draft));
  assert.deepEqual(getDraft("legacy"), draft);
  setDraft("legacy", { ...draft, value: "new" });
  for (const [name, raw] of [...stored]) stored.set(name.replace("legacy", "cold"), raw);
  assert.deepEqual(getDraft("cold"), { ...draft, value: "new" });
  const write = t.mock.method(window.sessionStorage, "setItem");
  setDraft("cold", draft);
  assert.deepEqual(write.mock.calls.map(c => c.arguments[0]), ["pi-chat-draft:cold"]);
}));

test("reports storage quota failures and removes stale snapshots", () => {
  const previousWindow = globalThis.window;
  let removed = false;
  globalThis.window = {
    sessionStorage: {
      getItem: () => null,
      setItem: () => { throw new Error("quota"); },
      removeItem: () => { removed = true; },
    },
  };
  try {
    assert.equal(setDraft("quota", { value: "latest", images: images(1) }), false);
    assert.equal(removed, true);
    assert.equal(getDraft("quota").value, "latest");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("image quota failure keeps text, not stale images, and retries only changed images", (t) => withStorage((stored) => {
  const draft = { value: "first", images: images(1) };
  setDraft("session", draft);
  const imageKey = "pi-chat-draft:session:images";
  const write = t.mock.method(window.sessionStorage, "setItem", (key, raw) => {
    if (key === imageKey) throw new Error("quota");
    stored.set(key, raw);
  });
  for (const value of ["second", "third"]) {
    assert.equal(setDraft("session", { value, images: images(2) }), false);
    assert.deepEqual(getDraft("session"), { value, images: images(2) });
  }
  assert.equal(write.mock.calls.filter(c => c.arguments[0] === imageKey).length, 1);
  assert.equal(stored.has(imageKey), false);
  assert.deepEqual(JSON.parse(stored.get("pi-chat-draft:session")), { value: "third" });
  write.mock.restore();
  assert.equal(setDraft("session", draft), true);
  assert.deepEqual(JSON.parse(stored.get(imageKey)), draft.images);
}));

function withStorage(run) {
  const previousWindow = globalThis.window;
  const stored = new Map();
  globalThis.window = { sessionStorage: {
    get length() { return stored.size; }, key: (i) => [...stored.keys()][i],
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key),
  } };
  try { run(stored); }
  finally {
    clearAllDrafts();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
}

test("history edits keep text and images in memory until the target is cleared", () => withStorage((stored) => {
  const draft = { value: "edited", images: images(1) };
  setDraft("session", { ...draft, value: "old" });
  setDraftEditTarget("session", "previous-assistant");
  assert.equal(stored.size, 0);
  assert.equal(setDraft("session", draft), true);
  assert.equal(stored.size, 0);
  assert.deepEqual(getDraft("session"), draft);
  assert.equal(getDraftEditTarget("session"), "previous-assistant");
  setDraftEditTarget("session", null);
  assert.deepEqual(JSON.parse(stored.get("pi-chat-draft:session")), { value: draft.value });
  assert.deepEqual(JSON.parse(stored.get("pi-chat-draft:session:images")), draft.images);
}));

test("an issued command stays out of storage across promotion without holding newer text", () => withStorage((stored) => {
  const command = { value: " /compact ", images: [] };
  setDraft("new:key", command);
  const release = holdIssuedCommand("new:key", "/compact");
  rekeyDraft("new:key", "session");
  assert.equal(stored.size, 0);
  assert.deepEqual(getDraft("session"), command);
  setDraft("session", { value: "next", images: [] });
  release();
  assert.equal(JSON.parse(stored.get("pi-chat-draft:session")).value, "next");
}));

test("deletion and sign-out clear drafts without releasing a stale command or deleting other storage", () => withStorage((stored) => {
  stored.set("pi-chat-workspace", "layout");
  stored.set("pi-chat-draft:unopened", JSON.stringify({ value: "cold", images: [] }));
  setDraft("deleted", { value: "text", images: [] });
  setDraftEditTarget("deleted", "target");
  discardSessionDraft("deleted");
  assert.equal(getDraft("deleted"), null);
  assert.equal(getDraftEditTarget("deleted"), undefined);
  assert.equal(getDraft("unopened").value, "cold");
  stored.set("pi-chat-draft:also-unopened", stored.get("pi-chat-draft:unopened"));
  setDraft("command", { value: "/copy", images: [] });
  const release = holdIssuedCommand("command", "/copy");
  clearAllDrafts();
  release();
  assert.equal(getDraft("command"), null);
  assert.equal(getDraft("unopened"), null);
  assert.deepEqual([...stored], [["pi-chat-workspace", "layout"]]);
}));

test("restoring a failed submission keeps every quote block leading", () => {
  assert.equal(
    mergeRestoredSubmissionText("<quote>\na\n</quote>\n\nsent", "<quote>\nb\n</quote>\n\ntyped"),
    "<quote>\na\n</quote>\n\n<quote>\nb\n</quote>\n\nsent\n\ntyped",
  );
});

test("restoring and rekeying drafts merges leading skills and quotes consistently", () => withStorage(() => {
  assert.equal( mergeRestoredSubmissionText("/skill:a first", "/skill:b second"), "/skill:a /skill:b first\n\nsecond");
  assert.equal( mergeRestoredSubmissionText("/skill:a", ""), "/skill:a ");
  assert.equal( mergeRestoredSubmissionText("/skill:a", "/skill:rev"), "/skill:a /skill:rev");
  assert.equal(
    mergeRestoredSubmissionText(
      "/skill:a <quote>\nq1\n</quote>\n\nfirst",
      "/skill:b /skill:a <quote>\nq2\n</quote>\n\nsecond",
    ),
    "/skill:a /skill:b <quote>\nq1\n</quote>\n\n<quote>\nq2\n</quote>\n\nfirst\n\nsecond",
  );

  // Unmounted restoreDraftSubmission matches mounted restoreSubmission behavior.
  setDraft("session-a", { value: "/skill:b draft", images: images(1) });
  const restored = restoreDraftSubmission("session-a", "/skill:a failed", images(1));
  assert.equal(restored.value, "/skill:a /skill:b failed\n\ndraft");
  assert.equal(restored.images.length, 2);

  // Rekeying merges skill prefixes from both drafts.
  setDraft("new:key", { value: "/skill:b typed", images: [] });
  setDraft("session-b", { value: "/skill:a restored", images: [] });
  const rekeyed = rekeyDraft("new:key", "session-b");
  assert.equal(rekeyed?.value, "/skill:a /skill:b restored\n\ntyped");
}));

test("mergeRecalledPromptTexts normalizes SDK-expanded skill blocks individually before merging", () => {
  const expandedA = [
    '<skill name="tushare" location="/skills/tushare/SKILL.md">',
    "References are relative to /skills/tushare.",
    "",
    "Fetch market data.",
    "</skill>",
    "",
    '<skill name="officecli" location="/skills/officecli/SKILL.md">',
    "References are relative to /skills/officecli.",
    "",
    "Build Excel.",
    "</skill>",
    "",
    "<quote>\nline 1\n</quote>\n\nfirst prompt",
  ].join("\n");
  const expandedB = [
    '<skill name="review" location="/skills/review/SKILL.md">',
    "References are relative to /skills/review.",
    "",
    "Review carefully.",
    "</skill>",
  ].join("\n");

  const recalled = mergeRecalledPromptTexts([expandedA, expandedB]);
  assert.equal( recalled, "/skill:tushare /skill:officecli /skill:review <quote>\nline 1\n</quote>\n\nfirst prompt");

  // Merging recalled prompts into a composer draft with another skill preserves every chip.
  assert.equal(
    mergeRestoredSubmissionText(recalled, "/skill:extra draft"),
    "/skill:tushare /skill:officecli /skill:review /skill:extra <quote>\nline 1\n</quote>\n\nfirst prompt\n\ndraft",
  );
});
