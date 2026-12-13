import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { skinExportHtml } from "./export-html-skin.ts";
import {
  HISTORY_SHARE_SCRIPT,
  historyShareResult,
  historyShareUrl,
  htmlExportDisplaysInline,
  sessionPageUrl,
  shareableSessionId,
} from "./session-share.ts";

const SESSION = "01a267a8-bae2-73da-ac87-4b7bd129bbec";
const HREF = `http://127.0.0.1:30141/api/sessions/${SESSION}/export?inline=1#${encodeURIComponent(JSON.stringify({ vars: { bg: "#111" } }))}`;
const ENTRY = "34b4828d";
const LEAF = "5c6132ba";

test("share ids use the sidebar session id pattern", () => {
  const sidebar = readFileSync(new URL("./sidebar-state.ts", import.meta.url), "utf8");
  const source = readFileSync(new URL("./session-share.ts", import.meta.url), "utf8");
  const declared = sidebar.match(/export const SESSION_ID_PATTERN = (\/.+\/);/)[1];
  assert.ok(source.includes(`const SESSION_ID_PATTERN = ${declared}`));
});

test("a shared history link stays inline and names the session", () => {
  const result = historyShareResult({ href: HREF, entryId: ENTRY, leafId: LEAF });
  assert.equal(result.clipboard, historyShareUrl(HREF, ENTRY, LEAF));
  assert.equal(result.clipboard, `http://127.0.0.1:30141/api/sessions/${SESSION}/export?inline=1&leafId=${LEAF}&targetId=${ENTRY}`);
  assert.equal(result.reveal, [
    SESSION,
    sessionPageUrl("http://127.0.0.1:30141", SESSION),
    result.clipboard,
  ].join("\n"));
  assert.equal(new URL(result.clipboard).hash, "");
});

test("without a viewable origin the share still yields the session id", () => {
  const result = historyShareResult({
    href: "file:///tmp/pi-session.html",
    entryId: ENTRY,
    metaSessionId: SESSION,
  });
  assert.equal(result.clipboard, SESSION);
  assert.equal(result.reveal, SESSION);
  assert.equal(historyShareResult({ href: "not a url", metaSessionId: "nope" }), null);
  assert.equal(shareableSessionId("../etc/passwd"), null);
  assert.equal(shareableSessionId("a".repeat(257)), null);
});

test("html export opens for a viewer deep link and still downloads otherwise", () => {
  const params = (search) => new URLSearchParams(search);
  assert.equal(htmlExportDisplaysInline(params("inline=1")), true);
  assert.equal(htmlExportDisplaysInline(params(`leafId=${LEAF}&targetId=${ENTRY}`)), true);
  assert.equal(htmlExportDisplaysInline(params("targetId=e1")), true);
  assert.equal(htmlExportDisplaysInline(params("")), false);
  assert.equal(htmlExportDisplaysInline(params("leafId=../secret")), false);
  assert.equal(htmlExportDisplaysInline(params("format=md&inline=1")), true);
});

test("the export page injects the session id and the share handler", () => {
  const html = skinExportHtml("<head><title>Session Export</title></head><body></body>", SESSION);
  assert.match(html, new RegExp(`<meta name="pi-web-session-id" content="${SESSION}">`));
  assert.ok(html.includes(HISTORY_SHARE_SCRIPT));
  const rejected = skinExportHtml("<head><title>x</title></head>", "<script>");
  assert.equal(rejected.includes("<meta name=\"pi-web-session-id\""), false);
});

function installSharePage(href, { writeText, execCommand = () => false, meta = SESSION, leaf = LEAF } = {}) {
  const copied = [];
  const dialogs = [];
  const listeners = [];
  const button = {
    innerHTML: "<svg></svg>",
    textContent: "",
    title: "",
    classList: { add() {}, remove() {} },
    getAttribute: (name) => (name === "data-entry-id" ? ENTRY : null),
  };
  const document = {
    getElementById: () => null,
    querySelector: (selector) => {
      if (selector === 'meta[name="pi-web-session-id"]') return { getAttribute: () => meta };
      if (selector === ".tree-node.active") return { dataset: { id: leaf } };
      return null;
    },
    createElement: (tag) => {
      const node = {
        tag,
        id: "",
        value: "",
        readOnly: false,
        type: "",
        textContent: "",
        style: {},
        children: [],
        append(...kids) { this.children.push(...kids); },
        addEventListener() {},
        close() {},
        showModal() { dialogs.push(node); },
        focus() {},
        select() {},
        remove() {},
      };
      return node;
    },
    body: { append() {}, appendChild() {} },
    addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }),
    execCommand,
  };
  runInNewContext(HISTORY_SHARE_SCRIPT, {
    document,
    location: { href },
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); if (writeText) return writeText(text); } } },
    setTimeout: () => 0,
    URL,
    decodeURIComponent,
    Promise,
  });
  return { copied, dialogs, listeners, button };
}

test("the history share button copies a viewable link, not the download URL", async () => {
  const page = installSharePage(HREF, { writeText: async () => {} });
  const click = page.listeners.find((listener) => listener.type === "click");
  assert.equal(click.capture, true);
  let stopped = false;
  click.fn({
    target: { closest: (selector) => (selector === ".copy-link-btn" ? page.button : null) },
    preventDefault() {},
    stopImmediatePropagation() { stopped = true; },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(stopped, true);
  assert.deepEqual(page.copied, [historyShareResult({ href: HREF, entryId: ENTRY, leafId: LEAF, metaSessionId: SESSION }).clipboard]);
  assert.equal(page.dialogs.length, 0);
});

test("a downloaded history file still copies the session id", async () => {
  const href = "file:///tmp/pi-session.html";
  const page = installSharePage(href, { writeText: async () => {} });
  const click = page.listeners.find((listener) => listener.type === "click");
  click.fn({
    target: { closest: () => page.button },
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  await Promise.resolve();
  assert.deepEqual(page.copied, [SESSION]);
  assert.equal(historyShareResult({ href, entryId: ENTRY, metaSessionId: SESSION }).clipboard, SESSION);
});

test("a refused clipboard still shows the session id and links", async () => {
  const page = installSharePage(HREF, { writeText: async () => { throw new Error("denied"); } });
  const click = page.listeners.find((listener) => listener.type === "click");
  click.fn({
    target: { closest: () => page.button },
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const expected = historyShareResult({ href: HREF, entryId: ENTRY, leafId: LEAF, metaSessionId: SESSION });
  assert.equal(page.dialogs.length, 1);
  assert.equal(page.dialogs[0].children.find((node) => node.tag === "textarea").value, expected.reveal);
  assert.match(expected.reveal, new RegExp(`^${SESSION}\n`));
});
