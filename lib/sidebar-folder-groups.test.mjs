import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { groupSidebarProjects, folderGroupRowKey, folderGroupDisplayLabels } = await jiti.import("./sidebar-folder-groups.ts");
const { normalizeFolderGroupRoot, folderGroupPathKey } = await jiti.import("./sidebar-folder-group-path.ts");
const { projectIdentityKey } = await jiti.import("./project-identity.ts");

const rule = (root, platform = "linux") => ({ root, key: projectIdentityKey(root, platform) });
const project = (key) => ({ key });

test("explicit folder groups are reversible, pinned projects stay at the top, and group order does not depend on member order", () => {
  const broad = rule("/runs/batch");
  const nested = rule("/runs/batch/special");
  const empty = rule("/runs/empty");
  const inside = project("/runs/batch/one");
  const atRoot = project("/runs/batch");
  const child = project("/runs/batch/special/deep");
  const sibling = project("/runs/batch-other/one");
  const pinned = project("/runs/batch/special/pinned");
  const input = [child, inside, sibling, atRoot, pinned];
  const rules = [broad, empty, nested];
  assert.deepEqual(groupSidebarProjects(input, rules, [pinned.key]), [
    { project: pinned }, { group: broad, projects: [inside, atRoot] },
    { group: nested, projects: [child] }, { project: sibling },
  ]);
  assert.deepEqual(groupSidebarProjects(input, [], []).map((row) => row.project), input);
  assert.notEqual(folderGroupRowKey(broad.key), atRoot.key);
});

test("future projects and normalized Windows drive/UNC identities match by directory segment", () => {
  for (const root of ["D:/Runs/Batch/", "//Server/Share/Runs/Batch/"]) {
    const group = rule(root, "win32");
    const task = project(projectIdentityKey(root.toLowerCase() + "NewTask", "win32"));
    const sibling = project(group.key + "-other");
    assert.deepEqual(groupSidebarProjects([task, sibling], [group], []), [
      { group, projects: [task] }, { project: sibling },
    ]);
  }
});

test("folderGroupDisplayLabels uses basename when unique and adds the shortest distinguishing parent segments on collisions", () => {
  assert.equal(folderGroupDisplayLabels([]).size, 0);
  const unique = rule("/work/batch-a");
  const first = rule("/work/exp-1/runs");
  const second = rule("/work/exp-2/runs");
  const shallow = rule("/eval");
  const nested = rule("/data/eval");
  const deepA = rule("/data/alpha/2026/eval");
  const deepB = rule("/data/beta/2026/eval");
  const labels = folderGroupDisplayLabels([unique, first, second, shallow, nested, deepA, deepB]);
  assert.equal(labels.get(unique.key), "batch-a");
  assert.equal(labels.get(first.key), "exp-1/runs");
  assert.equal(labels.get(second.key), "exp-2/runs");
  assert.equal(labels.get(shallow.key), "eval");
  assert.equal(labels.get(nested.key), "data/eval");
  assert.equal(labels.get(deepA.key), "alpha/2026/eval");
  assert.equal(labels.get(deepB.key), "beta/2026/eval");

  const winC = rule("C:\\Alpha\\Runs", "win32");
  const winD = rule("D:\\Alpha\\Runs", "win32");
  const winLabels = folderGroupDisplayLabels([winC, winD]);
  assert.equal(winLabels.get(winC.key), "C:/Alpha/Runs");
  assert.equal(winLabels.get(winD.key), "D:/Alpha/Runs");

  const uncA = rule("\\\\ServerA\\Share\\Runs", "win32");
  const uncB = rule("\\\\ServerB\\Share\\Runs", "win32");
  const uncLabels = folderGroupDisplayLabels([uncA, uncB]);
  assert.equal(uncLabels.get(uncA.key), "ServerA/Share/Runs");
  assert.equal(uncLabels.get(uncB.key), "ServerB/Share/Runs");
});

test("normalizeFolderGroupRoot and folderGroupPathKey normalize dot segments and reject roots or bare UNC hosts", () => {
  assert.equal(normalizeFolderGroupRoot("/work/a/../batch/.", "linux"), "/work/batch");
  assert.equal(folderGroupPathKey("/work/a/../batch/", "linux"), "/work/batch");
  assert.equal(normalizeFolderGroupRoot("/", "linux"), undefined);
  assert.equal(normalizeFolderGroupRoot("/a/..", "linux"), undefined);
  assert.equal(normalizeFolderGroupRoot("relative/path", "linux"), undefined);

  assert.equal(normalizeFolderGroupRoot("D:/Runs/Batch/.", "win32"), "D:\\Runs\\Batch");
  assert.equal(folderGroupPathKey("D:/Runs/Batch/.", "win32"), "d:\\runs\\batch");
  assert.equal(normalizeFolderGroupRoot("\\\\Server\\Share\\Runs\\.", "win32"), "\\\\Server\\Share\\Runs");
  assert.equal(folderGroupPathKey("\\\\Server\\Share\\Runs\\", "win32"), "\\\\server\\share\\runs");
  for (const invalid of ["C:\\", "C:/", "\\\\server", "\\\\server\\", "\\\\server\\share", "\\\\server\\share\\", "\\relative"]) {
    assert.equal(normalizeFolderGroupRoot(invalid, "win32"), undefined, invalid);
    assert.equal(folderGroupPathKey(invalid, "win32"), undefined, invalid);
  }
});
