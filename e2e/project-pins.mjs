import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
assert.ok(!existsSync(join(root, ".next/dev/lock")), "Use a checkout without an active dev server");
const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
const base = `http://127.0.0.1:${port}`;
const agentDir = mkdtempSync(join(tmpdir(), "pi-web-e2e-project-pins-"));
const sessionDir = join(agentDir, "sessions", "fixture");
const primary = join(agentDir, "primary-project");
const secondary = join(agentDir, "secondary-project");
const timestamp = "2026-08-23T00:00:00.000Z";
const primaryId = "e2e-primary";
let server;
let browser;
try {
  mkdirSync(sessionDir, { recursive: true });
  for (const [id, cwd] of [[primaryId, primary], ["e2e-secondary", secondary]]) {
    mkdirSync(cwd);
    const header = { type: "session", version: 3, id, timestamp, cwd };
    const user = { type: "message", id: "user", parentId: null, timestamp, message: { role: "user", content: id } };
    writeFileSync(join(sessionDir, `2026-08-23T00-00-00-000Z_${id}.jsonl`), [header, user].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  }
  server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "dev", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_WEB_PASSWORD: "", NEXT_TELEMETRY_DISABLED: "1" },
    stdio: "inherit",
  });
  server.on("error", (error) => { throw error; });
  const deadline = Date.now() + 120_000;
  let sessions;
  while (!sessions) {
    assert.equal(server.exitCode, null, "Server exited before readiness");
    assert.ok(Date.now() < deadline, "Server readiness timed out");
    const response = await fetch(`${base}/api/sessions`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (response?.ok) ({ sessions } = await response.json());
    else await delay(250);
  }
  const keyFor = (cwd) => sessions.find((session) => session.cwd === cwd).projectKey;
  const saved = await fetch(`${base}/api/sessions`, { method: "PATCH", body: JSON.stringify({ addProjects: [keyFor(primary), keyFor(secondary)] }) });
  assert.equal(saved.status, 200);

  browser = await chromium.launch();
  const options = { viewport: { width: 1280, height: 800 }, locale: "en-US" };
  const page = await browser.newPage(options);
  const other = await browser.newPage(options);
  const url = `${base}/?session=${primaryId}`;
  const waitForOrder = (tab, roots) => tab.waitForFunction((roots) => {
    const actual = Array.from(document.querySelectorAll(".workspace-list-row > button[title]"), (row) => row.title);
    return JSON.stringify(actual) === JSON.stringify(roots);
  }, roots, { timeout: 15_000 });
  await Promise.all([page.goto(url), other.goto(url)]);
  await Promise.all([page, other].map((tab) => waitForOrder(tab, [primary, secondary])));
  const row = page.locator(".workspace-list-row").filter({ has: page.getByTitle(secondary, { exact: true }) });
  await row.hover();
  const trigger = row.getByRole("button", { name: "Project actions" });
  await trigger.click();
  await page.getByRole("menuitem", { name: "Pin project", exact: true }).click();
  await Promise.all([page, other].map((tab) => waitForOrder(tab, [secondary, primary])));
  await page.reload();
  await waitForOrder(page, [secondary, primary]);
  await row.getByRole("img", { name: "Pinned project" }).waitFor();
  await page.evaluate(() => {
    localStorage.setItem("pi-sidebar-single-project", "true");
    window.dispatchEvent(new Event("pi-sidebar-single-project-changed"));
  });
  await page.locator(".workspace-list-row").getByTitle(primary, { exact: true }).click();
  const choices = page.getByRole("menuitemradio");
  await choices.first().waitFor();
  assert.deepEqual(await choices.allTextContents(), ["secondary-project", "primary-project"]);
  await choices.first().click();
  await row.getByRole("img", { name: "Pinned project" }).waitFor();
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Unpin project", exact: true }).click();
  await waitForOrder(other, [primary, secondary]);
  console.log("PASS: project pin, live browser sync, reload, single-project switcher, and unpin");
} finally {
  await browser?.close();
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    const forceKill = setTimeout(() => server.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(forceKill);
  }
  rmSync(agentDir, { recursive: true, force: true });
}
