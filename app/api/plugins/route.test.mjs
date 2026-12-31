import assert from "node:assert/strict";
import { makeJiti, makeTempDir, jsonReq } from "../../../lib/__fixtures__/test-helpers.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

const root = makeTempDir(after, "pi-web-plugin-route-");
const agentDir = join(root, "agent");
const cwd = join(root, "project");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
await mkdir(join(agentDir, "extensions"), { recursive: true });
await mkdir(cwd);
await writeFile(join(agentDir, "extensions", "rtk.ts"), "export default () => {};\n");

const jiti = makeJiti(import.meta.url);
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { GET, POST } = await jiti.import("./route.ts");
allowFileRoot(cwd);

after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

test("lists auto-discovered top-level extensions", async () => {
  const response = await GET(new Request(`http://localhost/api/plugins?cwd=${encodeURIComponent(cwd)}`));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body.packages, []);
  assert.deepEqual(body.standaloneExtensions, [{
    kind: "extension", name: "rtk", path: join(agentDir, "extensions", "rtk.ts"),
    relativePath: "extensions/rtk.ts", scope: "global", enabled: true, globalEnabled: true,
    projectOverride: "inherit",
  }]);
  assert.equal(body.totals.extensions, 1);
});

for (const source of ["git:github.com/owner/repo@feature/foo", "https://github.com/owner/repo.git#feature/foo"]) test(`lists the configured git branch including its slash: ${source}`, async () => {
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [source] }));
  const { packages } = await (await GET(jsonReq(`/api/plugins?cwd=${encodeURIComponent(cwd)}`, "GET"))).json();
  assert.equal(packages[0].configuredVersion, "feature/foo");
  assert.equal(packages[0].canCheckForUpdates, false);
});

const post = (body) => POST(jsonReq("/api/plugins", "POST", { cwd, ...body }));

test("switches a single package skill globally without touching the rest of the package", async () => {
  const pkg = join(root, "pkg");
  for (const name of ["kept", "dropped"]) {
    await mkdir(join(pkg, "skills", name), { recursive: true });
    await writeFile(join(pkg, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\nx\n`);
  }
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg] }));
  const dropped = join(pkg, "skills", "dropped", "SKILL.md");

  const response = await post({ action: "disable-resource", kind: "skill", path: dropped });
  assert.equal(response.status, 200);
  const skills = (await response.json()).packages[0].resources.filter((resource) => resource.kind === "skill");
  assert.deepEqual(
    skills.map((resource) => [resource.name, resource.globalEnabled]).sort(),
    [["dropped", false], ["kept", true]],
  );

  // Only the four resource kinds map to a settings key.
  assert.equal((await post({ action: "enable-resource", kind: "constructor", path: dropped })).status, 400);
});

test("package toggles match trimmed sources without rewriting their spelling", async () => {
  const path = join(agentDir, "settings.json");
  const source = `  ${join(root, "padded")}  `;
  await writeFile(path, JSON.stringify({ packages: [source] }));
  for (const action of ["disable", "enable"]) {
    const response = await post({ action, source: source.trim() });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).packages[0].disabled, action === "disable");
    const { packages } = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(packages, [action === "disable" ? { source, extensions: [], skills: [], prompts: [], themes: [] } : source]);
  }
});

test("package toggles distinguish a missing package from unreadable settings", async () => {
  const path = join(agentDir, "settings.json");
  for (const [settings, status, message] of [
    ['{"packages":[]}', 404, /No matching package found/],
    ['{"packages":[', 500, /Cannot read .*settings.json/],
  ]) {
    await writeFile(path, settings);
    for (const action of ["enable", "disable"]) {
      const response = await post({ action, source: "npm:missing" });
      assert.equal(response.status, status);
      assert.match((await response.json()).error, message);
      assert.equal(await readFile(path, "utf8"), settings);
    }
  }
  await writeFile(path, "{}");
});

test("package toggles report queued settings write errors", async (t) => {
  const { SettingsManager } = await jiti.import("@earendil-works/pi-coding-agent");
  const source = "npm:configured";
  const settings = SettingsManager.fromStorage({
    withLock(scope, update) {
      const content = scope === "global" ? JSON.stringify({ packages: [source] }) : undefined;
      if (update(content) !== undefined) throw new Error("disk full");
    },
  });
  t.mock.method(SettingsManager, "create", () => settings);
  const response = await post({ action: "disable", source });
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /Cannot write .*disk full/);
});

test("removes and updates local packages by the relative path their settings store", async () => {
  const settingsPath = (scope) => join(scope === "project" ? join(cwd, ".pi") : agentDir, "settings.json");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  const { trustProject } = await jiti.import("../../../lib/project-trust.ts");
  await writeFile(settingsPath("project"), "{}");
  trustProject(cwd, agentDir);
  await mkdir(join(root, "local-pkg"));
  // Settings resolve against <agentDir> or <cwd>/.pi, never the cwd pi resolves its input from.
  for (const [scope, source] of [["global", "../local-pkg"], ["project", "../../local-pkg"], ["global", pathToFileURL(join(root, "local-pkg")).href]]) {
    await writeFile(settingsPath("global"), "{}");
    await writeFile(settingsPath("project"), "{}");
    await writeFile(settingsPath(scope), JSON.stringify({ packages: [source] }));

    const updated = await post({ action: "update", source, scope });
    assert.equal(updated.status, 200, JSON.stringify(await updated.clone().json()));
    const removed = await post({ action: "remove", source, scope });
    assert.equal(removed.status, 200, source);
    assert.deepEqual((await removed.json()).packages, []);
    assert.deepEqual(JSON.parse(await readFile(settingsPath(scope), "utf8")).packages, []);
    assert.equal((await post({ action: "remove", source, scope })).status, 404, source);
  }
});
