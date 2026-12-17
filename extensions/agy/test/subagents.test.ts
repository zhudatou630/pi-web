// agy calls the pi-web subagent bridge through the real MCP relay.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { after, test } from "node:test";
import { SubagentHost, subagentSocketPath } from "../src/subagents.ts";
import { createSession, lastText, runtime, setupEnv } from "./helpers.ts";

const env = setupEnv("subagents");
after(async () => { await runtime()?.shutdown(); });

const globals = globalThis as any;
const bridgeKey = Symbol.for("pi-web.subagent-bridge.v2");
const allowed = new Set<string>();
const calls: { method: string; request: any }[] = [];
const details = { kind: "pi-web-subagent", sessionId: "child-1", status: "queued" };
const started = (description: string, text: string) => ({
  run: { sessionId: "child-1", profile: "explore", description, status: "queued" }, details, text,
});
const startText = "Subagent started in background. Session ID: child-1. Its unread result will be delivered automatically.";
const resumeText = "Subagent resumed in background. Session ID: child-1. Its unread result will be delivered automatically.";
let failStart = false;
let availableProfiles: { name: string; description: string; inheritContext: boolean; canReadFiles?: boolean }[] = [
  { name: "explore", description: "Read code", inheritContext: false },
];
const bridge = globals[bridgeKey] = {
  version: 2,
  available: (id: string) => (allowed.has(id) ? { profiles: availableProfiles, models: ["claude/opus"] } : null),
  start: async (request: any) => {
    calls.push({ method: "start", request });
    if (failStart) return { ...started(request.description, "Subagent child-1 failed: queue is full"), run: { sessionId: "child-1", profile: "explore", description: request.description, status: "failed" } };
    return started(request.description, startText);
  },
  resume: async (request: any) => {
    calls.push({ method: "resume", request });
    return started(request.description ?? "review a.ts", resumeText);
  },
  result: async (request: any) => {
    calls.push({ method: "result", request });
    if (request.sessionId === "failed") return { text: "Subagent failed", details: { ...details, status: "failed" } };
    return { text: request.waitMs ? "report of child-1: looks fine" : "Subagent child-1 is still running", details };
  },
  steer: async (request: any) => {
    calls.push({ method: "steer", request });
    if (request.sessionId === "finished") return { text: "Message not delivered. Final report" };
    return { text: `Steering message sent to ${request.sessionId}.` };
  },
  abort: async (request: any) => {
    calls.push({ method: "abort", request });
    if (request.sessionId === "foreign") throw new Error("Subagent does not belong to this session");
    return { text: "Subagent child-1 is already completed", details };
  },
};

/** session/new requests from `from` on (the catalog probe opens throwaway ones too). */
const news = (from: number) => env.frames().slice(from).filter((f) => f.method === "session/new");
const card = (session: any, id: string) => session.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === id);

function assertStarted(session: any, text: string) {
  const result = card(session, "call_sub");
  assert.equal(result.details.kind, "pi-web-subagent", "pi-web links the card to the child session");
  assert.equal(result.details.sessionId, "child-1");
  const out = result.content[0].text;
  assert.ok(out.startsWith(text), "relay preserves the host's start/resume text");
  assert.match(out, /do not wait, poll, or run commands/i);
  assert.match(out, /abort_subagent.*confirm the agent has stopped/i);
  assert.match(out, /resume: "child-1"/);
  assert.doesNotMatch(out, /pi-agent|--socket/);
  assert.ok(!session.messages.some((m: any) => m.role === "toolResult" && m.toolName === "agy_bash"));
}

test("agy starts a pi-web subagent through its MCP tool", async () => {
  const { session } = await createSession(env);
  const sid = session.sessionManager.getSessionId();
  allowed.add(sid);
  const from = env.frames().length;
  await session.prompt("SCRIPT:subagent");

  assert.deepEqual(news(from).map((f) => f.params.mcpServers[0]?.name).filter(Boolean).map((n) => /^pi_[0-9a-f]{16}$/.test(n)), [true], "only the chat's session gets it, not the catalog probe");
  const tools = env.frames().findLast((f) => f.mcpTools).mcpTools;
  assert.deepEqual(tools.map((t: any) => t.name), ["Agent", "get_subagent_result", "steer_subagent", "abort_subagent"]);
  assert.deepEqual(tools.map((t: any) => t._meta?.["antigravity/alwaysLoad"]), [true, true, true, true], "keep subagent tools eager in agy 1.5.26+");
  assert.match(tools[0].description, /prefer this over built-in subagents \(such as invoke_subagent\)/i);
  assert.match(tools[0].description, /delegate on your own/i);
  assert.doesNotMatch(tools[0].description, /Only call this when the user explicitly asks|Never delegate on your own/);
  assert.match(tools[0].description, /Always runs in the background/);
  assert.deepEqual(tools[0].inputSchema.required, ["prompt", "description"]);
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties).sort(), ["description", "input_files", "isolation", "model", "prompt", "resume", "subagent_type", "thinking"]);
  assert.match(tools[0].inputSchema.properties.subagent_type.description, /explore/);
  assert.match(tools[0].inputSchema.properties.model.description, /claude\/opus/);
  assert.deepEqual(Object.keys(tools[1].inputSchema.properties), ["agent_id", "wait", "timeout_ms"]);
  assert.match(tools[1].description, /do not poll/i);
  assert.deepEqual(Object.keys(tools[2].inputSchema.properties), ["agent_id", "message"]);
  assert.deepEqual(tools[2].inputSchema.required, ["agent_id", "message"]);
  assert.deepEqual(Object.keys(tools[3].inputSchema.properties), ["agent_id"]);

  assert.deepEqual(calls.findLast((c) => c.method === "start")!.request, {
    parentSessionId: sid, parentToolCallId: "call_sub", profile: "explore", task: "review a.ts", description: "review a.ts", model: "claude/opus",
    inputFiles: ["a.ts", "notes.txt"], isolation: "worktree",
  });
  const call = session.messages.flatMap((m: any) => (m.role === "assistant" ? m.content : [])).find((c: any) => c.id === "call_sub");
  assert.equal(call.arguments.title, "pi agent: review a.ts");
  assertStarted(session, startText);
});

test("lazy call_mcp_tool invocations still link subagent cards and mark follow-up tools", async () => {
  const { session } = await createSession(env);
  const sid = session.sessionManager.getSessionId();
  allowed.add(sid);
  await session.prompt("SCRIPT:subagent lazy");

  const toolCalls = session.messages.flatMap((m: any) => (m.role === "assistant" ? m.content : []));
  const startCall = toolCalls.find((c: any) => c.id === "call_sub");
  assert.equal(startCall.name, "agy_tool");
  assert.equal(startCall.arguments.title, "pi agent: review a.ts");
  assert.equal(startCall.arguments.kind, "other");
  assertStarted(session, startText);

  const resultCall = toolCalls.find((c: any) => c.id === "call_result");
  assert.equal(resultCall.name, "agy_tool");
  assert.equal(resultCall.arguments.title, "pi agent: get result");
  assert.equal(resultCall.arguments.kind, "other");
  assert.equal(card(session, "call_result").details.kind, "pi-web-subagent-followup");
});

test("Agent schema hides input_files when all profiles can read files and names only tool-free profiles otherwise", async () => {
  const original = availableProfiles;
  try {
    availableProfiles = [
      { name: "explore", description: "Read code", inheritContext: false, canReadFiles: true },
      { name: "review", description: "Review code", inheritContext: false, canReadFiles: true },
    ];
    const { session: readOnlySession } = await createSession(env);
    allowed.add(readOnlySession.sessionManager.getSessionId());
    await readOnlySession.prompt("SCRIPT:subagent");
    const hiddenTools = env.frames().findLast((f) => f.mcpTools).mcpTools;
    assert.equal("input_files" in hiddenTools[0].inputSchema.properties, false);

    availableProfiles = [
      { name: "explore", description: "Read code", inheritContext: false, canReadFiles: true },
      { name: "writer", description: "Draft text", inheritContext: false, canReadFiles: false },
    ];
    const { session: mixedSession } = await createSession(env);
    allowed.add(mixedSession.sessionManager.getSessionId());
    await mixedSession.prompt("SCRIPT:subagent");
    const mixedTools = env.frames().findLast((f) => f.mcpTools).mcpTools;
    assert.equal("input_files" in mixedTools[0].inputSchema.properties, true);
    assert.match(
      mixedTools[0].inputSchema.properties.input_files.description,
      /Only for subagents without file-reading tools \(writer\)/,
    );
  } finally {
    availableProfiles = original;
  }
});

test("a start that already failed returns only the failure, without delivery guidance", async () => {
  const { session } = await createSession(env);
  allowed.add(session.sessionManager.getSessionId());
  failStart = true;
  try { await session.prompt("SCRIPT:subagent"); } finally { failStart = false; }
  assert.equal(card(session, "call_sub").content[0].text, "Subagent child-1 failed: queue is full");
});

test("a follow-up resumes the finished agent and links its own card", async () => {
  const { session } = await createSession(env);
  const sid = session.sessionManager.getSessionId();
  allowed.add(sid);
  await session.prompt("SCRIPT:subagent resume");
  assert.deepEqual(calls.findLast((c) => c.method === "resume")!.request, {
    parentSessionId: sid, parentToolCallId: "call_sub", sessionId: "child-1", task: "and now the tests", description: "review tests", inputFiles: [],
  });
  assertStarted(session, resumeText);
});

test("Agent relays its options and lets pi-web apply Agent's own rules; only malformed input_files stop here", async () => {
  const { session } = await createSession(env);
  const parentSessionId = session.sessionManager.getSessionId();
  allowed.add(parentSessionId);
  const from = calls.length;
  await session.prompt("SCRIPT:subagent invalid");
  const sent = calls.slice(from).map((c) => [c.method, c.request]);
  const resumed = (id: string, extra: object) => ["resume", { parentSessionId, parentToolCallId: id, task: "and now the tests", sessionId: "child-1", ...extra }];
  assert.deepEqual(sent, [
    resumed("call_resume_model", { model: "claude/opus" }),
    resumed("call_resume_thinking", { thinking: "high" }),
    resumed("call_resume_files", { inputFiles: ["a.ts"] }),
    resumed("call_resume_isolation", { isolation: "worktree" }),
    resumed("call_resume_both", { inputFiles: ["a.ts"], isolation: "worktree" }),
    ["start", { parentSessionId, parentToolCallId: "call_no_profile", task: "review a.ts", profile: undefined, description: "" }],
  ]);
  assert.equal(card(session, "call_invalid_files").isError, true);
  assert.equal(card(session, "call_invalid_files").content[0].text, "input_files must be an array of strings.");
});

test("result, steer and abort use the token's parent session and do not link their cards", async () => {
  const { session } = await createSession(env);
  const parentSessionId = session.sessionManager.getSessionId();
  allowed.add(parentSessionId);
  const from = calls.length;
  await session.prompt("SCRIPT:subagent tools");
  const made = calls.slice(from);
  // a wait carries the ACP turn's signal, which Stop aborts (runtime.cancel)
  for (const c of made) {
    if (c.request.waitMs) assert.ok(c.request.signal instanceof AbortSignal, "wait gets the turn's signal");
    delete c.request.signal;
  }
  assert.deepEqual(made, [
    { method: "result", request: { parentSessionId, sessionId: "child-1" } },
    { method: "result", request: { parentSessionId, sessionId: "child-1", waitMs: 120_000 } },
    { method: "result", request: { parentSessionId, sessionId: "child-1", waitMs: 500 } },
    { method: "result", request: { parentSessionId, sessionId: "child-1", waitMs: 170_000 } },
    { method: "result", request: { parentSessionId, sessionId: "failed" } },
    { method: "steer", request: { parentSessionId, sessionId: "child-1", message: "Check the tests too" } },
    { method: "steer", request: { parentSessionId, sessionId: "finished", message: "Check the tests too" } },
    { method: "abort", request: { parentSessionId, sessionId: "child-1" } },
    { method: "abort", request: { parentSessionId, sessionId: "foreign" } },
  ]);
  for (const [id, text, isError = false] of [
    ["call_result", "Subagent child-1 is still running"],
    ["call_wait_result", "report of child-1: looks fine"],
    ["call_short_result", "report of child-1: looks fine"],
    ["call_capped_result", "report of child-1: looks fine"],
    ["call_invalid_timeout", "timeout_ms must be a number of at least 1.", true],
    ["call_failed_result", "Subagent failed", true],
    ["call_steer", "Steering message sent to child-1."],
    ["call_steer_finished", "Message not delivered. Final report"],
    ["call_empty_steer", "Steering message is required", true],
    ["call_abort", "Subagent child-1 is already completed"],
    ["call_foreign", "Subagent does not belong to this session", true],
  ] as const) {
    const result = card(session, id);
    assert.equal(result.details.kind, "pi-web-subagent-followup", `${id} is not a subagent parent card`);
    assert.equal(result.details.sessionId, undefined);
    assert.equal(result.content[0].text, text);
    assert.equal(result.isError, isError);
  }
  const title = (id: string) => session.messages.flatMap((m: any) => (m.role === "assistant" ? m.content : [])).find((c: any) => c.id === id).arguments.title;
  assert.deepEqual(["call_result", "call_steer", "call_abort"].map(title), ["pi agent: get result", "pi agent: steer", "pi agent: stop"]);
});

test("a call from another session, or from one we cannot place, is refused", async () => {
  const { session: owner } = await createSession(env);
  allowed.add(owner.sessionManager.getSessionId());
  await owner.prompt("SCRIPT:text");
  const foreign = env.prompts().at(-1).params.sessionId;
  const { session } = await createSession(env);
  allowed.add(session.sessionManager.getSessionId());
  for (const script of ["SCRIPT:subagent foreign", "SCRIPT:subagent stranger", "SCRIPT:subagent foreignroot", "SCRIPT:subagent agychild"]) {
    const from = calls.length;
    const seen = session.messages.length;
    await session.prompt(`${script} ${foreign}`);
    const result = session.messages.slice(seen).find((m: any) => m.role === "toolResult" && m.toolCallId === "call_sub");
    if (script.endsWith("agychild")) { // agy's own subagent, rooted in this session: served
      assert.deepEqual(calls.slice(from).map((c) => [c.method, c.request.parentSessionId]), [["start", session.sessionManager.getSessionId()]]);
      assert.equal(result.isError, false);
      continue;
    }
    assert.deepEqual(calls.slice(from), [], `${script}: nothing reaches pi-web`);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /belongs to another session/);
  }
});

test("a session pi-web does not let delegate gets no MCP server", async () => {
  const { session } = await createSession(env);
  const from = env.frames().length;
  await session.prompt("SCRIPT:subagent");
  assert.deepEqual(news(from).map((f) => f.params.mcpServers), [[]]);
  assert.equal(lastText(session), "no pi tool");
});

test("a pi-web host with only the v1 bridge gets no MCP server", async () => {
  const v1 = Symbol.for("pi-web.subagent-bridge.v1");
  globals[v1] = { version: 1, available: bridge.available };
  delete globals[bridgeKey];
  try {
    const { session } = await createSession(env);
    allowed.add(session.sessionManager.getSessionId());
    const from = env.frames().length;
    await session.prompt("SCRIPT:subagent");
    assert.deepEqual(news(from).map((f) => f.params.mcpServers), [[]]);
    assert.equal(lastText(session), "no pi tool");
  } finally {
    delete globals[v1];
    globals[bridgeKey] = bridge;
  }
});

test("each pi session mounts one fixed config; a fresh install gets the socket's directory", async () => {
  const home = `${env.root}/fresh/home`;
  // UUIDv7 ids created within a minute share their first 8 hex digits
  const [a, b] = ["00000000-0000-7000-8000-000000000001", "00000000-0000-7000-8000-000000000002"];
  allowed.add(a).add(b);
  const host = new SubagentHost(home, new Map(), () => {});
  try {
    const first = await host.mcpServers(a);
    assert.equal(first[0].name, "pi_22f89e6d27b4acfe", "changing this breaks tool names in existing histories");
    if (process.platform !== "win32") assert.ok(fs.existsSync(home));
    assert.notEqual((await host.mcpServers(b))[0].name, first[0].name);
    // agy suffixes a server whose config changed, even only its token
    assert.deepEqual(await host.mcpServers(a), first);
  } finally {
    host.close();
  }
});

test("subagentSocketPath uses an unpredictable named pipe on Windows and a .sock file on POSIX", () => {
  const winA = subagentSocketPath("C:\\Users\\alice\\.pi\\agent\\pi-agy-acp", 4321, "win32");
  const winB = subagentSocketPath("C:\\Users\\alice\\.pi\\agent\\pi-agy-acp", 4321, "win32");
  assert.match(winA, /^\\\\\.\\pipe\\pi-agy-agents-4321-[0-9a-f]{24}$/);
  assert.notEqual(winA, winB, "each host picks a fresh random pipe suffix");
  assert.equal(subagentSocketPath("/tmp/pi-agy-acp", 4321, "linux"), path.join("/tmp/pi-agy-acp", "agents-4321.sock"));
});

test("mcpServers returns [] when the relay endpoint fails to bind, then retries", async () => {
  const blocked = path.join(env.root, "not-a-dir");
  const sid = "00000000-0000-7000-8000-000000000003";
  allowed.add(sid);
  const errors: string[] = [];
  const host = new SubagentHost(blocked, new Map(), (kind, data) => errors.push(`${kind}:${data}`));
  try {
    if (process.platform === "win32") {
      const blocker = net.createServer();
      await new Promise<void>((resolve, reject) => blocker.once("listening", resolve).once("error", reject).listen(host.socket));
      try {
        assert.deepEqual(await host.mcpServers(sid), []);
      } finally {
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    } else {
      fs.writeFileSync(blocked, "file");
      assert.deepEqual(await host.mcpServers(sid), []);
      fs.rmSync(blocked);
    }
    assert.ok(errors.some((e) => e.startsWith("agents-socket:")));
    assert.equal((await host.mcpServers(sid)).length, 1, "a later session retries once the endpoint is free");
  } finally {
    host.close();
  }
});

test("spawned pi-agent helper completes an MCP initialize round trip directly against SubagentHost", async () => {
  const home = path.join(env.root, "direct-relay");
  const sid = "00000000-0000-7000-8000-000000000004";
  allowed.add(sid);
  const host = new SubagentHost(home, new Map(), () => {});
  try {
    const [cfg] = await host.mcpServers(sid);
    assert.ok(cfg, "host returned MCP server config");
    const envVars = Object.fromEntries(cfg.env.map((e: { name: string; value: string }) => [e.name, e.value]));
    const child = spawn(cfg.command, cfg.args, { env: { ...process.env, ...envVars }, stdio: ["pipe", "pipe", "pipe"] });
    try {
      const response = await new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for MCP initialize response")), 5000);
        readline.createInterface({ input: child.stdout }).once("line", (line) => {
          clearTimeout(timer);
          resolve(JSON.parse(line));
        });
        child.once("error", (err) => { clearTimeout(timer); reject(err); });
        child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`helper exited early with ${code}`)); });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
      });
      assert.equal(response.id, 1);
      assert.equal(response.result?.serverInfo?.name, "pi");
    } finally {
      child.stdin.end();
      child.kill();
    }
  } finally {
    host.close();
  }
});
