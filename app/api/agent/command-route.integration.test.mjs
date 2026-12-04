import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// Isolate SDK settings, session storage and credentials before loading either route.
const root = await mkdtemp(join(tmpdir(), "pi-web-command-route-"));
const env = { HOME: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1" };
const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
Object.assign(process.env, env);
test.after(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const { POST } = await jiti.import("./[id]/route.ts");
const { POST: createAgent } = await jiti.import("./new/route.ts");

function request(id, body) {
  return new Request(`http://localhost/api/agent/${id}`, { method: "POST", body });
}

async function command(id, body, status, expected) {
  const response = await POST(request(id, body), { params: Promise.resolve({ id }) });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  if (expected) assert.deepEqual(result, expected);
  return result;
}

test("agent commands return explicit refusal statuses without changing rejection payloads", async (t) => {
  const cwd = join(root, "project");
  await mkdir(cwd);
  const unavailable = await createAgent(request("new", JSON.stringify({
    cwd, type: "ensure_session", toolNames: [], provider: "unknown", modelId: "missing",
  })));
  assert.equal(unavailable.status, 400);
  assert.deepEqual(await unavailable.json(), { error: "Model is not available: unknown/missing" });

  const created = await createAgent(request("new", JSON.stringify({ cwd, type: "ensure_session", toolNames: [] })));
  const newSession = await created.json();
  assert.equal(created.status, 200, JSON.stringify(newSession));
  const id = newSession.sessionId;
  t.after(() => globalThis.__piSessions.get(id)?.shutdown());

  await command(id, "{", 400, { error: "Request body must be JSON" });
  for (const [body, error] of [
    [{ type: "unknown_command" }, "Unsupported command: unknown_command"],
    [{ type: "set_session_name", name: "  " }, "Session name cannot be empty"],
    [{ type: "set_model", provider: "unknown", modelId: "missing" }, "Model not found: unknown/missing"],
    [{ type: "set_tools", toolNames: [1] }, "toolNames must be an array of strings"],
    [{ type: "set_tools", toolNames: ["not-a-tool"] }, "toolNames must contain only built-in tool names"],
  ]) {
    await command(id, JSON.stringify(body), 400, { error });
  }

  const prompt = JSON.stringify({ type: "prompt", message: "hello" });
  const rejected = { code: "prompt_rejected", accepted: false };
  await command(randomUUID(), prompt, 404, { error: "Session not found", ...rejected });
  await rm(cwd, { recursive: true });
  await command(id, prompt, 409, {
    error: `Directory does not exist: ${cwd}`, reason: "cwd-missing", cwd, ...rejected,
  });
  const state = await command(id, JSON.stringify({ type: "get_state" }), 200);
  assert.equal(state.success, true);
  assert.equal(state.data.isStreaming, false);
});
