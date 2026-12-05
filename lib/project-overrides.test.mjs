import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

// === project-overrides.test.mjs ===
{
// === project-resource-overrides.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { resolveScopedResources, setGlobalResourceEnabled, setProjectOverrides } = await jiti.import("./project-resource-overrides.ts");

function skill(dir, name) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\n`);
  return join(dir, name, "SKILL.md");
}

function setup(globalPackage) {
  const root = mkdtempSync(join(tmpdir(), "pi-overrides-"));
  const agentDir = join(root, "agent");
  const pkgDir = join(root, "pkg");
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const a = skill(join(pkgDir, "skills"), "pkg-a");
  const b = skill(join(pkgDir, "skills"), "pkg-b");
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "pkg", pi: { skills: ["./skills"] } }));
  const solo = skill(join(agentDir, "skills"), "solo");
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [globalPackage(pkgDir)] }));
  return { agentDir, cwd, a, b, solo };
}

const projectSettings = (cwd) => JSON.parse(readFileSync(join(cwd, ".pi/settings.json"), "utf8"));

async function state(cwd, agentDir, path) {
  const { resources } = await resolveScopedResources(cwd, agentDir);
  const found = resources.find((r) => r.type === "skills" && r.path === path);
  return found && { enabled: found.enabled, override: found.override, globalEnabled: found.globalEnabled };
}

test("package resource: turning off writes an autoload:false delta; turning back on drops it", async () => {
  const { agentDir, cwd, a, b } = setup((dir) => dir);
  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: a }], false);

  const [entry] = projectSettings(cwd).packages;
  assert.equal(entry.autoload, false);
  assert.deepEqual(entry.skills, ["-skills/pkg-a/SKILL.md"]);
  assert.deepEqual(await state(cwd, agentDir, a), { enabled: false, override: "unload", globalEnabled: true });
  assert.deepEqual(await state(cwd, agentDir, b), { enabled: true, override: "inherit", globalEnabled: true });

  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: a }], true);
  assert.deepEqual(projectSettings(cwd).packages, []);
  assert.deepEqual(await state(cwd, agentDir, a), { enabled: true, override: "inherit", globalEnabled: true });
});

test("package disabled globally can be loaded in one project only", async () => {
  const { agentDir, cwd, a, b } = setup((dir) => ({ source: dir, skills: [] }));
  assert.deepEqual(await state(cwd, agentDir, b), { enabled: false, override: "inherit", globalEnabled: false });

  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: b }], true);
  assert.deepEqual(await state(cwd, agentDir, b), { enabled: true, override: "load", globalEnabled: false });
  assert.equal((await state(cwd, agentDir, a)).enabled, false);

  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: b }], false);
  assert.deepEqual(projectSettings(cwd).packages, []);
});

test("refuses to write over an unreadable project settings file", async () => {
  const { agentDir, cwd, a } = setup((dir) => dir);
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi/settings.json"), "{ broken");
  new ProjectTrustStore(agentDir).set(cwd, true);
  await assert.rejects(setProjectOverrides(cwd, agentDir, [{ type: "skills", path: a }], false), /Cannot read/);
  assert.equal(readFileSync(join(cwd, ".pi/settings.json"), "utf8"), "{ broken");
});

test("top-level skill: project unload uses absolute path patterns", async () => {
  const { agentDir, cwd, solo } = setup((dir) => dir);
  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: solo }], false);

  assert.deepEqual(projectSettings(cwd).skills, [solo, `-${solo}`]);
  assert.deepEqual(await state(cwd, agentDir, solo), { enabled: false, override: "unload", globalEnabled: true });

  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: solo }], true);
  assert.deepEqual(projectSettings(cwd).skills, []);
  assert.equal((await state(cwd, agentDir, solo)).enabled, true);
});

test("hand-written project entries are read-only", async () => {
  const { agentDir, cwd, a } = setup((dir) => dir);
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({
    packages: [{ source: "../../pkg", autoload: false, skills: ["!**"] }],
  }));
  new ProjectTrustStore(agentDir).set(cwd, true);
  const { resources } = await resolveScopedResources(cwd, agentDir);
  const found = resources.find((r) => r.path === a);
  assert.equal(found.enabled, false);
  assert.equal(found.editable, false);
  await assert.rejects(setProjectOverrides(cwd, agentDir, [{ type: "skills", path: a }], true), /hand-written/);
});

test("global toggle writes +/- entries into user settings like `pi config`", async () => {
  const { agentDir, cwd, a, b, solo } = setup((dir) => dir);
  const globalSettings = () => JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));

  await setGlobalResourceEnabled(cwd, agentDir, { type: "skills", path: a }, false);
  assert.deepEqual(globalSettings().packages[0].skills, ["-skills/pkg-a/SKILL.md"]);
  assert.deepEqual(await state(cwd, agentDir, a), { enabled: false, override: "inherit", globalEnabled: false });
  assert.equal((await state(cwd, agentDir, b)).enabled, true);

  await setGlobalResourceEnabled(cwd, agentDir, { type: "skills", path: a }, true);
  assert.deepEqual(globalSettings().packages[0].skills, ["+skills/pkg-a/SKILL.md"]);
  assert.equal((await state(cwd, agentDir, a)).enabled, true);

  await setGlobalResourceEnabled(cwd, agentDir, { type: "skills", path: solo }, false);
  assert.equal((await state(cwd, agentDir, solo)).globalEnabled, false);
  await assert.rejects(setGlobalResourceEnabled(cwd, agentDir, { type: "skills", path: join(cwd, "nope") }, false), /Not a global resource/);
});

test("built-in extensions switch as builtin:<name> entries, globally and per project", async () => {
  const { agentDir, cwd } = setup((dir) => dir);
  const mcp = async () => (await resolveScopedResources(cwd, agentDir)).resources
    .find((r) => r.type === "extensions" && r.path === "builtin:mcp");
  assert.equal((await mcp()).enabled, true);

  await setGlobalResourceEnabled(cwd, agentDir, { type: "extensions", path: "builtin:mcp" }, false);
  assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).extensions, ["-builtin:mcp"]);
  assert.equal((await mcp()).enabled, false);

  await setProjectOverrides(cwd, agentDir, [{ type: "extensions", path: "builtin:mcp" }], true);
  assert.deepEqual(projectSettings(cwd).extensions, ["+builtin:mcp"]);
  assert.deepEqual({ enabled: (await mcp()).enabled, override: (await mcp()).override }, { enabled: true, override: "load" });

  await setProjectOverrides(cwd, agentDir, [{ type: "extensions", path: "builtin:mcp" }], false);
  assert.deepEqual(projectSettings(cwd).extensions, []);
});

test("removing a global package drops only the project deltas over it", async () => {
  const { dropRemovedPackageDeltas } = await jiti.import("./project-resource-overrides.ts");
  const { agentDir, cwd, a } = setup((dir) => dir);
  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: a }], false);
  const delta = projectSettings(cwd).packages[0];
  const globalSource = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).packages[0];
  // Still installed globally: the delta is live.
  assert.equal(await dropRemovedPackageDeltas(cwd, agentDir, globalSource), false);

  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));
  const copy = join(cwd, ".pi/git/github.com/acme/solo");
  mkdirSync(copy, { recursive: true });
  // A deliberate project package that loads only some resources looks like a delta; it must stay.
  const solo = { source: "git:github.com/acme/solo", autoload: false, skills: ["+skills/a/SKILL.md"] };
  writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({ packages: [delta, solo] }));

  assert.equal(await dropRemovedPackageDeltas(cwd, agentDir, globalSource), true);
  assert.deepEqual(projectSettings(cwd).packages, [solo]);
  assert.equal(existsSync(copy), true);
  assert.equal(await dropRemovedPackageDeltas(cwd, agentDir, "npm:other"), false);
});

test("dropping deltas leaves an unreadable global settings file's projects alone", async () => {
  const { dropRemovedPackageDeltas } = await jiti.import("./project-resource-overrides.ts");
  const { agentDir, cwd, a } = setup((dir) => dir);
  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: a }], false);
  const before = readFileSync(join(cwd, ".pi/settings.json"), "utf8");
  const source = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).packages[0];
  writeFileSync(join(agentDir, "settings.json"), "{ broken");
  assert.equal(await dropRemovedPackageDeltas(cwd, agentDir, source), false);
  assert.equal(readFileSync(join(cwd, ".pi/settings.json"), "utf8"), before);
});

test("with several same-identity project entries the editor follows the last, which pi uses", async () => {
  const { agentDir, cwd, a } = setup((dir) => dir);
  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: a }], false);
  const [delta] = projectSettings(cwd).packages;
  writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({ packages: [delta, { ...delta, skills: undefined }] }));
  assert.deepEqual(await state(cwd, agentDir, a), { enabled: true, override: "inherit", globalEnabled: true });
});

test("a delta written for an older npm version keeps receiving overrides after the global source changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-overrides-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const installed = join(agentDir, "npm/node_modules/foo");
  const f = skill(join(installed, "skills"), "f");
  const g = skill(join(installed, "skills"), "g");
  const setVersion = (version) => {
    writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "foo", version, pi: { skills: ["./skills"] } }));
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [`npm:foo@${version}`] }));
  };
  setVersion("1.0.0");
  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: f }], false);
  setVersion("2.0.0");
  await setProjectOverrides(cwd, agentDir, [{ type: "skills", path: g }], false);

  assert.deepEqual(projectSettings(cwd).packages, [
    { source: "npm:foo@1.0.0", autoload: false, skills: ["-skills/f/SKILL.md", "-skills/g/SKILL.md"] },
  ]);
  assert.equal((await state(cwd, agentDir, f)).enabled, false);
});
}

// === project-groups.test.mjs ===
{
const jiti = createJiti(import.meta.url);
const { projectIdentityKey } = await jiti.import("./project-identity.ts");
const {
  getProjectActivity,
  getRecentProjects,
  orderProjects,
  applyProjectOrderUpdate,
  applyProjectPin,
  projectOrderFits,
  projectDisplayName,
  projectNamesFit,
  isProjectNames,
  MAX_PROJECT_ORDER_KEYS,
  PROJECT_ORDER_MAX_BYTES,
} = await jiti.import("./project-groups.ts");

test("stored project slots survive new activity, hidden projects, and newly discovered projects", () => {
  const a = session("a", "/a", "2026-01-01T00:00:00.000Z");
  const b = session("b", "/b", "2026-01-02T00:00:00.000Z");
  const new1 = session("new1", "/new1", "2026-01-03T00:00:00.000Z");
  const new2 = session("new2", "/new2", "2026-01-04T00:00:00.000Z");
  const stored = [a.projectKey, "hidden", b.projectKey];
  assert.deepEqual(getRecentProjects([b, { ...a, modified: "2099-01-01T00:00:00.000Z" }], stored).map((p) => p.key), [a.projectKey, b.projectKey]);
  const projects = getRecentProjects([a, b, new1, new2], stored);
  assert.deepEqual(projects.map((p) => p.key), [new2.projectKey, new1.projectKey, a.projectKey, b.projectKey]);
  const added = applyProjectOrderUpdate(stored, { addProjects: projects.map((p) => p.key) });
  assert.deepEqual(orderProjects(projects, added), projects, "saving must not change the visible order");
  assert.deepEqual(applyProjectOrderUpdate(added, { addProjects: [...projects.map((p) => p.key), new1.projectKey] }), added);
  assert.ok(added.includes("hidden"));
  assert.deepEqual(stored, [a.projectKey, "hidden", b.projectKey], "pure functions do not mutate inputs");
});

test("pinned projects lead, both groups keep the shared manual order, and unpinning restores the old slot", () => {
  const projects = ["new", "a", "b", "c", "d"].map((key) => ({ key }));
  const order = ["a", "b", "c", "d"];
  const keys = (pins) => orderProjects(projects, order, pins).map((p) => p.key);
  assert.deepEqual(keys([]), ["new", "a", "b", "c", "d"]);
  assert.deepEqual(keys(["d", "b", "gone"]), ["b", "d", "new", "a", "c"], "pin list order is not display order");
  assert.deepEqual(keys(["new", "c"]), ["new", "c", "a", "b", "d"]);
  // A move inside the unpinned group, then unpinning: the pinned key keeps its old slot.
  const moved = applyProjectOrderUpdate(order, { move: "d", before: "a" });
  assert.deepEqual(orderProjects(projects, moved, ["b"]).map((p) => p.key), ["b", "new", "d", "a", "c"]);
  assert.deepEqual(orderProjects(projects, moved, applyProjectPin(["b"], "b", false)).map((p) => p.key), ["new", "d", "a", "b", "c"]);
  const pins = ["x"];
  assert.deepEqual(applyProjectPin(pins, "x", true), ["x"]);
  assert.deepEqual(applyProjectPin(pins, "y", true), ["x", "y"]);
  assert.deepEqual(applyProjectPin(pins, "x", false), []);
  assert.deepEqual(pins, ["x"], "pure functions do not mutate inputs");
});

test("relative moves replay on current state and preserve unrelated moves and hidden slots", () => {
  const stored = ["a", "hidden", "b", "c", "d"];
  const first = applyProjectOrderUpdate(stored, { move: "d", before: "b" });
  const second = applyProjectOrderUpdate(first, { move: "c", before: "a" });
  assert.deepEqual(second, ["c", "a", "hidden", "d", "b"]);
  assert.deepEqual(applyProjectOrderUpdate(second, { move: "c", before: "a" }), second);
  assert.deepEqual(applyProjectOrderUpdate(stored, { move: "a", after: "b" }), ["hidden", "b", "a", "c", "d"]);
  assert.deepEqual(applyProjectOrderUpdate(["old"], { move: "new1", after: "new2", addProjects: ["new1", "new2"] }), ["new2", "new1", "old"]);
  assert.deepEqual(applyProjectOrderUpdate(["old"], { move: "new1", before: "new2" }), ["new1", "new2", "old"]);
});

test("project order caps keys and escaped UTF-8 bytes; add never evicts a saved key", () => {
  const full = Array.from({ length: MAX_PROJECT_ORDER_KEYS }, (_, i) => `key-${i}`);
  assert.equal(projectOrderFits(full), true);
  assert.deepEqual(applyProjectOrderUpdate(full, { addProjects: ["new"] }), full);
  const almostFull = full.slice(0, -1);
  const capped = applyProjectOrderUpdate(almostFull, { addProjects: ["new1", "new2"] });
  assert.deepEqual(capped, ["new2", ...almostFull]);
  assert.deepEqual(orderProjects(["new1", "new2", ...almostFull].map((key) => ({ key })), capped).map((p) => p.key), ["new1", "new2", ...almostFull]);
  const longKeys = Array.from({ length: 500 }, (_, i) => `${i}-` + "\\中".repeat(1000));
  const bytesCapped = applyProjectOrderUpdate(["saved"], { addProjects: longKeys });
  assert.equal(bytesCapped.at(-1), "saved");
  assert.ok(Buffer.byteLength(JSON.stringify(bytesCapped)) <= PROJECT_ORDER_MAX_BYTES);
  assert.deepEqual(applyProjectOrderUpdate(bytesCapped, { addProjects: longKeys }), bytesCapped);
  const moved = applyProjectOrderUpdate(full, { move: "new", before: "key-0" });
  assert.deepEqual(moved.slice(0, 2), ["new", "key-0"]);
  assert.equal(projectOrderFits(moved), true);
  assert.equal(moved.length, 1000);
  const oversizedMove = applyProjectOrderUpdate(["saved"], { move: longKeys[0], after: longKeys[1], addProjects: longKeys });
  assert.equal(projectOrderFits(oversizedMove), true);
  assert.equal(oversizedMove.indexOf(longKeys[0]), oversizedMove.indexOf(longKeys[1]) + 1);
});

function session(id, projectRoot, modified) {
  return {
    id,
    path: `${id}.jsonl`,
    cwd: projectRoot,
    projectRoot,
    projectKey: projectIdentityKey(projectRoot, "win32"),
    created: modified,
    modified,
    messageCount: 1,
    firstMessage: id,
  };
}

test("project display names: trimmed, one line, 80 code points; null or empty clears; stored names must fit", () => {
  assert.equal(projectDisplayName("  Work  "), "Work");
  assert.equal(projectDisplayName("   "), "");
  assert.equal(projectDisplayName(null), "");
  assert.equal(projectDisplayName(undefined), undefined);
  assert.equal(projectDisplayName(42), undefined);
  assert.equal(projectDisplayName("a\nb"), undefined);
  assert.equal(projectDisplayName("a\tb"), undefined);
  assert.equal(projectDisplayName("a".repeat(80)), "a".repeat(80));
  assert.equal(projectDisplayName("a".repeat(81)), undefined);
  // Code points, not UTF-16 units: 80 emoji fit.
  assert.equal(projectDisplayName("😀".repeat(80)), "😀".repeat(80));
  assert.equal(projectDisplayName("😀".repeat(81)), undefined);

  assert.equal(isProjectNames({ "/work/a": "A" }), true);
  assert.equal(isProjectNames({ "/work/a": "" }), false);
  assert.equal(isProjectNames({ "/work/a": 1 }), false);
  assert.equal(isProjectNames(JSON.parse('{"__proto__":"x"}')), false);
  assert.equal(isProjectNames(["x"]), false);

  // Count cap first; then the JSON byte cap (each padded entry is ~611 bytes).
  const names = (count, keyPad = "") => Object.fromEntries(Array.from({ length: count }, (_, i) => [`/${keyPad}${i}`, "a"]));
  assert.equal(projectNamesFit(names(1000)), true);
  assert.equal(projectNamesFit(names(1001)), false);
  const padded = "k".repeat(600);
  assert.equal(projectNamesFit(names(420, padded)), true);
  assert.equal(projectNamesFit(names(430, padded)), false);
});

test("Windows path variants form one recent project using the newest display path", () => {
  const older = session("older", "C:\\Users\\Alex\\Project\\Study\\ELM", "2026-08-12T00:00:00.000Z");
  const newer = session("newer", "c:/users/ALEX/project/study/elm", "2026-08-13T00:00:00.000Z");

  assert.deepEqual(getRecentProjects([older, newer]), [{
    key: older.projectKey,
    root: newer.projectRoot,
  }]);
});

test("awaiting families are separate from running without changing the protective running set", () => {
  const root = session("root", "/project", "2026-01-01T00:00:00.000Z");
  const child = { ...root, id: "child", relation: { kind: "subagent", parentSessionId: "root" } };
  const running = new Set(["root", "child"]);
  const activity = getProjectActivity([root, child], running, new Set(), new Set(["child"]));
  assert.deepEqual(activity.get(root.projectKey), { running: 0, awaiting: 1, unread: 0, error: 0, keepalive: 0 });
  assert.deepEqual([...running], ["root", "child"]);
});

test("running and unread counts aggregate under the stable project identity", () => {
  const first = session("first", "C:\\Users\\Alex\\Project", "2026-08-12T00:00:00.000Z");
  const second = session("second", "c:/users/alex/project/", "2026-08-13T00:00:00.000Z");

  const activity = getProjectActivity(
    [first, second],
    new Set(["first", "second"]),
    new Set(["second"]),
    new Set(),
  );

  assert.deepEqual(activity.get(first.projectKey), { running: 2, awaiting: 0, unread: 1, error: 0, keepalive: 0 });
  assert.equal(activity.size, 1);
});

test("collapsed activity counts a family once even when several members are active", () => {
  const root = session("root", "/project", "2026-01-01T00:00:00.000Z");
  const children = ["child", "grandchild"].map((id) => ({ ...root, id, relation: { kind: "subagent", parentSessionId: "root" } }));
  const activity = getProjectActivity([root, ...children], new Set(["root", "child", "grandchild"]), new Set(["root", "child"]), new Set(), new Set(["root", "child"]), new Set(["root"]));
  assert.deepEqual(activity.get(root.projectKey), { running: 1, awaiting: 0, unread: 1, error: 1, keepalive: 1 });
});
}

// === project-identity.test.mjs ===
{
async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./project-identity.ts");
}

test("Windows project identity ignores full-path casing and separator style", async () => {
  const { projectIdentityKey } = await loadSubject();

  const expected = projectIdentityKey("C:\\Users\\Alex\\Project\\Study\\ELM", "win32");
  assert.equal(projectIdentityKey("c:/users/ALEX/project/study/elm", "win32"), expected);
  assert.equal(projectIdentityKey("c:\\Users\\Alex\\Project\\Study\\.\\ELM\\", "win32"), expected);
});

test("Windows project identity handles UNC casing and separators", async () => {
  const { projectIdentityKey } = await loadSubject();

  assert.equal(
    projectIdentityKey("\\\\Server\\Share\\Team\\Agent", "win32"),
    projectIdentityKey("//server/share/team/AGENT/", "win32"),
  );
});

test("project identity preserves case on case-sensitive platforms", async () => {
  const { projectIdentityKey } = await loadSubject();

  assert.notEqual(
    projectIdentityKey("/Users/Alex/Project", "linux"),
    projectIdentityKey("/users/alex/project", "linux"),
  );
  assert.notEqual(
    projectIdentityKey("/a\\b", "linux"),
    projectIdentityKey("/a/b", "linux"),
  );
});
}
}

// === project-tree.test.mjs ===
{
const { MAX_PROJECTED_TREE_DEPTH, projectTreeForResponse } = await createJiti(import.meta.url).import("./project-tree.ts");

const msg = (id, role, content) => ({ type: "message", id, parentId: null, timestamp: "t", message: { role, content } });
const info = (id) => ({ type: "session_info", id, parentId: null, timestamp: "t", name: "x" });
const model = (id) => ({ type: "model_change", id, parentId: null, timestamp: "t", provider: "test", modelId: "test" });
const node = (entry, children = []) => ({ entry, children });

function findProjectedNode(nodes, id) {
  const pending = [...nodes];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current.entry.id === id) return current;
    pending.push(...current.children);
  }
  return undefined;
}

test("attaches the first branch message preview to the contracted representative", () => {
  const arm1Leaf = node(msg("a2", "assistant", "答一"));
  const arm1 = node(info("s1"), [node(msg("u2", "user", [
    { type: "text", text: "分支一的问题" },
    { type: "image", data: "base64-secret", mimeType: "image/png" },
  ]), [arm1Leaf])]);
  const arm2 = node(msg("u2b", "user", "分支二的问题"), [node(msg("a2b", "assistant", "答二"))]);
  const a1 = node(msg("a1", "assistant", "答"), [arm1, arm2]);
  const root = node(msg("u1", "user", "第一问"), [a1]);

  const [projectedRoot] = projectTreeForResponse([root]);
  const projectedA1 = projectedRoot.children[0];
  assert.equal(projectedA1.entry.id, "a1");
  assert.equal(projectedA1.children[0].entry.id, "a2");
  assert.deepEqual(projectedA1.children[0].compressedEntryIds, ["s1", "u2"]);
  assert.deepEqual(projectedA1.children[0].branchPreview, { entryId: "u2", role: "user", text: "分支一的问题" });
  assert.equal(projectedA1.children[1].entry.id, "a2b");
  assert.deepEqual(projectedA1.children[1].compressedEntryIds, ["u2b"]);
  assert.deepEqual(projectedA1.children[1].branchPreview, { entryId: "u2b", role: "user", text: "分支二的问题" });
  assert.equal(JSON.stringify(projectedRoot).includes("base64-secret"), false);
});

test("does not copy thinking or tool payloads from a compressed assistant label source", () => {
  const assistant = node(msg("a1", "assistant", [
    { type: "thinking", thinking: "thinking-secret" },
    { type: "text", text: "可见回答" },
    { type: "toolCall", id: "tc1", name: "read", arguments: { value: "tool-secret" } },
  ]), [node(info("leaf1"))]);
  const sibling = node(msg("u2", "user", "另一个分支"), [node(info("leaf2"))]);
  const projected = projectTreeForResponse([node(info("root"), [assistant, sibling])]);
  const leaf = findProjectedNode(projected, "leaf1");

  assert.deepEqual(leaf.branchPreview, { entryId: "a1", role: "assistant", text: "可见回答" });
  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes("thinking-secret"), false);
  assert.equal(serialized.includes("tool-secret"), false);
});

test("carries previews through non-message roots in multi-root trees", () => {
  const root1 = node(model("m1"), [node(msg("u1", "user", "第一个问题"), [node(msg("a1", "assistant", "回答一"))])]);
  const root2 = node(info("s2"), [node(msg("u2", "user", "第二个问题"), [node(msg("a2", "assistant", "回答二"))])]);
  const projected = projectTreeForResponse([root1, root2]);

  assert.deepEqual(projected[0].children[0].branchPreview, { entryId: "u1", role: "user", text: "第一个问题" });
  assert.deepEqual(projected[1].children[0].branchPreview, { entryId: "u2", role: "user", text: "第二个问题" });
  assert.deepEqual(projected[0].children[0].compressedEntryIds, ["u1"]);
  assert.deepEqual(projected[1].children[0].compressedEntryIds, ["u2"]);
});

test("normalizes and bounds preview text and labels image-only messages", () => {
  const longText = `  第一行\n\n第二行 ${"x".repeat(80)}`;
  const textArm = node(msg("u1", "user", longText), [node(info("leaf1"))]);
  const imageArm = node(msg("u2", "user", [{ type: "image", data: "secret-image", mimeType: "image/png" }]), [node(info("leaf2"))]);
  const projected = projectTreeForResponse([node(info("root"), [textArm, imageArm])]);
  const textPreview = findProjectedNode(projected, "leaf1").branchPreview;
  const imagePreview = findProjectedNode(projected, "leaf2").branchPreview;

  assert.equal(textPreview.text.startsWith("第一行 第二行 "), true);
  assert.equal(textPreview.text.length, 41);
  assert.equal(textPreview.text.endsWith("…"), true);
  assert.deepEqual(imagePreview, { entryId: "u2", role: "user", text: "[image]" });
  assert.equal(JSON.stringify(projected).includes("secret-image"), false);
});

test("previews leave out terminal styling a model wrote into its reply", () => {
  const arm = node(msg("a1", "assistant", [{ type: "text", text: "\x1b[1mDone\x1b[22m: fixed" }]), [node(info("leaf"))]);
  const preview = findProjectedNode(projectTreeForResponse([node(info("root"), [arm])]), "leaf").branchPreview;
  assert.equal(preview.text, "Done: fixed");
});

test("cuts a preview before an emoji the bound would split", () => {
  const arm = node(msg("u1", "user", `${"x".repeat(39)}😀 tail`), [node(info("leaf"))]);
  const preview = findProjectedNode(projectTreeForResponse([node(info("root"), [arm])]), "leaf").branchPreview;
  assert.equal(preview.text, `${"x".repeat(39)}…`);
});

test("does not copy unknown message roles into previews", () => {
  const unknownRole = `unknown-role-${"x".repeat(80)}`;
  const arm = node(msg("m1", unknownRole, "可见内容"), [node(info("leaf1"))]);
  const sibling = node(msg("u2", "user", "另一个分支"), [node(info("leaf2"))]);
  const projected = projectTreeForResponse([node(info("root"), [arm, sibling])]);
  const preview = findProjectedNode(projected, "leaf1").branchPreview;

  assert.deepEqual(preview, { entryId: "m1", text: "可见内容" });
  assert.equal(JSON.stringify(projected).includes("unknown-role-"), false);
});

test("carries previews through the depth-limit flattening path", () => {
  let deepArm = node(info("prefix"), [node(msg("deep-user", "user", "深层问题"), [node(info("deep-leaf"))])]);
  for (let i = 0; i < MAX_PROJECTED_TREE_DEPTH + 2; i++) {
    deepArm = node(info(`branch-${i}`), [deepArm, node(info(`side-${i}`))]);
  }

  const projected = projectTreeForResponse([deepArm]);
  const leaf = findProjectedNode(projected, "deep-leaf");
  assert.deepEqual(leaf.branchPreview, { entryId: "deep-user", role: "user", text: "深层问题" });
  assert.deepEqual(leaf.compressedEntryIds, ["prefix", "deep-user"]);
  assert.equal(findProjectedNode(projected, "deep-user"), undefined);
});

test("projects signatures out of retained assistant nodes including depth-limit descendants", () => {
  const content = [
    { type: "text", text: "answer", textSignature: "provider-secret" },
    { type: "thinking", thinking: "", thinkingSignature: "provider-secret" },
    { type: "toolCall", id: "call", name: "test", thoughtSignature: "provider-secret", arguments: { thoughtSignature: "keep" } },
  ];
  let root = node(msg("leaf", "assistant", content));
  for (let i = 0; i < MAX_PROJECTED_TREE_DEPTH + 2; i++) {
    root = node(info(`branch-${i}`), [root, node(info(`side-${i}`))]);
  }
  root = node(msg("root", "assistant", content), [root]);
  const original = JSON.stringify(root);
  const projected = projectTreeForResponse([root]);
  assert.equal(JSON.stringify(projected).includes("provider-secret"), false);
  for (const id of ["root", "leaf"]) {
    assert.deepEqual(findProjectedNode(projected, id).entry.message, { role: "assistant" });
  }
  assert.equal(JSON.stringify(root), original);
});

test("retained nodes carry navigation fields and labels, not message or metadata bodies", () => {
  const content = [{ type: "image", data: "image-secret" }, { type: "text", text: "x".repeat(4096) }];
  for (const role of ["user", "assistant", "toolResult"]) {
    const [root] = projectTreeForResponse([{ ...node(msg("m", role, content)), label: "bookmark" }]);
    assert.deepEqual(root.entry, { type: "message", id: "m", timestamp: "t", message: { role } });
    assert.equal(root.label, "bookmark");
    assert.equal(root.branchPreview.text, "x".repeat(40) + "…");
  }
  for (const type of ["compaction", "custom"]) {
    const [root] = projectTreeForResponse([node({ type, id: "meta", timestamp: "t", data: content, summary: "long" })]);
    assert.deepEqual(root.entry, { type, id: "meta", timestamp: "t" });
  }
});

test("linear sessions still project to root + leaf only", () => {
  const root = node(msg("u1", "user", "第一问"), [node(msg("a1", "assistant", "答"))]);
  const [projected] = projectTreeForResponse([root]);
  assert.equal(projected.entry.id, "u1");
  assert.equal(projected.children.length, 1);
  assert.equal(projected.children[0].entry.id, "a1");
});
}
