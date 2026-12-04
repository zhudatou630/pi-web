import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("a leading shell command persists a real SDK session and its first prompt appends to the same file", { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-shell-first-"));
  process.env.HOME = root;
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.PI_OFFLINE = "1";
  const { fauxAssistantMessage, fauxProvider, fauxText } = await import("@earendil-works/pi-ai");
  const { createAgentSessionServices, createAgentSessionFromServices, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { AgentSessionWrapper } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./rpc-manager.ts");
  let wrapper;
  try {
    const cwd = join(root, "project");
    await mkdir(cwd);
    const faux = fauxProvider({ models: [{ id: "fixture" }] });
    const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const services = await createAgentSessionServices({ cwd, agentDir: root, modelRuntime, settingsManager: SettingsManager.inMemory() });
    const manager = SessionManager.create(cwd, join(root, "new", "sessions"));
    const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel("fixture") });
    wrapper = new AgentSessionWrapper(session, { suppressCompletionNotifications: true });
    wrapper.start();
    wrapper.beginExtensionBinding();
    const file = session.sessionFile;
    assert.equal(existsSync(dirname(file)), false);
    const shell = await wrapper.send({ type: "bash", command: "echo shell-first" });
    assert.match(shell.output, /shell-first/);
    const initial = await readFile(file, "utf8");
    assert.ok(initial.includes('"role":"bashExecution"'));
    const settled = Promise.withResolvers();
    wrapper.onEvent((event) => {
      if (event.type === "prompt_done") settled.resolve();
      if (event.type === "prompt_error") settled.reject(new Error(JSON.stringify(event)));
    });
    faux.setResponses([fauxAssistantMessage([fauxText("Assistant reply")])]);
    await wrapper.send({ type: "prompt", message: "User prompt" });
    await settled.promise;
    assert.equal(session.sessionFile, file);
    const final = await readFile(file, "utf8");
    assert.ok(final.startsWith(initial));
    const entries = final.trim().split("\n").map(JSON.parse);
    assert.equal(entries.filter((entry) => entry.type === "session").length, 1);
    assert.deepEqual(entries.flatMap((entry) => [entry.message?.role].filter((role) => role === "user" || role === "assistant")), ["user", "assistant"]);
  } finally {
    await wrapper?.shutdown();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
