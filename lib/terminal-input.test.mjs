import assert from "node:assert/strict";
import test from "node:test";
import { Editor, matchesKey } from "@earendil-works/pi-tui";
import { toTerminalKeyData } from "./terminal-input.ts";

function enter(modifiers = {}) {
  return toTerminalKeyData({ key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...modifiers });
}

test("pi-tui matches every modified Enter without matching plain submit", () => {
  assert.equal(enter(), "\r");
  for (const [modifiers, expected] of [
    [{ shiftKey: true }, "shift+enter"],
    [{ altKey: true }, "alt+enter"],
    [{ ctrlKey: true }, "ctrl+enter"],
    [{ shiftKey: true, altKey: true }, "shift+alt+enter"],
    [{ shiftKey: true, ctrlKey: true }, "shift+ctrl+enter"],
    [{ ctrlKey: true, altKey: true }, "ctrl+alt+enter"],
    [{ shiftKey: true, ctrlKey: true, altKey: true }, "shift+ctrl+alt+enter"],
  ]) {
    const data = enter(modifiers);
    assert.equal(matchesKey(data, expected), true, expected);
    assert.equal(matchesKey(data, "enter"), false, expected);
  }
});

test("pi-tui's editor inserts a newline for Alt+Enter and Shift+Enter", () => {
  for (const modifiers of [{ altKey: true }, { shiftKey: true }]) {
    const editor = new Editor({ requestRender() {}, terminal: { rows: 40, columns: 80 } },
      { borderColor: (text) => text, selectList: {} });
    editor.onSubmit = () => assert.fail("modified Enter submitted");
    editor.handleInput("a");
    editor.handleInput(enter(modifiers));
    editor.handleInput("b");
    assert.equal(editor.getText(), "a\nb");
  }
});
