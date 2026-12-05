import assert from "node:assert/strict";
import test from "node:test";
import { jiti } from "./__fixtures__/test-helpers.mjs";

const { copyText, copyPendingText } = await jiti.import("@/lib/clipboard.ts");

function browser(t, result = true, clipboard) {
  const previous = Object.fromEntries(["navigator", "document", "ClipboardItem"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => {
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true });
  let removed = 0;
  const textarea = { style: {}, select() {}, remove() { removed++; } };
  define("navigator", { clipboard });
  define("document", { createElement: () => textarea, body: { appendChild() {} }, execCommand(command) {
    assert.equal(command, "copy");
    if (result instanceof Error) throw result;
    return result;
  } });
  return { textarea, removed: () => removed, define };
}

for (const result of [true, false, new Error("browser failure")]) {
  test(`fallback copy ${String(result)} always removes its temporary node`, async (t) => {
    const dom = browser(t, result);
    if (result === true) await copyText("text");
    else await assert.rejects(copyText("text"), result === false ? /refused/ : /browser failure/);
    assert.equal(dom.removed(), 1);
    assert.equal(dom.textarea.value, "text");
  });
}

test("fallback restores focus and text selection even when copying fails", async (t) => {
  const dom = browser(t, false);
  const editor = {
    selectionStart: 2, selectionEnd: 5, selectionDirection: "backward",
    focus(options) { assert.deepEqual(options, { preventScroll: true }); document.activeElement = editor; },
    setSelectionRange(start, end, direction) {
      this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction;
    },
  };
  document.activeElement = editor;
  dom.textarea.select = () => {
    document.activeElement = dom.textarea;
    editor.selectionStart = editor.selectionEnd = 0;
  };
  await assert.rejects(copyText("copy me"), /refused/);
  assert.equal(document.activeElement, editor);
  assert.deepEqual([editor.selectionStart, editor.selectionEnd, editor.selectionDirection], [2, 5, "backward"]);
});

test("async clipboard success and rejection propagate without the fallback", async (t) => {
  const calls = [];
  const dom = browser(t, true, { writeText(text) {
    calls.push(text);
    return text === "denied" ? Promise.reject(new Error("denied")) : Promise.resolve();
  } });
  await copyText("ok");
  await assert.rejects(copyText("denied"), /denied/);
  assert.deepEqual(calls, ["ok", "denied"]);
  assert.equal(dom.removed(), 0);
});

test("Safari starts pending-text writes synchronously inside the gesture", async (t) => {
  let item;
  let started = false;
  const dom = browser(t, true, { write(items) { started = true; item = items[0]; return item.data["text/plain"].then(() => {}); } });
  dom.define("ClipboardItem", class { constructor(data) { this.data = data; } });
  let resolve;
  const pending = new Promise((done) => { resolve = done; });
  const copied = copyPendingText(pending);
  assert.equal(started, true);
  resolve("loaded");
  await copied;
  assert.equal(await (await item.data["text/plain"]).text(), "loaded");
  await assert.rejects(copyPendingText(Promise.reject(new Error("loading failed"))), /loading failed/);
});

test("pending-text fallback propagates a refused copy", async (t) => {
  browser(t, false);
  await assert.rejects(copyPendingText(Promise.resolve("loaded")), /refused/);
});
