import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { groupSidebarProjects, folderGroupRowKey } = await jiti.import("./sidebar-folder-groups.ts");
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
