import assert from "node:assert/strict";
import test from "node:test";
import { parseKey } from "@earendil-works/pi-tui";
import { createJiti } from "jiti";

// === terminal-input.test.mjs ===
{
async function loadSubject() {
  return import("./terminal-input.ts");
}

function key(keyValue, modifiers = {}) {
  return {
    key: keyValue,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...modifiers,
  };
}

test("forwards legacy Ctrl+Space, slash and minus controls", async () => {
  const { toTerminalKeyData } = await loadSubject();
  for (const [value, expected] of [[" ", "\x00"], ["/", "\x1f"], ["-", "\x1f"]]) {
    assert.equal(toTerminalKeyData(key(value, { ctrlKey: true })), expected);
  }
});

test("navigation keys retain every xterm modifier combination", async () => {
  const { toTerminalKeyData } = await loadSubject();
  const navigation = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F",
    Insert: "2~", Delete: "3~", PageUp: "5~", PageDown: "6~" };
  for (let bits = 1; bits <= 7; bits++) {
    const modifiers = { shiftKey: Boolean(bits & 1), altKey: Boolean(bits & 2), ctrlKey: Boolean(bits & 4) };
    for (const [name, code] of Object.entries(navigation)) {
      const expected = code.endsWith("~") ? `\x1b[${code.slice(0, -1)};${bits + 1}~` : `\x1b[1;${bits + 1}${code}`;
      assert.equal(toTerminalKeyData(key(name, modifiers)), expected, `${name}: ${bits}`);
    }
  }
});

test("maps navigation and editing keys to terminal sequences", async () => {
  const { toTerminalKeyData } = await loadSubject();

  assert.equal(toTerminalKeyData(key("ArrowDown")), "\x1b[B");
  assert.equal(toTerminalKeyData(key("Home")), "\x1b[H");
  assert.equal(toTerminalKeyData(key("Delete")), "\x1b[3~");
  assert.equal(toTerminalKeyData(key("Tab", { shiftKey: true })), "\x1b[Z");
  assert.equal(toTerminalKeyData(key("Enter", { shiftKey: true })), "\n");
});

test("maps legacy control and alt keys used by pi-tui", async () => {
  const { toTerminalKeyData } = await loadSubject();

  assert.equal(toTerminalKeyData(key("c", { ctrlKey: true })), "\x03");
  assert.equal(toTerminalKeyData(key("]", { ctrlKey: true })), "\x1d");
  assert.equal(toTerminalKeyData(key("ArrowLeft", { altKey: true })), "\x1b[1;3D");
  assert.equal(toTerminalKeyData(key("x", { altKey: true })), "\x1bx");
  assert.equal(toTerminalKeyData(key("v", { ctrlKey: true })), null);
  assert.equal(toTerminalKeyData(key("x", { metaKey: true })), null);
});

test("leaves printable text to the text input and wraps pasted text", async () => {
  const { asBracketedPaste, toTerminalKeyData } = await loadSubject();

  assert.equal(toTerminalKeyData(key("a")), null);
  assert.equal(toTerminalKeyData(key(" ")), null);
  assert.equal(asBracketedPaste("first\nsecond"), "\x1b[200~first\nsecond\x1b[201~");
  // Markers inside the text would end the paste early, including one that removal rejoins.
  assert.equal(asBracketedPaste("a\x1b[201~b\x1b[200~c\x1b[20\x1b[201~1~d"), "\x1b[200~abcd\x1b[201~");
  assert.equal(asBracketedPaste(""), "\x1b[200~\x1b[201~");
  const nested = `${"\x1b[20".repeat(50_000)}${"1~".repeat(50_000)}`;
  assert.equal(asBracketedPaste(`a${nested}b`), "\x1b[200~ab\x1b[201~");
});
}

// === terminal-extra-keys.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const {
  applyTerminalModifiers,
  NO_TERMINAL_MODIFIERS,
  terminalExtraKeySequence,
} = await jiti.import("./terminal-extra-keys.ts");

const ctrl = { ctrl: true, alt: false };
const alt = { ctrl: false, alt: true };
const both = { ctrl: true, alt: true };

test("cursor keys follow xterm's normal and application cursor modes", () => {
  assert.equal(terminalExtraKeySequence("ArrowUp", NO_TERMINAL_MODIFIERS, false), "\x1b[A");
  assert.equal(terminalExtraKeySequence("ArrowLeft", NO_TERMINAL_MODIFIERS, false), "\x1b[D");
  assert.equal(terminalExtraKeySequence("Home", NO_TERMINAL_MODIFIERS, false), "\x1b[H");
  assert.equal(terminalExtraKeySequence("ArrowDown", NO_TERMINAL_MODIFIERS, true), "\x1bOB");
  assert.equal(terminalExtraKeySequence("End", NO_TERMINAL_MODIFIERS, true), "\x1bOF");
});

test("modified cursor and page keys carry xterm's modifier parameter", () => {
  assert.equal(terminalExtraKeySequence("ArrowRight", ctrl, true), "\x1b[1;5C");
  assert.equal(terminalExtraKeySequence("ArrowUp", alt, false), "\x1b[1;3A");
  assert.equal(terminalExtraKeySequence("Home", both, false), "\x1b[1;7H");
  assert.equal(terminalExtraKeySequence("PageUp", NO_TERMINAL_MODIFIERS, false), "\x1b[5~");
  assert.equal(terminalExtraKeySequence("PageDown", ctrl, false), "\x1b[6;5~");
});

test("Escape, Tab and the character keys take ALT as an ESC prefix", () => {
  assert.equal(terminalExtraKeySequence("Escape", NO_TERMINAL_MODIFIERS, false), "\x1b");
  assert.equal(terminalExtraKeySequence("Escape", alt, false), "\x1b\x1b");
  assert.equal(terminalExtraKeySequence("Tab", NO_TERMINAL_MODIFIERS, false), "\t");
  assert.equal(terminalExtraKeySequence("Tab", alt, false), "\x1b\t");
  assert.equal(terminalExtraKeySequence("/", NO_TERMINAL_MODIFIERS, false), "/");
  assert.equal(terminalExtraKeySequence("-", alt, false), "\x1b-");
  assert.equal(terminalExtraKeySequence("/", ctrl, false), "\x1f");
});

test("custom panel extra keys are understood by pi-tui", () => {
  for (const [key, name] of [
    ["ArrowUp", "up"], ["ArrowDown", "down"], ["ArrowLeft", "left"], ["ArrowRight", "right"],
    ["Home", "home"], ["End", "end"], ["PageUp", "pageUp"], ["PageDown", "pageDown"],
  ]) {
    for (const [modifiers, prefix] of [[NO_TERMINAL_MODIFIERS, ""], [ctrl, "ctrl+"], [alt, "alt+"], [both, "ctrl+alt+"]]) {
      assert.equal(parseKey(terminalExtraKeySequence(key, modifiers, false)), prefix + name);
    }
  }
  for (const [key, name] of [["Escape", "escape"], ["Tab", "tab"], ["/", "/"], ["-", "-"]]) {
    assert.equal(parseKey(terminalExtraKeySequence(key, NO_TERMINAL_MODIFIERS, false)), name);
  }
  assert.equal(parseKey(applyTerminalModifiers("c", ctrl)), "ctrl+c");
  assert.equal(parseKey(applyTerminalModifiers("x", alt)), "alt+x");
});

test("a one-shot modifier changes one typed character only", () => {
  assert.equal(applyTerminalModifiers("c", ctrl), "\x03");
  assert.equal(applyTerminalModifiers("C", ctrl), "\x03");
  assert.equal(applyTerminalModifiers("[", ctrl), "\x1b");
  assert.equal(applyTerminalModifiers(" ", ctrl), "\x00");
  assert.equal(applyTerminalModifiers("x", alt), "\x1bx");
  assert.equal(applyTerminalModifiers("x", both), "\x1b\x18");
  assert.equal(applyTerminalModifiers("ab", ctrl), "ab");
  assert.equal(applyTerminalModifiers("é", alt), "\x1bé");
  assert.equal(applyTerminalModifiers("c", NO_TERMINAL_MODIFIERS), "c");
});
}
