import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import test from "node:test";
import ts from "typescript";

const source = ts.createSourceFile("DirectoryPicker.tsx", readFileSync(new URL("./DirectoryPicker.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function callback(name, context) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) found = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (ts.isCallExpression(found)) found = found.arguments[0];
  return new Script(ts.transpileModule(`(${found.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText).runInNewContext(context);
}
function inputChange(context) {
  let found;
  function visit(node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === "input") {
      found = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(source) === "onChange").initializer.expression;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return new Script(ts.transpileModule(`(${found.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText).runInNewContext(context);
}
let canSelect;
function findCanSelect(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === "canSelect") {
    canSelect = new Script(node.initializer.getText(source));
  }
  ts.forEachChild(node, findCanSelect);
}
findCanSelect(source);

function fixture(loadDirectories) {
  const state = {};
  const context = { Error, loadDirectories, navigationRef: { current: 0 }, editRef: { current: 0 }, selectNavigationRef: { current: null }, onCancel() {}, onSelect: (path) => { state.selected = path; }, hasUncommittedPath: true, typedPath: "/alias/../link/", currentPath: "/old" };
  for (const key of ["Loading", "LoadError", "CurrentPath", "ParentDirectory", "PathInput", "Directories", "Drives"]) context[`set${key}`] = (value) => { state[key] = value; };
  context.navigateTo = callback("navigateTo", context);
  Object.defineProperty(context, "canSelect", { get: () => canSelect.runInNewContext({ typedPath: context.typedPath, busy: false, loading: state.Loading }) });
  return { state, context, select: callback("handleSelect", context), cancel: callback("cancel", context), editPath: inputChange(context) };
}
test("Select browses typed input and chooses the canonical folder", async () => {
  const f = fixture(async (input) => { assert.equal(input, "/alias/../link/"); return { path: "/real" }; });
  await f.select();
  assert.equal(f.state.selected, "/real");
  assert.equal(f.state.PathInput, "/real");
});
test("refused, superseded and cancelled Select never select a stale folder", async () => {
  const bad = fixture(async () => { throw new Error("missing"); });
  await bad.select();
  assert.equal(bad.state.LoadError, "missing");
  assert.equal(bad.state.selected, undefined);
  for (const supersede of [false, true]) {
    let release;
    const f = fixture(() => new Promise((resolve) => { release = resolve; }));
    const selected = f.select();
    if (supersede) f.context.navigationRef.current += 1;
    else f.cancel();
    release({ path: "/late" });
    await selected;
    assert.equal(f.state.selected, undefined);
    assert.equal(f.state.CurrentPath, undefined);
  }
});

test("typing during the opening browse preserves input and still populates the listing", async () => {
  const listing = Promise.withResolvers();
  const f = fixture(() => listing.promise);
  const opening = f.context.navigateTo();
  f.editPath({ target: { value: "/typed" } });
  const directories = [{ name: "subdir", path: "/opened/subdir" }];
  listing.resolve({ path: "/opened", parentPath: "/", directories });
  await opening;
  assert.equal(f.state.PathInput, "/typed");
  assert.equal(f.state.CurrentPath, "/opened");
  assert.equal(f.state.ParentDirectory, "/");
  assert.deepEqual(f.state.Directories, directories);
  assert.equal(f.state.Loading, false);
});

for (const refusal of [false, true]) {
  test(`editing the bound path input cancels a pending Select (${refusal ? "late error" : "late success"})`, async () => {
    const old = Promise.withResolvers();
    const next = Promise.withResolvers();
    const f = fixture((path) => path === "/new-choice" ? next.promise : old.promise);
    const selecting = f.select();
    assert.equal(f.state.Loading, true);
    f.editPath({ target: { value: "/new-choice" } });
    assert.equal(f.state.Loading, false, "editing must make the new path selectable without waiting");
    f.context.typedPath = f.state.PathInput;
    const fresh = f.select();
    assert.equal(f.state.Loading, true, "the next Select starts while the original browse is pending");
    if (refusal) old.reject(new Error("old path failed")); else old.resolve({ path: "/old-choice-realpath" });
    await selecting;
    assert.equal(f.state.selected, undefined);
    assert.equal(f.state.PathInput, "/new-choice");
    assert.equal(f.state.LoadError, null);
    next.resolve({ path: "/new-choice-realpath" });
    await fresh;
    assert.equal(f.state.selected, "/new-choice-realpath");
  });
}
