import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { readJsonBody, readJsonOrThrow } = await createJiti(import.meta.url).import("./fetch-json.ts");

test("non-JSON responses report the HTTP status, even on a nominal success", async () => {
  for (const read of [readJsonBody, readJsonOrThrow]) {
    for (const status of [200, 502]) {
      await assert.rejects(read(new Response("<h1>Bad gateway</h1>", { status })), { name: "Error", message: `HTTP ${status}` });
    }
  }
});

test("JSON body reads preserve failed responses and non-syntax errors", async () => {
  const data = { code: "untrusted", error: "Project is not trusted" };
  assert.deepEqual(await readJsonBody(Response.json(data, { status: 403 })), data);
  for (const error of [new DOMException("Aborted", "AbortError"), new TypeError("Network stream failed")]) {
    await assert.rejects(readJsonOrThrow({ ok: false, status: 502, json: async () => { throw error; } }), (caught) => caught === error);
  }
});

test("JSON API errors take precedence over HTTP status; empty and non-string errors do not", async () => {
  for (const status of [200, 400]) {
    await assert.rejects(readJsonOrThrow(Response.json({ error: "Invalid request" }, { status })), { message: "Invalid request" });
  }
  for (const data of [{}, { error: "" }, { error: 42 }, null]) {
    assert.deepEqual(await readJsonOrThrow(Response.json(data)), data);
    await assert.rejects(readJsonOrThrow(Response.json(data, { status: 503 })), { message: "HTTP 503" });
  }
});
