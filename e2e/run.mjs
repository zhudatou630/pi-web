// Adapted from @Nuctori's script-style CI/E2E fixtures in PR #617 (issue #599).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { checkExtensionDialogs, extensionSource } from "./extension-dialog.mjs";
import { checkChatAppearance, checkMarkdownLayoutAnchor, markdownLayoutFixture } from "./chat-appearance.mjs";
import { checkSidebarFolderGroups } from "./sidebar-folder-groups.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.env.E2E_SERVER_MODE || "dev";
assert.ok(mode === "dev" || mode === "start", "E2E_SERVER_MODE must be dev or start");
assert.ok(mode !== "dev" || !existsSync(join(root, ".next/dev/lock")), "Use a checkout without an active dev server");
const artifacts = join(root, "test-results/e2e");
mkdirSync(artifacts, { recursive: true });
const agentDir = mkdtempSync(join(tmpdir(), "pi-web-e2e-"));
const project = join(agentDir, "project");
const sessionDir = join(agentDir, "sessions", "e2e");
mkdirSync(project);
mkdirSync(sessionDir, { recursive: true });
const timestamp = "2026-08-23T00:00:00.000Z";
const LONG = "e2e-long-session";
const BRANCH = "e2e-branch-session";
const RICH = "e2e-rich-session";
const COMPACTED = "e2e-compacted-session";
const MARKDOWN_LAYOUT = "e2e-markdown-layout-session";
// Default window and older pages are 200 entries (see the /context route).
const PAGE = 200;
const text = (i) => `E2E message ${String(i).padStart(4, "0")}`;
const ids = (start, end) => Array.from({ length: end - start }, (_, i) => `e${start + i}`);

function message(id, parentId, role, content) {
  return { type: "message", id, parentId, timestamp, message: { role, content } };
}

function writeSession(id, entries, cwd = project) {
  const header = { type: "session", version: 3, id, timestamp, cwd };
  const path = join(sessionDir, `2026-08-23T00-00-00-000Z_${id}.jsonl`);
  writeFileSync(path, [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return path;
}

let server;
let serverExited;
let browser;
let page;
let context;
let serverError;
const serverLog = createWriteStream(join(artifacts, "server.log"));
const interrupt = () => {
  process.exitCode = 1;
  server?.kill("SIGTERM");
  void browser?.close().catch(() => {});
};
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

try {
  // Seed before startup so the first catalogue scan sees every fixture.
  mkdirSync(join(agentDir, "extensions"));
  writeFileSync(join(agentDir, "extensions", "e2e-dialog.js"), extensionSource);
  const longEntries = Array.from({ length: 5000 }, (_, i) =>
    message(`e${i}`, i ? `e${i - 1}` : null, i % 2 ? "assistant" : "user", text(i)));
  longEntries.splice(1, 0, message("alternate", "e0", "user", "E2E alternate history branch"));
  writeSession(LONG, longEntries);
  writeSession(BRANCH, [
    message("root", null, "user", "Branch root"),
    message("old", "root", "assistant", "Inactive branch answer"),
    message("new", "root", "assistant", "Active branch answer"),
  ]);
  const toolResult = message("result", "call", "toolResult", [{ type: "text", text: "E2E tool output" }]);
  Object.assign(toolResult.message, { toolCallId: "t1", toolName: "bash", isError: false });
  writeFileSync(join(project, "report.html"), `<h1>Preview ready</h1><!--${"x".repeat(300 * 1024)}-->`);
  const richEntries = [
    message("user", null, "user", "Render **E2E markdown**"),
    message("call", "user", "assistant", [
      { type: "thinking", thinking: "" },
      { type: "thinking", thinking: "E2E intermediate reasoning\nIntermediate thinking details." },
      { type: "text", text: "E2E process paragraph." },
      { type: "toolCall", id: "t1", name: "bash", arguments: { command: "echo E2E tool output" } },
    ]),
    toolResult,
    message("answer", "result", "assistant", [
      { type: "thinking", thinking: "" },
      { type: "thinking", thinking: "E2E follow-up reasoning\nFollow-up thinking details." },
      { type: "text", text: "E2E process note" },
      { type: "thinking", thinking: "E2E final reasoning\nFinal thinking details." },
      { type: "text", text:
        "E2E final answer\n```js\nconsole.log('E2E code');\n```\n\n"
        + "E2E answer paragraph.\n\n".repeat(20)
        + "## E2E reading position\n\n"
        + "E2E answer paragraph.\n\n".repeat(20) + "[report](./report.html)",
      },
    ]),
  ];
  Object.assign(richEntries.at(-1).message, { provider: "test", model: "E2E Model" });
  writeSession(RICH, richEntries);
  writeSession(MARKDOWN_LAYOUT, [
    message("prompt", null, "user", "Read later Markdown blocks"),
    message("answer", "prompt", "assistant", [{ type: "text", text: markdownLayoutFixture }]),
  ]);
  // The default page starts at compaction, with its user prompt outside it; a later prompt gives the outline two rows.
  const compactedEntries = [
    message("compacted-user", null, "user", "E2E prompt outside the compacted page"),
    { type: "compaction", id: "compact", parentId: "compacted-user", timestamp, summary: "E2E compaction anchor", firstKeptEntryId: "compacted-user", tokensBefore: 100 },
  ];
  const steps = (PAGE - 4) / 2;
  for (let i = 0; i < steps; i++) {
    compactedEntries.push(message(`call${i}`, compactedEntries.at(-1).id, "assistant", [
      { type: "toolCall", id: `t${i}`, name: "bash", arguments: { command: `echo step${i}` } },
    ]));
    const result = message(`result${i}`, `call${i}`, "toolResult", [{ type: "text", text: `step${i}` }]);
    Object.assign(result.message, { toolCallId: `t${i}`, toolName: "bash", isError: false });
    compactedEntries.push(result);
  }
  compactedEntries.push(message("answer", `result${steps - 1}`, "assistant", [{ type: "text", text:
    "E2E compacted answer paragraph.\n\n".repeat(20)
    + "## E2E compacted heading\n\n"
    + "E2E compacted answer paragraph.\n\n".repeat(20),
  }]));
  compactedEntries.push(message("later", "answer", "user", "E2E later prompt"));
  compactedEntries.push(message("later-answer", "later", "assistant", [{ type: "text", text: "E2E later answer" }]));
  writeSession(COMPACTED, compactedEntries);

  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  const base = `http://127.0.0.1:${port}`;
  const entry = mode === "start" ? "bin/next-server.js" : "node_modules/next/dist/bin/next";
  server = spawn(process.execPath, [join(root, entry), mode, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_WEB_PASSWORD: "", NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.once("error", (error) => { serverError = error; });
  serverExited = once(server, "exit");
  server.stdout.pipe(serverLog, { end: false });
  server.stderr.pipe(serverLog, { end: false });

  async function api(path, status = 200) {
    const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(30_000) });
    assert.equal(response.status, status, path);
    return response.json();
  }

  const deadline = Date.now() + 120_000;
  while (true) {
    if (serverError) throw serverError;
    assert.equal(server.exitCode, null, "Server exited before readiness; see server.log");
    const response = await fetch(`${base}/api/sessions`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (response?.ok) {
      const { sessions } = await response.json();
      assert.deepEqual(sessions.map((session) => session.id).sort(), [LONG, BRANCH, RICH, COMPACTED, MARKDOWN_LAYOUT].sort());
      break;
    }
    assert.ok(Date.now() < deadline, "Server readiness timed out; see server.log");
    await delay(250);
  }

  browser = await chromium.launch();
  await checkMarkdownLayoutAnchor(browser, `${base}/?session=${MARKDOWN_LAYOUT}`);
  page = await browser.newPage({ locale: "en-US" });
  const htmlReadOffsets = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/report.html") && url.searchParams.get("type") === "read") htmlReadOffsets.push(Number(url.searchParams.get("offset")));
  });
  await page.goto(`${base}/?session=${RICH}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "report", exact: true }).click();
  await page.frameLocator('iframe[sandbox="allow-scripts"]').getByRole("heading", { name: "Preview ready" }).waitFor();
  assert.deepEqual([...new Set(htmlReadOffsets)], [0], "served HTML must not prefetch source chunks");
  await page.getByRole("button", { name: "Source", exact: true }).click();
  await page.locator(".file-source-line-content").filter({ hasText: "-->" }).waitFor();
  assert.ok(htmlReadOffsets.includes(256 * 1024), "switching to Source loads the remaining text");
  await page.close();
  console.log("PASS: served HTML needs only the first source chunk, Source loads the remainder");

  const detail = await api(`/api/sessions/${LONG}?deferThinking=1&deferMedia=1`);
  assert.deepEqual(detail.context.entryIds, ids(5000 - PAGE, 5000));
  assert.equal(detail.context.messages.length, PAGE);
  assert.equal(detail.context.hasMore, true);
  assert.ok(JSON.stringify(detail).length < 100_000, "Detail transferred unbounded history");
  // An explicit tail is still honored exactly.
  const tail = await api(`/api/sessions/${LONG}/context?tail=50`);
  assert.deepEqual(tail.context.entryIds, ids(4950, 5000));
  assert.equal(tail.context.messages.length, 50);
  // The default window is wider: the enclosing open parses the whole file either
  // way, so a 50-entry default only bought extra paging round trips.
  const defaultTail = await api(`/api/sessions/${LONG}/context`);
  assert.equal(defaultTail.tail, PAGE);
  assert.equal(defaultTail.context.messages.length, PAGE);
  const selectedBranch = await api(`/api/sessions/${BRANCH}/context?leafId=old`);
  assert.deepEqual(selectedBranch.context.entryIds, ["root", "old"]);
  const rootPage = await api(`/api/sessions/${BRANCH}/context?before=old&tail=1`);
  assert.deepEqual(rootPage.context.entryIds, ["root"]);
  assert.equal(rootPage.context.hasMore, false);
  const beforeRoot = await api(`/api/sessions/${BRANCH}/context?before=root`);
  assert.deepEqual(beforeRoot.context.entryIds, []);
  assert.equal(beforeRoot.context.hasMore, false);
  await api("/api/sessions/e2e-does-not-exist", 404);
  await api("/api/files/..%2F..%2Fetc%2Fpasswd?type=read", 403);
  const compacted = await api(`/api/sessions/${COMPACTED}`);
  assert.equal(compacted.context.entryIds[0], "compact");
  assert.equal(compacted.context.entryIds.includes("compacted-user"), false);
  console.log("PASS: bounded history, branch context, pagination root, and API errors");

  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    context = await browser.newContext({ viewport, locale: "en-US" });
    await context.addInitScript(() => {
      // The fixtures have no model: a finished run's silent auto-name would answer 500.
      localStorage.setItem("pi-auto-session-title", "false");
      // next dev's corner badge covers the phone composer's Send button.
      document.addEventListener("DOMContentLoaded", () => {
        document.head.append(Object.assign(document.createElement("style"), { textContent: "nextjs-portal { display: none !important; }" }));
      });
    });
    await context.tracing.start({ screenshots: true, snapshots: true });
    page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const errors = [];
    const olderResponses = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (event) => { if (event.type() === "error") errors.push(event.text()); });
    page.on("response", (response) => {
      if (response.url().startsWith(base) && response.status() >= 500) errors.push(`${response.status()} ${response.url()}`);
      const url = new URL(response.url());
      if (url.pathname === `/api/sessions/${LONG}/context` && url.searchParams.has("before")) olderResponses.push(response);
    });
    const stateReady = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/sessions/${LONG}/state`);
    await page.goto(`${base}/?session=${LONG}`, { waitUntil: "domcontentloaded" });
    assert.equal((await stateReady).status(), 200);
    await page.getByText(text(4999), { exact: true }).waitFor();
    const latestUser = await page.getByText(text(4998), { exact: true }).elementHandle();
    assert.ok(latestUser, "Latest user message must be mounted before pagination");
    const sentinel = page.getByText("Scroll up to load earlier messages", { exact: true });
    await sentinel.waitFor({ state: "attached" });
    assert.equal(await page.getByText(text(5000 - PAGE - 1), { exact: true }).count(), 0);

    // Exercise the real IntersectionObserver, the 50-group mount window and the prepend path, twice.
    // Scrolling up first slides the window over loaded groups; it fetches once none are left.
    const scrollUpUntil = async (done, message) => {
      for (let attempt = 0; attempt < 60; attempt++) {
        await sentinel.evaluate((element) => element.scrollIntoView({ block: "start", behavior: "instant" }));
        const result = await Promise.race([done(), delay(250).then(() => null)]);
        if (result) return result;
      }
      assert.fail(message);
    };
    for (let turn = 0; turn < 2; turn++) {
      // Hold the first page while the reader keeps scrolling. Sample every paint through the prepend.
      const intercepted = Promise.withResolvers();
      if (!turn) await page.route(`**/api/sessions/${LONG}/context?*`, (route) => intercepted.resolve(route), { times: 1 });
      const responsePromise = page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/sessions/${LONG}/context`);
      if (!turn) {
        const route = await scrollUpUntil(() => intercepted.promise, "Scrolling up must request an older page");
        await sentinel.evaluate(async (element) => {
          const scroll = element.closest(".overflow-y-auto");
          scroll.scrollTop += 150;
          await new Promise(requestAnimationFrame);
          const anchor = [...scroll.querySelectorAll("[data-entry-id]")].find((row) => row.getBoundingClientRect().top >= scroll.getBoundingClientRect().top);
          const top = anchor.getBoundingClientRect().top;
          window.historyDrift = 0;
          const sample = () => {
            window.historyDrift = Math.max(window.historyDrift, Math.abs(anchor.getBoundingClientRect().top - top));
            window.sampleFrame = requestAnimationFrame(sample);
          };
          sample();
        });
        await route.continue();
        await (await responsePromise).finished();
        const drift = await page.evaluate(async () => {
          for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
          cancelAnimationFrame(window.sampleFrame);
          return window.historyDrift;
        });
        assert.ok(drift <= 2, `Prepending moved the reading anchor by ${drift}px`);
        assert.equal(olderResponses.length, 1, "One scroll must not fetch another page");
      }
      const response = turn ? await scrollUpUntil(() => responsePromise, "Scrolling up must eventually fetch an older page") : await responsePromise;
      const older = (await response.json()).context;
      const firstMessage = older.messages[0]?.content;
      assert.equal(typeof firstMessage, "string", "Older page must contain user messages");
      const first = page.getByText(firstMessage, { exact: true });
      await scrollUpUntil(() => first.waitFor({ state: "attached", timeout: 250 }).then(() => true, () => false), "Scrolling up must mount the fetched page");
    }
    await latestUser.dispose();
    assert.ok(olderResponses.length >= 2, "Scrolling must fetch consecutive older pages");
    let oldest = 5000 - PAGE;
    for (const response of olderResponses) {
      assert.equal(response.status(), 200);
      assert.equal(new URL(response.url()).searchParams.get("before"), `e${oldest}`);
      const older = (await response.json()).context;
      assert.deepEqual(older.entryIds, ids(oldest - PAGE, oldest));
      assert.equal(older.messages.length, PAGE);
      oldest -= PAGE;
      assert.equal(older.oldestEntryId, `e${oldest}`);
      assert.equal(older.hasMore, true);
    }
    // The mounted window starts at the oldest page and is one contiguous run.
    // The sidebar also displays the first message as the session title.
    // Single-message groups here, so the full 50-group window.
    const rendered = (await page.getByText(/^E2E message \d{4}$/).allTextContents()).filter((value) => value !== text(0));
    assert.deepEqual(rendered, Array.from({ length: 50 }, (_, i) => text(oldest + i)), "Missing, reordered, or duplicate chat messages");
    await page.screenshot({ path: join(artifacts, `history-${viewport.width}.png`) });

    await page.goto(`${base}/?session=${BRANCH}`, { waitUntil: "domcontentloaded" });
    await page.getByText("Active branch answer", { exact: true }).waitFor();
    assert.equal(await page.getByText("Inactive branch answer", { exact: true }).count(), 0);
    const thinkingRequests = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/thinking")) thinkingRequests.push(request.url());
    });
    await page.goto(`${base}/?session=${RICH}`, { waitUntil: "domcontentloaded" });
    await page.locator("strong").filter({ hasText: "E2E markdown" }).waitFor();
    await page.locator("pre").filter({ hasText: "console.log('E2E code');" }).waitFor();
    await page.getByText("E2E final answer", { exact: true }).waitFor();
    // The collapsed steps row is named by its summary ("Ran 1 command"); thinking rows by their first line.
    const processDetails = page.getByRole("button", { name: "Ran 1 command", exact: true });
    const thinking = page.getByRole("button", { name: /^Thinking/ });
    assert.equal(await processDetails.count(), 1);
    assert.equal(await thinking.count(), 0, "All thinking stays inside process details");
    const finalMessage = page.locator("[data-entry-id='answer']");
    assert.equal(await finalMessage.getByRole("button", { name: /^Thinking/ }).count(), 0);
    assert.equal(await finalMessage.getByText("E2E Model", { exact: true }).count(), 1);
    assert.equal(thinkingRequests.length, 0);
    await processDetails.click();
    assert.equal(await thinking.count(), 3);
    assert.equal(await thinking.last().getAttribute("aria-label"), "Thinking: E2E final reasoning");
    assert.equal(thinkingRequests.length, 0);
    for (const [index, text] of ["Intermediate thinking details.", "Follow-up thinking details.", "Final thinking details."].entries()) {
      await thinking.nth(index).click();
      await page.getByText(text, { exact: false }).waitFor();
    }
    assert.equal(thinkingRequests.length, 3);
    const processText = await processDetails.locator("..").innerText();
    assert.ok(processText.indexOf("E2E intermediate reasoning") < processText.indexOf("echo E2E tool output"));
    assert.ok(processText.indexOf("echo E2E tool output") < processText.indexOf("E2E follow-up reasoning"));
    assert.ok(processText.indexOf("E2E follow-up reasoning") < processText.indexOf("E2E process note"));
    assert.ok(processText.indexOf("E2E process note") < processText.indexOf("E2E final reasoning"));
    assert.equal(processText.split("E2E final reasoning").length - 1, 1);
    assert.ok(!(await finalMessage.last().innerText()).includes("E2E final reasoning"));
    await page.getByText("echo E2E tool output", { exact: true }).waitFor();
    await page.getByRole("button", { name: /bash.*echo E2E tool output/ }).click();
    await page.getByText("E2E tool output", { exact: true }).waitFor();
    await page.goto(`${base}/?session=${COMPACTED}`, { waitUntil: "domcontentloaded" });
    const heading = page.getByRole("heading", { name: "E2E compacted heading", exact: true });
    await heading.waitFor({ state: "attached" });
    if (viewport.width > 600) {
      // The outline lists user prompts; jumping to one outside the loaded page fetches it.
      await page.getByRole("button", { name: "Outline", exact: true }).hover();
      await page.getByRole("navigation", { name: "Outline" })
        .getByRole("button", { name: "E2E prompt outside the compacted page", exact: true }).click();
      const jumped = page.locator("[data-entry-id='compacted-user']:not([data-message-role])");
      await jumped.waitFor({ state: "visible" });
      // Mounted is not enough: the jump must bring the prompt into the chat's view.
      await page.waitForFunction((element) => {
        const scroll = element.closest(".overflow-y-auto").getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        return rect.top >= scroll.top - 1 && rect.top < scroll.bottom;
      }, await jumped.elementHandle(), { timeout: 5000 });
      await page.screenshot({ path: join(artifacts, "compaction-minimap.png") });

      const selectSession = async (title, entryId) => {
        await page.locator(`[title="${title}"]`).click();
        await page.locator(`[data-entry-id="${entryId}"]:not([data-message-role])`).waitFor({ state: "visible" });
      };
      const readingOffset = (target) => target.evaluate((element) => (
        element.getBoundingClientRect().top - element.closest(".overflow-y-auto").getBoundingClientRect().top
      ));
      const positionForReading = async (target) => {
        await target.evaluate((element) => {
          const scroll = element.closest(".overflow-y-auto");
          scroll.scrollTop += element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 120;
        });
        return readingOffset(target);
      };
      await selectSession(text(0), "e4999");
      const olderPage = page.waitForResponse((response) => response.url().includes(`/api/sessions/${LONG}/context?`));
      await scrollUpUntil(() => olderPage, "Scrolling up must fetch an older page");
      const olderId = await page.locator("[data-entry-id^='e']:not([data-message-role])").first().getAttribute("data-entry-id");
      const olderMessage = page.locator(`[data-entry-id='${olderId}']`);
      const olderOffset = await positionForReading(olderMessage);
      await selectSession("Render **E2E markdown**", "user");
      const process = page.getByRole("button", { name: "Ran 1 command", exact: true });
      await process.click();
      const answerHeading = page.getByRole("heading", { name: "E2E reading position", exact: true });
      const answerOffset = await positionForReading(answerHeading);
      await selectSession(text(0), olderId);
      assert.ok(Math.abs(await readingOffset(olderMessage) - olderOffset) < 5, "Returning to older history must restore its reading offset");
      await selectSession("Render **E2E markdown**", "user");
      // Open chat tabs stay mounted, so switching back keeps the steps open and the reading offset.
      assert.equal(await process.getAttribute("aria-expanded"), "true");
      assert.ok(Math.abs(await readingOffset(answerHeading) - answerOffset) < 5, "Switching back must not displace the answer");

      // Hold pagination until a different branch has loaded, exercising effect cancellation.
      let releaseHistory;
      const historyGate = new Promise((resolve) => { releaseHistory = resolve; });
      const contextRoute = `**/api/sessions/${LONG}/context?*`;
      await page.route(contextRoute, async (route) => {
        if (new URL(route.request().url()).searchParams.has("before")) await historyGate;
        await route.continue().catch(() => {});
      });
      // Context loading is real; avoid starting an agent just to persist the test branch.
      const agentRoute = `**/api/agent/${LONG}`;
      await page.route(agentRoute, (route) => route.fulfill({ json: {} }));
      try {
        const pendingHistory = page.waitForRequest((request) => request.url().includes(`/api/sessions/${LONG}/context?`) && new URL(request.url()).searchParams.has("before"));
        await page.locator(`[title="${text(0)}"]`).click();
        await scrollUpUntil(() => pendingHistory, "Scrolling up must request an older page");
        await page.getByRole("button", { name: "Branches", exact: true }).click();
        await page.getByText("E2E alternate history branch", { exact: true }).click();
        await page.locator("[data-entry-id='alternate']:not([data-message-role])").waitFor({ state: "visible" });
        await page.screenshot({ path: join(artifacts, "scroll-restore-branch.png") });
      } finally {
        releaseHistory();
        await page.unroute(contextRoute);
        await page.unroute(agentRoute);
      }
      console.log("PASS: session reading offsets, kept steps, and cancelled branch restoration");
      await page.goto(`${base}/?session=${COMPACTED}`, { waitUntil: "domcontentloaded" });
      await heading.waitFor({ state: "visible" });
    }
    await checkExtensionDialogs(page, artifacts, viewport.width);
    if (viewport.width > 600) {
      await page.goto(`${base}/?session=${RICH}`, { waitUntil: "domcontentloaded" });
      await page.locator(".markdown-code-block pre").waitFor();
      await checkChatAppearance(page);
    }
    assert.deepEqual(errors, [], `Browser errors at width ${viewport.width}`);
    console.log(`PASS: ${viewport.width}px browser pagination, branch, markdown, code, tool call, and compaction navigation`);
    await context.tracing.stop();
    await context.close();
    context = undefined;
    page = undefined;
  }
  await checkSidebarFolderGroups(browser, base, agentDir, (id, cwd, title) => {
    mkdirSync(cwd, { recursive: true });
    return writeSession(id, [message("root", null, "user", title)], cwd);
  });

  // Touch and keyboard message-action reveal: real CSS + real touch/pointer events.
  {
    const touchCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: "en-US" });
    await touchCtx.addInitScript(() => {
      localStorage.setItem("pi-auto-session-title", "false");
      document.addEventListener("DOMContentLoaded", () => {
        document.head.append(Object.assign(document.createElement("style"), { textContent: "nextjs-portal { display: none !important; }" }));
      });
    });
    const touchPage = await touchCtx.newPage();
    touchPage.setDefaultTimeout(30_000);
    await touchPage.goto(`${base}/?session=${LONG}`, { waitUntil: "domcontentloaded" });
    await touchPage.getByText(text(4999), { exact: true }).waitFor();

    const readVisibility = (locator) => locator.evaluate((el) => {
      const style = getComputedStyle(el);
      return { opacity: Number(style.opacity), pointerEvents: style.pointerEvents };
    });

    const olderUser = touchPage.locator("[data-entry-id='e4996'] [data-message-role='user']");
    const olderUserGroup = olderUser.locator(".message-action-group");
    const olderUserCopy = olderUserGroup.locator("button").first();
    await olderUser.scrollIntoViewIfNeeded();
    assert.deepEqual(await readVisibility(olderUserGroup), { opacity: 0, pointerEvents: "none" });

    // Scroll gesture (>10px) on user bubble must not open actions.
    const bubbleBox = await olderUser.locator(".user-bubble-row").boundingBox();
    assert.ok(bubbleBox);
    await olderUser.evaluate((el, box) => {
      const target = el.querySelector(".user-bubble-row p") ?? el.querySelector(".user-bubble-row");
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 11, pointerType: "touch", isPrimary: true, clientX: cx, clientY: cy }));
      target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 11, pointerType: "touch", isPrimary: true, clientX: cx, clientY: cy - 30 }));
    }, bubbleBox);
    assert.equal(await olderUser.getAttribute("data-actions-open"), null);

    // Selecting text on user bubble must not open actions.
    await olderUser.evaluate((el) => {
      const node = el.querySelector(".user-bubble-row p")?.firstChild;
      if (!node) return;
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      el.querySelector(".user-bubble-row p").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 12, pointerType: "touch", isPrimary: true, clientX: 10, clientY: 10 }));
      el.querySelector(".user-bubble-row p").dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 12, pointerType: "touch", isPrimary: true, clientX: 10, clientY: 10 }));
      sel?.removeAllRanges();
    });
    assert.equal(await olderUser.getAttribute("data-actions-open"), null);

    // Clean tap on user bubble reveals actions without firing Copy; second tap outside dismisses.
    await olderUser.locator(".user-bubble-row").tap();
    await touchPage.waitForFunction((el) => el.hasAttribute("data-actions-open") && getComputedStyle(el.querySelector(".message-action-group")).pointerEvents === "auto", await olderUser.elementHandle());
    assert.equal(await olderUserCopy.getAttribute("data-copied"), null);

    // Older assistant message: hidden at rest, tap reveals without opening menu, next tap opens menu, outside tap closes.
    const olderAssistant = touchPage.locator("[data-entry-id='e4997'] [data-message-role='assistant']");
    const olderAssistantCopy = olderAssistant.locator(".answer-copy-button").first();
    const latestAssistantCopy = touchPage.locator("[data-entry-id='e4999'] [data-message-role='assistant'] .answer-copy-button").first();
    assert.deepEqual(await readVisibility(olderAssistantCopy), { opacity: 0, pointerEvents: "none" });
    assert.equal((await readVisibility(latestAssistantCopy)).pointerEvents, "auto");

    await olderAssistant.getByText(text(4997), { exact: true }).tap();
    await touchPage.waitForFunction((el) => el.hasAttribute("data-actions-open") && getComputedStyle(el.querySelector(".answer-copy-button")).pointerEvents === "auto", await olderAssistant.elementHandle());
    assert.equal(await olderUser.getAttribute("data-actions-open"), null, "Tapping another message dismisses the previous one");
    assert.equal(await olderAssistantCopy.getAttribute("aria-expanded"), "false");

    await olderAssistantCopy.tap();
    const menu = touchPage.locator(".message-action-menu");
    await menu.waitFor({ state: "visible" });
    await menu.getByRole("menuitem").first().tap();
    await menu.waitFor({ state: "detached" });

    // Tapping outside dismisses older assistant actions.
    await touchPage.getByText(text(4999), { exact: true }).tap();
    await touchPage.waitForFunction((el) => !el.hasAttribute("data-actions-open") && getComputedStyle(el.querySelector(".answer-copy-button")).pointerEvents === "none", await olderAssistant.elementHandle());
    await touchCtx.close();

    // Desktop keyboard Tab into hidden user action button reveals time and actions via :focus-visible.
    const kbCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
    const kbPage = await kbCtx.newPage();
    kbPage.setDefaultTimeout(30_000);
    await kbPage.goto(`${base}/?session=${LONG}`, { waitUntil: "domcontentloaded" });
    await kbPage.getByText(text(4999), { exact: true }).waitFor();
    const kbUser = kbPage.locator("[data-entry-id='e4998'] [data-message-role='user']");
    const kbCopy = kbUser.locator(".message-action-button").first();
    await kbUser.locator(".user-bubble-row").scrollIntoViewIfNeeded();
    await kbPage.mouse.move(0, 0);
    await kbCopy.evaluate((el) => el.focus({ focusVisible: true }));
    await kbPage.keyboard.press("Tab");
    await kbPage.keyboard.press("Shift+Tab");
    await kbPage.waitForFunction((el) => {
      const btn = el.querySelector(".message-action-button");
      const group = el.querySelector(".message-action-group");
      const timeEl = el.querySelector("[data-user-time]");
      return document.activeElement === btn
        && getComputedStyle(group).pointerEvents === "auto"
        && Number(getComputedStyle(group).opacity) === 1
        && (!timeEl || Number(getComputedStyle(timeEl).opacity) === 1);
    }, await kbUser.elementHandle());

    const kbAssistant = kbPage.locator("[data-entry-id='e4997'] [data-message-role='assistant']");
    const kbAssistantCopy = kbAssistant.locator(".answer-copy-button").first();
    await kbAssistantCopy.evaluate((el) => el.focus({ focusVisible: true }));
    await kbPage.keyboard.press("Tab");
    await kbPage.keyboard.press("Shift+Tab");
    await kbPage.waitForFunction((el) => {
      const btn = el.querySelector(".answer-copy-button");
      return document.activeElement === btn
        && getComputedStyle(btn).pointerEvents === "auto"
        && Number(getComputedStyle(btn).opacity) === 1;
    }, await kbAssistant.elementHandle());
    await kbCtx.close();
    console.log("PASS: touch and keyboard message action reveal");
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  if (page) await page.screenshot({ path: join(artifacts, "failure.png") }).catch(() => {});
  if (context) await context.tracing.stop({ path: join(artifacts, "trace.zip") }).catch(() => {});
} finally {
  await browser?.close().catch(() => {});
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");
    const forceKill = setTimeout(() => server.kill("SIGKILL"), 10_000);
    await serverExited;
    clearTimeout(forceKill);
  }
  serverLog.end();
  rmSync(agentDir, { recursive: true, force: true });
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
