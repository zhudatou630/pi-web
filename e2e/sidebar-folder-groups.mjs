import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

export async function checkSidebarFolderGroups(browser, base, agentDir, writeTask) {
  const batch = join(agentDir, "batch-a");
  const taskA = join(batch, "task-a");
  const taskB = join(batch, "task-b");
  const taskC = join(batch, "task-c");
  const outside = join(agentDir, "batch-a-other", "outside-task");
  writeTask("e2e-folder-a", taskA, "Folder task A");
  // Opening a session may append runtime metadata; check the untouched sibling byte for byte.
  const original = writeTask("e2e-folder-b", taskB, "Folder task B");
  const originalBytes = readFileSync(original, "utf8");
  writeTask("e2e-folder-outside", outside, "Outside task");
  const start = () => browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "en-US" });
  const page = await start();
  const peer = await start();
  try {
    await fetch(`${base}/api/sessions?force=1`);
    await Promise.all([page, peer].map((tab) => tab.goto(`${base}/?session=e2e-folder-outside`)));
    const project = (tab, path) => tab.locator(".workspace-list-row > button").and(tab.getByRole("button", { name: basename(path), exact: true }));
    const group = (tab, expanded) => tab.locator(".sidebar-folder-group").and(tab.getByRole("button", { name: "batch-a", expanded }));
    const manage = async (tab) => {
      await tab.getByRole("button", { name: "Group and filter" }).click();
      await tab.getByRole("menuitem", { name: "Folder groups…" }).click();
    };
    await project(peer, taskA).waitFor();
    await manage(page);
    await page.getByRole("button", { name: "Add folder" }).click();
    await page.locator("#directory-path").fill(batch);
    await page.getByRole("button", { name: "Select this folder" }).click();
    const dialog = page.getByRole("dialog", { name: "Folder groups" });
    await dialog.getByRole("button", { name: /^Remove folder group:/ }).waitFor();
    await dialog.getByRole("button", { name: "Close" }).click();
    await group(page, false).waitFor();
    await group(peer, false).waitFor(); // Different context: wait for the real sidebar poll.
    await project(peer, taskA).waitFor({ state: "hidden" });
    await project(peer, outside).waitFor();

    await group(page, false).click();
    await project(page, taskA).waitFor();
    await project(page, taskB).waitFor();
    writeTask("e2e-folder-c", taskC, "Folder task C");
    await project(page, taskC).waitFor({ timeout: 20_000 });
    await project(page, taskA).click();
    await page.getByRole("button", { name: "Folder task A", exact: true }).click();
    await page.waitForURL(/session=e2e-folder-a/);
    const catalogue = await (await fetch(`${base}/api/sessions`)).json();
    assert.equal(catalogue.sessions.find(({ id }) => id === "e2e-folder-a").cwd, taskA);

    await group(page, true).click();
    await page.reload();
    await group(page, false).waitFor();
    await project(page, taskA).waitFor({ state: "hidden" });
    await manage(page);
    await dialog.getByRole("button", { name: /^Remove folder group:/ }).click();
    await dialog.getByRole("button", { name: /^Remove folder group:/ }).waitFor({ state: "hidden" });
    await dialog.getByRole("button", { name: "Close" }).click();
    await group(peer, false).waitFor({ state: "hidden" });
    await project(peer, taskA).waitFor();
    assert.equal(readFileSync(original, "utf8"), originalBytes);
  } finally {
    await page.close();
    await peer.close();
  }
  console.log("PASS: sidebar folder groups add, sync across browsers, include new tasks, survive reload, and remove without modifying sessions");
}
