import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { allPatternsUnmatched, isExactList, modelPickerRef, removePattern, removeVisibleModel } = await jiti.import("../lib/model-picker.ts");
const { readJsonBody, readJsonOrThrow } = await jiti.import("../lib/fetch-json.ts");
const source = ts.createSourceFile("ModelsConfig.tsx", readFileSync(new URL("./ModelsConfig.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map();
function visit(node) {
  if (ts.isVariableDeclaration(node) && ["fetchScopeDocument", "saveScope", "removeFromChat"].includes(node.name.getText(source))) {
    callbacks.set(node.name.getText(source), node.initializer.arguments[0].getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);
const compiled = ts.transpileModule([...callbacks].map(([name, fn]) => `const ${name} = ${fn};`).join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function panel(document, respond = () => Response.json(document)) {
  const writes = [];
  const errors = [];
  const dependencies = {
    allPatternsUnmatched, isExactList, modelPickerRef, removeVisibleModel, readJsonBody, readJsonOrThrow,
    cwd: "/fixture", scopeDoc: document, scopeWriteRef: { current: Promise.resolve() },
    t: key => key,
    setScopeError: value => errors.push(value),
    setScopeSaving() {}, setScopeNotice() {}, setScopeDoc() {}, onModelsChanged() {},
    fetch: async (_url, request) => {
      if (request?.method === "PUT") writes.push(JSON.parse(request.body));
      return respond(request?.method ?? "GET");
    },
  };
  const actions = new Function(...Object.keys(dependencies), `${compiled}; return { saveScope, removeFromChat };`)(...Object.values(dependencies));
  return { ...actions, writes, errors };
}

const singleModel = { source: "none", patterns: [], readOnly: false, visible: [{ provider: "p", id: "one" }], matches: {}, pins: {}, defined: ["p/one"] };

test("switching off the only model without enabledModels reports the keep-one warning and writes nothing", async () => {
  const state = panel(singleModel);
  await state.removeFromChat("p/one");
  assert.deepEqual(state.errors, ["models.keepOneModel"]);
  assert.deepEqual(state.writes, []);
});

test("an existing wholly unmatched rule still permits explicit removal", async () => {
  const state = panel({ ...singleModel, source: "global", patterns: ["gone/**"], matches: { "gone/**": [] } });
  assert.equal(await state.saveScope(current => removePattern(current.patterns, "gone/**")), true);
  assert.deepEqual(state.writes, [{ cwd: "/fixture", patterns: [] }]);
});

for (const failingMethod of ["GET", "PUT"]) {
  test(`enabled-models switch reports HTTP 502 for a non-JSON ${failingMethod} response`, async () => {
    const state = panel(singleModel, (method) => method === failingMethod
      ? new Response("<h1>Bad gateway</h1>", { status: 502 }) : Response.json(singleModel));
    assert.equal(await state.saveScope(() => ["p/one", "p/two"]), false);
    assert.equal(state.errors.at(-1), "HTTP 502");
    assert.equal(state.writes.length, failingMethod === "GET" ? 0 : 1);
  });
}

test("enabled-models switch keeps its special message for untrusted projects", async () => {
  const state = panel(singleModel, (method) => method === "PUT"
    ? Response.json({ code: "untrusted", error: "Project is not trusted" }, { status: 403 }) : Response.json(singleModel));
  assert.equal(await state.saveScope(() => ["p/one", "p/two"]), false);
  assert.equal(state.errors.at(-1), "models.scopeReadOnly");
});
