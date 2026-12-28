import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

const { loadPagePart } = await jitiJsx.import("@/components/load-page-part.ts");
const { clearDraft, setDraft, setDraftEditTarget } = await jitiJsx.import("@/lib/draft-store.ts");
const { setNoteDraft } = await jitiJsx.import("@/hooks/useNotes.ts");
const chunkError = Object.assign(new Error("Loading chunk 1 failed."), { name: "ChunkLoadError" });
const missing = () => Promise.reject(chunkError);

/** A page of build 1.0.0; a reload gives it the server's build. `server` null: no answer. `full`: keys storage refuses. */
function openPage(t, server) {
  const page = { server, reloads: 0, dialog: null, full: null };
  const stored = new Map();
  const sessionStorage = { getItem: (key) => stored.get(key) ?? null, removeItem: (key) => stored.delete(key), setItem: (key, value) => {
    if (page.full?.test(key)) throw new DOMException("full", "QuotaExceededError");
    stored.set(key, value);
  } };
  const window = Object.assign(new EventTarget(), { sessionStorage, location: { reload: () => {
    page.reloads++;
    process.env.NEXT_PUBLIC_APP_VERSION = page.server.currentVersion;
  } } });
  const globals = { window, document: { querySelector: () => page.dialog } };
  Object.assign(globalThis, globals);
  const version = process.env.NEXT_PUBLIC_APP_VERSION;
  process.env.NEXT_PUBLIC_APP_VERSION = "1.0.0";
  t.after(() => {
    for (const key of Object.keys(globals)) delete globalThis[key];
    if (version === undefined) delete process.env.NEXT_PUBLIC_APP_VERSION;
    else process.env.NEXT_PUBLIC_APP_VERSION = version;
  });
  t.mock.method(globalThis, "fetch", async () => {
    if (!page.server) throw new TypeError("Failed to fetch");
    return Response.json(page.server);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  page.retry = async () => { t.mock.timers.tick(2000); await turn(); };
  return page;
}

test("a chunk an update removed reloads the page once; the reloaded page fails on it", async (t) => {
  const page = openPage(t, { currentVersion: "1.1.0" });
  void loadPagePart(missing);
  await turn();
  await page.retry();
  assert.equal(page.reloads, 1);
  await assert.rejects(loadPagePart(missing), chunkError);
  assert.equal(page.reloads, 1);
});

test("a server that is down or still updating keeps the page and the part loads once it is back", async (t) => {
  const page = openPage(t, null);
  let load = missing;
  const part = loadPagePart(() => load());
  await turn();
  page.server = { currentVersion: "1.0.0", updating: true };
  await page.retry();
  page.server = { currentVersion: "1.0.0" };
  load = async () => "part";
  await page.retry();
  assert.equal(await part, "part");
  assert.equal(page.reloads, 0);
});

const guard = (event) => event.preventDefault();
const draft = { value: "text", images: [{ data: "AQID", mimeType: "image/png" }] };
const note = { id: "note", text: "saved", updatedAt: 1 };
for (const [name, hold, release] of [
  ["an open dialog", (page) => { page.dialog = {}; }, (page) => { page.dialog = null; }],
  ["a page unload guard", () => window.addEventListener("beforeunload", guard), () => window.removeEventListener("beforeunload", guard)],
  ["an edited sent message", () => { setDraft("s", draft); setDraftEditTarget("s", "entry"); }, () => setDraftEditTarget("s", null)],
  ["a draft storage refused", (page) => { page.full = /./; setDraft("s", draft); }, (page) => { page.full = null; setDraft("s", draft); }],
  ["draft images storage refused", (page) => { page.full = /:images$/; setDraft("s", draft); }, () => setDraft("s", { ...draft, images: [] })],
  ["an unsaved note", () => setNoteDraft(note, "typed"), () => setNoteDraft(note, note.text)],
]) test(`${name} holds the reload back, without asking for the old chunk again`, async (t) => {
  const page = openPage(t, { currentVersion: "1.1.0" });
  t.after(() => clearDraft("s"));
  let loads = 0;
  hold(page);
  void loadPagePart(() => { loads++; return missing(); });
  await turn();
  await page.retry();
  await page.retry();
  assert.equal(page.reloads, 0);
  assert.equal(loads, 1);
  assert.equal(fetch.mock.callCount(), 1);
  release(page);
  await page.retry();
  assert.equal(page.reloads, 1);
});

test("an error in the part itself is not a missing chunk", async (t) => {
  const page = openPage(t, { currentVersion: "1.1.0" });
  const broken = new TypeError("broken");
  await assert.rejects(loadPagePart(() => Promise.reject(broken)), broken);
  assert.equal(page.reloads, 0);
});
