import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices, createAgentSessionServices, createCodemodeExtension, createLocalBashOperations, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { BashSupervisor } = await jiti.import("./bash-supervision.ts");
const { collectToolResults } = await jiti.import("./bash-status.ts");
const { createProjectCommandBashExtension, createProjectCommandPowerShellExtension } = await jiti.import("./project-command-env.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

const options = { skip: process.platform === "win32", timeout: 30_000 };
const bash = (command, tool = "bash") => fauxToolCall(tool, { command });
const calls = (...blocks) => fauxAssistantMessage(blocks, { stopReason: "toolUse" });
const say = (text) => fauxAssistantMessage([fauxText(text)]);
const textOf = (message) => typeof message.content === "string" ? message.content : message.content.map((block) => block.text ?? "").join("");
/** `wait` blocks a command until the test opens the gate, so no check depends on timing. */
function gate(t) {
  const path = join(tmpdir(), `pi-web-gate-${randomUUID()}`);
  t.after(() => rmSync(path, { force: true }));
  return { path, wait: `until [ -e ${path} ]; do sleep 0.02; done`, open: () => writeFileSync(path, "") };
}
const sleeping = (duration) => {
  try { return execFileSync("pgrep", ["-f", `^sleep ${duration}$`], { encoding: "utf8" }).trim(); } catch { return ""; }
};

/** Runs a real session; `steps[i]` receives what the model sees at its i-th request. */
async function run(t, { steps, checkInMs = [300, 400, 400], tools = ["bash"], during }) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-bash-supervision-"));
  const faux = fauxProvider({ models: [{ id: "m" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settings = SettingsManager.inMemory();
  const supervisor = new BashSupervisor(checkInMs);
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, modelRuntime, settingsManager: settings,
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      // No PowerShell here: its tool runs through the local bash.
      extensionFactories: [supervisor.handlers, createProjectCommandPowerShellExtension(dir, supervisor, createLocalBashOperations()), createProjectCommandBashExtension({ cwd: dir, settings, supervisor }), { name: "codemode", factory: createCodemodeExtension() }],
    },
  });
  const { session } = await createAgentSessionFromServices({ services, model: faux.getModel("m"), tools, sessionManager: SessionManager.inMemory(dir) });
  const wrapper = new AgentSessionWrapper(session, { bash: supervisor });
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  wrapper.start();
  t.after(async () => { await wrapper.shutdown(); await rm(dir, { recursive: true, force: true }); });
  const seen = [];
  faux.setResponses(steps.map((step) => (context) => {
    const text = textOf(context.messages.at(-1));
    seen.push(text);
    return typeof step === "function" ? step(text, context) : step;
  }));
  const prompt = session.prompt("go");
  await during?.({ session, wrapper, supervisor, events, seen });
  await prompt;
  const messages = session.sessionManager.getEntries().flatMap((entry) => entry.type === "message" ? [entry.message]
    : entry.type === "custom_message" ? [{ role: "custom", ...entry }] : []);
  return { seen, messages, supervisor, session, events };
}
const until = async (check) => {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out: ${check}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("a quick command is pi's plain bash result", options, async (t) => {
  const { seen, messages } = await run(t, { steps: [calls(bash("echo hi; exit 3")), say("done")] });
  assert.equal(seen[1], "hi\n\n\nCommand exited with code 3");
  assert.equal(messages.some((message) => message.role === "custom"), false);
});

test("a slow command keeps running while the model waits by ending its reply", options, async (t) => {
  const { wait, open } = gate(t);
  const { seen, messages } = await run(t, {
    checkInMs: [300, 300, 20_000],
    steps: [calls(bash(`echo one; ${wait}; echo two`)), say("waiting"), () => { open(); return say("waiting"); }, say("done")],
  });
  assert.equal(seen.length, 4);
  assert.match(seen[1], /^Still running after \d+s: echo one[^]*\none\n[^]*To stop it: rm '[^']+'/);
  assert.match(seen[2], /Still running[^]*No new output\./);
  assert.match(seen[3], /Ended after \d+s: [^]*\none\ntwo\n$/);
  const id = messages.find((message) => message.role === "toolResult").toolCallId;
  const shown = collectToolResults(messages).get(id);
  assert.equal(shown.content[0].text, "one\ntwo\n");
  assert.equal(shown.isError, false);
});

for (const tool of ["bash", "powershell"]) {
  test(`the model stops a hung ${tool} command and its children the way it was told`, options, async (t) => {
    let stopFile;
    const { seen, events } = await run(t, {
      tools: [tool],
      steps: [calls(bash("echo part; sleep 9871 & sleep 9871", tool)), (text) => {
        const stop = text.match(/rm '([^']+)'/);
        stopFile = stop[1];
        assert.ok(existsSync(stopFile));
        return calls(bash(stop[0], tool));
      }, say("stopped"), say("done")],
    });
    assert.match(seen.at(-1), /Ended after[^]*part\n[^]*The agent stopped this command\.$/);
    assert.equal(sleeping(9871), "");
    assert.equal(events.find((event) => event.type === "bash_command").toolName, tool);
  });
}

test("without a usable temp directory the call blocks as before instead of losing the command", options, async (t) => {
  const command = gate(t);
  const saved = process.env.TMPDIR;
  const restore = () => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; };
  t.after(restore);
  const { seen } = await run(t, {
    checkInMs: [200, 20_000],
    steps: [calls(bash(`${command.wait}; echo end`)), say("done")],
    during: async ({ supervisor }) => {
      process.env.TMPDIR = "/nonexistent";
      await until(() => supervisor.running().length);
      await new Promise((resolve) => setTimeout(resolve, 500));
      restore();
      assert.equal(supervisor.waiting, false);
      command.open();
    },
  });
  assert.equal(seen[1], "end\n");
});

test("the stop file goes away with its command", options, async (t) => {
  const { wait, open } = gate(t);
  let stopFile;
  await run(t, {
    checkInMs: [200, 20_000],
    steps: [calls(bash(wait)), (text) => { stopFile = text.match(/rm '([^']+)'/)[1]; open(); return say("waiting"); }, say("done")],
  });
  assert.equal(existsSync(stopFile), false);
});

test("a command that ends while the model works is reported once, parallel ones separately", options, async (t) => {
  const [a, b] = [gate(t), gate(t)];
  const { seen } = await run(t, {
    steps: [calls(bash(`${a.wait}; echo A`), bash(`${b.wait}; echo B`)), calls(bash(`touch ${a.path}; sleep 0.8`)), () => { b.open(); return say("waiting"); }, say("done")],
    checkInMs: [1_500, 20_000],
  });
  assert.equal(seen.length, 4);
  assert.match(seen[2], /Ended after[^]*A\n$/);
  assert.match(seen[3], /Ended after[^]*B\n$/);
});

test("a view that connects before the model is told of an ending still gets it", options, async (t) => {
  const { wait, open } = gate(t);
  let live;
  const replayed = [];
  await run(t, {
    checkInMs: [200, 20_000],
    steps: [calls(bash(`${wait}; echo end`)), async () => {
      open();
      await until(() => live.events.some((event) => event.type === "bash_command" && event.state === "ended"));
      live.wrapper.onEvent((event) => replayed.push(event))();
      return say("waiting");
    }, say("done")],
    during: (context) => { live = context; },
  });
  const [event] = replayed.filter((event) => event.type === "bash_command");
  assert.equal(event.state, "ended");
  assert.equal(event.ending.text, "end\n");
});

for (const phase of ["the bash call is still open", "the run waits"]) {
  test(`a steer reaches the model at once while ${phase}, and the command goes on`, options, async (t) => {
    const open = phase.startsWith("the bash");
    const command = gate(t);
    const { seen } = await run(t, {
      checkInMs: open ? [20_000, 20_000] : [200, 20_000],
      steps: [calls(bash(`${command.wait}; echo end`)), ...(open ? [] : [say("waiting")]), () => { command.open(); return say("not stuck"); }, say("done")],
      during: async ({ session, supervisor }) => {
        await until(() => open ? supervisor.running().length : supervisor.waiting);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await session.steer("stuck?");
      },
    });
    assert.equal(seen.at(-2), "stuck?");
    assert.match(seen.at(-1), /Ended after[^]*end\n$/);
  });
}

for (const handedBack of [false, true]) {
  test(`the stop button ends one command and the run goes on (handed back: ${handedBack})`, options, async (t) => {
    const { seen } = await run(t, {
      checkInMs: handedBack ? [200, 20_000] : [20_000],
      steps: [calls(bash("echo part; sleep 9872")), ...(handedBack ? [say("waiting")] : []), say("done")],
      during: async ({ wrapper, supervisor, events }) => {
        await until(() => handedBack ? supervisor.waiting : supervisor.running().length);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const { toolCallId } = events.find((event) => event.type === "bash_command");
        assert.deepEqual(await wrapper.send({ type: "stop_command", toolCallId }), { stopped: true });
      },
    });
    assert.match(seen.at(-1), /part\n[^]*The user stopped this command\.$/);
    assert.equal(sleeping(9872), "");
  });
}

test("Stop settles a waiting run only after its command ended and that is recorded", options, async (t) => {
  let settledWith;
  const { seen, messages, supervisor, session } = await run(t, {
    checkInMs: [200, 20_000],
    steps: [calls(bash("sleep 9873")), say("waiting"), say("must not run")],
    during: async ({ session, wrapper, supervisor }) => {
      session.subscribe((event) => {
        if (event.type === "agent_settled") settledWith = [sleeping(9873), textOf(session.sessionManager.getEntries().at(-1))];
      });
      await until(() => supervisor.waiting);
      await new Promise((resolve) => setTimeout(resolve, 150));
      await wrapper.send({ type: "abort" });
    },
  });
  assert.equal(seen.length, 2);
  assert.equal(session.isStreaming, false);
  assert.equal(supervisor.waiting, false);
  assert.equal(settledWith[0], "");
  assert.match(settledWith[1], /Ended after[^]*Command aborted$/);
  assert.equal(messages.filter((message) => message.role === "custom").length, 1);
});

test("a failed model request ends the commands of its run", options, async (t) => {
  await run(t, { steps: [calls(bash("sleep 9874")), fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid request" })] });
  assert.equal(sleeping(9874), "");
});

test("a codemode script still gets the complete result of a long command", options, async (t) => {
  const { seen } = await run(t, {
    tools: ["bash", "codemode"], checkInMs: [200],
    steps: [calls(fauxToolCall("codemode", { code: "const r = await tools.bash({command: 'sleep 0.6; echo full'}); return [r.exit_code, r.output];" })), say("done")],
  });
  assert.match(seen[1], /\[\s*0,\s*"full\\n"\s*\]/);
});
