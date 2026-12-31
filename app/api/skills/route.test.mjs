import assert from "node:assert/strict";
import { makeJiti, makeTempDir, jsonReq, readJson } from "../../../lib/__fixtures__/test-helpers.mjs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = makeTempDir(after, "pi-web-skills-route-agent-");
process.env.PI_CODING_AGENT_DIR = testAgentDir;

const jiti = makeJiti(import.meta.url, { moduleCache: false });
const { GET, PATCH } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");

after(() => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

const patch = (body) => PATCH(jsonReq("/api/skills", "PATCH", body));
const get = (cwd) => GET(jsonReq(`/api/skills?${new URLSearchParams({ cwd })}`, "GET"));

test("skill search ranks exact API counts before formatting rounded labels", async (t) => {
  const { POST } = await jiti.import("./search/route.ts");
  t.mock.method(globalThis, "fetch", async () => Response.json({ skills: [
    { source: "owner/repo", name: "low", installs: 1151 },
    { source: "owner/repo", name: "high", installs: 1249 },
  ] }));
  const { results } = await (await POST(jsonReq("/api/skills/search", "POST", { query: "test" }))).json();
  assert.deepEqual(results.map((r) => [r.package, r.installs]), [["owner/repo@high", "1.2K installs"], ["owner/repo@low", "1.2K installs"]]);
});

test("skill search ranks CLI counts including commas and singular installs", async (t) => {
  const mock = join(makeTempDir(t), "npx.mjs");
  const stdout = ["owner/repo@one  1 install", "owner/repo@many  1.2K installs", "owner/repo@most  1,234 installs"].join("\n");
  await writeFile(mock, `export async function runNpx() { return { stdout: ${JSON.stringify(stdout)}, stderr: "" }; }`);
  const cli = makeJiti(import.meta.url, { tsconfigPaths: false, moduleCache: false, alias: { "@/lib/npx": mock, "@": process.cwd() } });
  const { POST } = await cli.import("./search/route.ts");
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const { results } = await (await POST(jsonReq("/api/skills/search", "POST", { query: "test" }))).json();
  assert.deepEqual(results.map((r) => r.installs), ["1,234 installs", "1.2K installs", "1 install"]);
});

test("PATCH /api/skills requires cwd", async () => {
  const response = await patch({ filePath: "/tmp/SKILL.md", disableModelInvocation: true });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "cwd required" });
});

test("PATCH /api/skills toggles a loaded skill whose realpath is outside allowed roots", async (t) => {
  const cwd = makeTempDir(t, "pi-web-skills-route-cwd-");
  allowFileRoot(cwd);

  const realDir = makeTempDir(t, "pi-web-skills-route-real-");
  await writeFile(
    join(realDir, "SKILL.md"),
    "---\nname: linked-skill\ndescription: Demo skill\n---\nBody.\n",
  );

  const skillsDir = join(testAgentDir, "skills");
  await mkdir(skillsDir, { recursive: true });
  await symlink(realDir, join(skillsDir, "linked-skill"));

  const listed = await get(cwd);
  assert.equal(listed.status, 200);
  const skill = (await listed.json()).skills.find((item) => item.name === "linked-skill");
  assert.ok(skill, "expected GET to list the symlinked skill");

  const outsider = join(cwd, "not-a-skill.md");
  await writeFile(outsider, "nope\n");
  const denied = await patch({ cwd, filePath: outsider, disableModelInvocation: true });
  assert.equal(denied.status, 403);

  const toggled = await patch({ cwd, filePath: skill.filePath, disableModelInvocation: true });
  assert.equal(toggled.status, 200);
  assert.deepEqual(await toggled.json(), { success: true });
  assert.match(await readFile(join(realDir, "SKILL.md"), "utf8"), /disable-model-invocation: true/);
});

test("PATCH /api/skills refuses a skill shipped by a package and leaves its file untouched", async (t) => {
  const cwd = makeTempDir(t, "pi-web-skills-route-cwd-");
  allowFileRoot(cwd);

  const pkgDir = makeTempDir(t, "pi-web-skills-route-pkg-");
  const skillFile = join(pkgDir, "skills", "packaged-skill", "SKILL.md");
  const original = "---\nname: packaged-skill\ndescription: Shipped by a package\n---\nBody.\n";
  await mkdir(join(pkgDir, "skills", "packaged-skill"), { recursive: true });
  await writeFile(skillFile, original);
  await writeFile(join(testAgentDir, "settings.json"), JSON.stringify({ packages: [pkgDir] }));
  t.after(() => rm(join(testAgentDir, "settings.json"), { force: true }));

  const listed = await get(cwd);
  const skill = (await listed.json()).skills.find((item) => item.name === "packaged-skill");
  assert.equal(skill?.sourceInfo.origin, "package");

  const refused = await patch({ cwd, filePath: skill.filePath, disableModelInvocation: true });
  assert.equal(refused.status, 409);
  assert.equal(await readFile(skillFile, "utf8"), original);
});

test("a skill switched off globally stays listed and can be switched back on", async (t) => {
  const cwd = makeTempDir(t, "pi-web-skills-route-cwd-");
  allowFileRoot(cwd);
  const dir = join(testAgentDir, "skills", "switchable-skill");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), "---\nname: switchable-skill\ndescription: Demo\n---\nBody.\n");
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(join(testAgentDir, "settings.json"), { force: true }));

  const list = async () => (await (await get(cwd)).json())
    .skills.find((item) => item.name === "switchable-skill");
  const before = await list();
  assert.equal(before.enabled, true);
  assert.equal(before.globalEnabled, true);

  assert.equal((await patch({ cwd, filePath: before.filePath, enabled: false })).status, 200);
  const off = await list();
  assert.ok(off, "a switched-off skill must still be listed");
  assert.equal(off.enabled, false);
  assert.equal(off.globalEnabled, false);
  assert.equal(off.description, "Demo");

  assert.equal((await patch({ cwd, filePath: off.filePath, enabled: true })).status, 200);
  assert.equal((await list()).globalEnabled, true);
});

test("GET /api/skills?filePath= returns a loaded skill's text and refuses any other file", async (t) => {
  const cwd = makeTempDir(t, "pi-web-skills-content-cwd-");
  allowFileRoot(cwd);
  const skillDir = join(testAgentDir, "skills", "content-skill");
  await mkdir(skillDir, { recursive: true });
  t.after(() => rm(skillDir, { recursive: true, force: true }));
  const text = "---\nname: content-skill\ndescription: Shows its body\n---\n# Steps\n\nDo it.\n";
  await writeFile(join(skillDir, "SKILL.md"), text);

  const url = (filePath) => `http://localhost/api/skills?cwd=${encodeURIComponent(cwd)}&filePath=${encodeURIComponent(filePath)}`;
  assert.deepEqual(await readJson(await GET(new Request(url(join(skillDir, "SKILL.md"))))), [200, { content: text }]);

  const outsider = join(cwd, "secret.md");
  await writeFile(outsider, "secret\n");
  const denied = await GET(new Request(url(outsider)));
  assert.equal(denied.status, 404);
});

test("a package skill re-enabled by a project delta stays in its package's group", async (t) => {
  const { trustProject } = await jiti.import("../../../lib/project-trust.ts");
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-skills-route-cwd-"));
  allowFileRoot(cwd);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const pkgDir = makeTempDir(t, "pi-web-skills-route-pkg-");
  for (const name of ["kept-off", "turned-on"]) {
    await mkdir(join(pkgDir, "skills", name), { recursive: true });
    await writeFile(join(pkgDir, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`);
  }
  await mkdir(join(cwd, ".pi", "skills", "own-skill"), { recursive: true });
  await writeFile(join(cwd, ".pi", "skills", "own-skill", "SKILL.md"), "---\nname: own-skill\ndescription: d\n---\n");
  await writeFile(join(testAgentDir, "settings.json"), JSON.stringify({ packages: [{ source: pkgDir, skills: [] }] }));
  t.after(() => rm(join(testAgentDir, "settings.json"), { force: true }));
  t.after(() => rm(join(testAgentDir, "trust.json"), { force: true }));
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({
    packages: [{ source: pkgDir, autoload: false, skills: ["+skills/turned-on/SKILL.md"] }],
  }));
  trustProject(cwd, testAgentDir);

  const skills = (await (await get(cwd)).json()).skills;
  const byName = Object.fromEntries(skills.map((skill) => [skill.name, skill]));
  assert.equal(byName["turned-on"].enabled, true);
  assert.equal(byName["kept-off"].enabled, false);
  // One package, one source: the project delta must not split it into a second group.
  assert.equal(byName["turned-on"].sourceInfo.source, byName["kept-off"].sourceInfo.source);
  assert.equal(byName["turned-on"].sourceInfo.scope, "user");
  // A skill that exists only in this project keeps its project scope.
  assert.equal(byName["own-skill"].sourceInfo.scope, "project");
});

test("PATCH /api/skills refuses a read-only skill file with a code the panel can show (#2015)", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const { chmod } = await import("node:fs/promises");
  const cwd = makeTempDir(t, "pi-web-skills-route-readonly-cwd-");
  allowFileRoot(cwd);
  const skillDir = join(testAgentDir, "skills", "read-only-skill");
  await mkdir(skillDir, { recursive: true });
  const file = join(skillDir, "SKILL.md");
  const content = "---\nname: read-only-skill\ndescription: Read-only demo\n---\nBody.\n";
  await writeFile(file, content);
  await chmod(file, 0o444);
  t.after(() => chmod(file, 0o644));

  const skill = (await (await get(cwd)).json()).skills.find((item) => item.name === "read-only-skill");
  assert.ok(skill);
  assert.deepEqual(
    await readJson(await patch({ cwd, filePath: skill.filePath, disableModelInvocation: true })),
    [409, { error: "Skill file is read-only", code: "read_only" }],
  );
  assert.equal(await readFile(file, "utf8"), content);
});
