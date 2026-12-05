import assert from "node:assert/strict";
import test from "node:test";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

const { catalogFillUrl, runModelConnectionTest } = await jitiJsx.import("@/components/models/ModelDetail.tsx");
const provider = { baseUrl: "https://provider.invalid", api: "openai-responses" };
const model = { id: "one", baseUrl: "https://model.invalid/v1" };

test("connection test suppresses success, HTTP failure and rejection for invalidated requests", async (t) => {
  const pending = [];
  t.mock.method(globalThis, "fetch", (_, options) => {
    assert.equal(JSON.parse(options.body).model.baseUrl, model.baseUrl);
    const request = Promise.withResolvers();
    pending.push(request);
    return request.promise;
  });
  for (const outcome of [Response.json({ ok: true, responseText: "old" }), Response.json({ error: "old" }, { status: 500 }), new Error("old")]) {
    const generation = { current: 0 }, published = [];
    const run = () => runModelConnectionTest({ providerName: "fixture", provider, model, cwd: null }, generation, state => published.push(state));
    const old = run();
    const stale = pending.at(-1);
    generation.current++;
    const current = run();
    pending.at(-1).resolve(Response.json({ ok: true, responseText: "new" }));
    await current;
    if (outcome instanceof Error) stale.reject(outcome);
    else stale.resolve(outcome);
    await old;
    const unmounted = run();
    generation.current++;
    pending.at(-1).resolve(Response.json({ ok: true, responseText: "unmounted" }));
    await unmounted;
    assert.deepEqual(published.map(({ phase, responseText }) => [phase, responseText]), [["success", "new"]]);
  }
});

test("catalog Fill queries the effective model URL, falling back to the provider", () => {
  for (const baseUrl of [undefined, model.baseUrl]) {
    const { searchParams } = new URL(catalogFillUrl({ ...model, baseUrl }, provider, "fixture", null), "http://localhost");
    assert.equal(searchParams.get("baseUrl"), baseUrl ?? provider.baseUrl);
    assert.equal(searchParams.get("api"), provider.api);
  }
});
