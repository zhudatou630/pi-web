// pi-agy-acp: Antigravity CLI (`agy acp`) as the pi provider "antigravity".
import { execFile, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { createProvider } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type BindingFile, inputHash } from "./bindings.ts";
import { PROVIDER_ID, toPiModels } from "./catalog.ts";
import { MIRROR_TOOLS, mirrorResult } from "./mirror.ts";
import { compactAgy, createStreamSimple, type Instance } from "./provider.ts";
import { type AcpSession, getRuntime, type Runtime } from "./runtime.ts";
import { readAccount, readSpend, usageReport } from "./usage.ts";

const MIRROR_LABELS: Record<string, string> = {
  agy_bash: "agy command",
  agy_edit: "agy edit",
  agy_write: "agy write",
  agy_read: "agy read",
  agy_tool: "agy tool",
  agy_todo: "agy plan",
};

/** pi's write-capable built-ins; a session with none active is read-only (pi-web's preset uses the same rule). */
const WRITE_TOOLS = ["bash", "powershell", "edit", "write"];

const SUBCOMMANDS = ["status", "usage", "models refresh", "login", "new", "compact", "debug on", "debug off", "restart"];

export default function piAgyAcp(pi: ExtensionAPI) {
  const rt = getRuntime();
  let ctx: any;
  let session: AcpSession | undefined;
  let file: BindingFile | undefined;
  let generation = new AbortController();
  let unregister: (() => void) | undefined;

  const inst: Instance = {
    runtime: rt,
    get generation() { return generation.signal; },
    ctx: () => ctx,
    sessionId: () => ctx?.sessionManager?.getSessionId?.(),
    onTitle: (title) => {
      try { if (!pi.getSessionName()) pi.setSessionName(title); } catch {}
    },
    onWake: () => wake(),
    readOnly: () => !pi.getActiveTools().some((name) => WRITE_TOOLS.includes(name)),
    attach: (s, f) => {
      // another branch's ACP session no longer reports into this pi session
      if (session && session !== s && session.owner === inst) session.owner = undefined;
      session = s; file = f;
    },
    session: () => session,
  };

  const isOurModel = () => ctx?.model?.provider === PROVIDER_ID;
  const compact = (signal?: AbortSignal) => compactAgy(inst, { model: ctx.model.id, piLevel: pi.getThinkingLevel() }, signal);

  // agy talks on its own (a background job finished) and no pi reply is open: start one so the
  // report shows up now. Busy (finishing a reply, compacting): queue it, or retry shortly.
  const wake = (attempt = 0): void => {
    if (!isOurModel() || attempt > 30) return;
    try {
      pi.sendMessage({ customType: "agy-wake", content: "[agy] Background task update", display: true },
        ctx?.isIdle?.() ? { triggerTurn: true } : { triggerTurn: true, deliverAs: "followUp" });
    } catch {
      setTimeout(() => wake(attempt + 1), 2000).unref();
    }
  };

  // -- provider ---------------------------------------------------------------
  const streamSimple = createStreamSimple(inst);
  const registerProvider = () => {
    pi.registerProvider(createProvider({
      id: PROVIDER_ID,
      name: "Antigravity",
      auth: {
        apiKey: {
          name: "Antigravity CLI",
          // Ambient: the official CLI owns the login; we only report whether it is installed.
          resolve: async () => (rt.agyPath() ? { auth: {}, source: "Antigravity CLI (agy)" } : undefined),
        },
      },
      models: toPiModels(rt.catalog) as any,
      api: { stream: streamSimple as any, streamSimple: streamSimple as any },
    }));
  };
  registerProvider();

  // -- mirror tools: executable for pi's loop, hidden from every model --------
  const params = Type.Object({}, { additionalProperties: true });
  for (const name of MIRROR_TOOLS) {
    pi.registerTool({
      name,
      label: MIRROR_LABELS[name],
      description: "Internal display mirror of an action Antigravity (agy) already performed. Never call this tool.",
      parameters: params,
      // each mirror hides itself, so deactivating one never exposes the others
      prepareLoadout: () => ({ hiddenDeclarations: [name] }),
      async execute(toolCallId, _params, signal, onUpdate, toolCtx) {
        ctx = toolCtx ?? ctx;
        const owner = session?.tools.has(toolCallId) ? session : undefined;
        if (!owner) {
          return { content: [{ type: "text", text: "No state for this agy tool call (agy may have restarted)." }], details: {}, isError: true };
        }
        const onAbort = () => rt.cancel(owner);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
        let lastStatus = "";
        try {
          const state = await owner.waitTool(toolCallId, signal, (s) => {
            const statusKey = `${s.status}:${s.holding ? 1 : 0}`;
            if (statusKey === lastStatus || !onUpdate) return;
            lastStatus = statusKey;
            const note = s.status === "pending" ? "Waiting for permission…" : s.status === "in_progress" ? (s.holding ? "Running in background, waiting for completion…" : "agy is running…") : "";
            if (note) onUpdate({ content: [{ type: "text", text: note }], details: undefined as any });
          });
          return await mirrorResult(state) as any;
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      },
    });
  }

  // -- context capture --------------------------------------------------------
  const capture = (_event: unknown, c: any) => { ctx = c; };
  pi.on("session_start", capture);
  pi.on("before_agent_start", capture);
  pi.on("turn_start", capture);
  pi.on("model_select", capture);

  // Immediate steer: send to agy now; pi inserts the message at the next boundary and the
  // provider recognises it as already delivered.
  pi.on("input", (event: any, c: any) => {
    ctx = c;
    if (event.streamingBehavior !== "steer" || !isOurModel()) return { action: "continue" };
    const s = session;
    const turn = s?.activeTurn;
    const text = String(event.text ?? "").trim();
    // Only plain text goes out early: templates/skills expand after this hook (or as multi-skill
    // envelopes before it) and images still need pi's normalisation, so those wait for pi's own
    // delivery at the next boundary.
    if (!s || !turn || turn.ended || !text || text.startsWith("/") || text.startsWith("<skill ") || event.images?.length) return { action: "continue" };
    const hash = inputHash(text);
    turn.delivered.push(hash);
    turn.release(); // text before the steer stays before it
    if (turn.pumping) turn.queue.push({ kind: "yield" });
    rt.debug.write("steer", { sessionId: s.id });
    rt.prompt(s, [{ type: "text", text }]).catch(() => {
      const at = turn.delivered.indexOf(hash);
      if (at >= 0) turn.delivered.splice(at, 1); // not sent: let pi's delivery send it
    });
    return { action: "continue" };
  });

  // The wake message only opens a reply in pi; no model (agy included) should see it.
  pi.on("context", (event: any) => ({
    messages: event.messages.filter((m: any) => !(m.role === "custom" && m.customType === "agy-wake")),
  }));

  // pi's /compact (and pi-web's button) shortens pi's history only: compact the agy session too,
  // then let pi summarize as usual. Other models in this session read pi's history.
  pi.on("session_before_compact", async (event: any, c: any) => {
    ctx = c;
    if (!isOurModel()) return;
    try {
      if (await compact(event.signal) === "busy") c.ui?.notify?.("agy is still working, so only this chat's history was compacted.", "warning");
    } catch (err) {
      if (!event.signal?.aborted) c.ui?.notify?.(`Couldn't compact agy's context (${err instanceof Error ? err.message : String(err)}). This chat's history is still compacted.`, "warning");
    }
  });

  // live sessions follow catalog changes; services-only loads (pi-web's model list) never subscribe
  const onCatalog = () => registerProvider();
  pi.on("session_start", (_event, c) => {
    if (generation.signal.aborted) generation = new AbortController();
    rt.listeners.add(onCatalog);
    rt.instances.add(inst);
    unregister?.();
    const registry = (globalThis as any)[Symbol.for("@calmabacus/pi-web/session-liveness/v1")];
    if (registry?.version === 1 && typeof registry.register === "function") unregister = registry.register({
      name: "antigravity", sessionId: c.sessionManager.getSessionId(), sessionFile: c.sessionManager.getSessionFile(),
      isActive: () => rt.isOwnerActive(inst),
    });
  });

  pi.registerCommand("agy", {
    description: "Antigravity: status | usage | models refresh | login | new | compact | debug on|off | restart",
    getArgumentCompletions: (prefix: string) => SUBCOMMANDS.filter((i) => i.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args, c) => {
      ctx = c;
      // pi-web has no argument completion: a bare /agy offers the subcommands instead
      const typed = args.trim() || (c.hasUI ? await c.ui.select("Antigravity", SUBCOMMANDS) : "status");
      if (!typed) return;
      const [sub, ...rest] = typed.split(/\s+/);
      const arg = rest.join(" ");
      const notify = (msg: string, level: "info" | "warning" | "error" = "info") => c.ui.notify(msg, level);
      try {
        switch (sub) {
          case "status": return notify(status(rt, session));
          case "usage": {
            const command = rt.agyPath();
            if (!command) return notify("agy is not installed. Install the Antigravity CLI.", "error");
            notify("Checking quota…");
            const now = Date.now();
            const [{ out, failed }, spend, spans] = await Promise.all([
              new Promise<{ out: string; failed?: string }>((resolve) => {
                execFile(command, ["usage", "--json"], { env: rt.childEnv(), timeout: 60_000 }, (e, out, err) => resolve({
                  out: String(out),
                  failed: !e ? undefined : e.killed ? "agy did not answer within a minute." : String(err).trim() || String(out).trim() || e.message,
                }));
              }),
              readSpend(path.join(getAgentDir(), "sessions"), now - 7 * 86_400_000),
              readAccount(path.join(os.homedir(), ".gemini/agy-swap/history-v1.jsonl"), now),
            ]);
            const text = !failed && usageReport(out, { now, spend, spans });
            return text ? notify(text) : notify(`Couldn't get quota.${tail(failed ?? out)}`, "error");
          }
          case "models": {
            notify("Refreshing the model list…");
            const cat = await rt.refreshCatalog();
            return notify(`Model list updated: ${cat.models.length} models.`);
          }
          case "login": return await login(rt, c);
          case "new": {
            const f = ensureFile();
            generation.abort();
            generation = new AbortController();
            const release = rt.releaseOwner(inst, f.bindings.map((b) => b.acpSessionId));
            f.bindings = [];
            rt.store.save(f);
            session = undefined;
            await release;
            return notify("Your next message starts a new agy conversation. This chat is kept and passed along.");
          }
          case "compact": {
            if (!isOurModel()) return notify("Select an Antigravity model first.", "warning");
            notify("Compacting agy's context… Sending a message interrupts it.");
            const result = await compact();
            if (result === "none") return notify("Nothing to compact: agy has not been used in this chat yet.");
            if (result === "busy") return notify("agy is still working. Try again when it is done.", "warning");
            return notify("agy's context is compacted. This chat is unchanged.");
          }
          case "debug": {
            if (arg === "off") { rt.debug.disable(); return notify("Debug log off."); }
            return notify(`Debug log on: ${rt.debug.enable()}`);
          }
          case "restart": {
            if (session) await rt.closeSession(session.id, session);
            else await rt.releaseOwner(inst);
            return notify("agy stopped. It starts again with your next message and picks up this chat.");
          }
          default: return notify(`Unknown command: /agy ${sub}. Type /agy to see the options.`, "warning");
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), "error");
      }
    },
  });

  const ensureFile = (): BindingFile => {
    const id = inst.sessionId() ?? "unbound";
    if (file?.piSessionId !== id) file = rt.store.load(id);
    return file;
  };

  pi.on("session_shutdown", () => {
    rt.listeners.delete(onCatalog);
    rt.instances.delete(inst);
    generation.abort();
    unregister?.();
    return rt.releaseOwner(inst);
  });
}

function status(rt: Runtime, session: AcpSession | undefined): string {
  if (!rt.agyPath()) return "agy is not installed. Install the Antigravity CLI.";
  const level = session?.current("thought_level");
  let running = 0;
  for (const proc of rt.procs) if (proc.alive) running++;
  const lines = [
    `Plan: ${rt.catalog.tier ?? "unknown"}`,
    session ? `Model: ${session.current("model")}${level ? `, thinking ${level}` : ""}` : "",
    session?.proc.alive ? `agy: running${session.agyVersion ? ` (v${session.agyVersion})` : ""}` : "agy: starts with your next message",
    // README: continue it in a terminal with `agy --conversation <id>`
    session ? `Conversation: ${session.id}` : "",
    `Processes: ${running} running`,
    rt.debug.enabled ? `Debug log: ${rt.debug.file}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

/** Official terminal login (`agy acp --login`): show the URL, collect the code, verify. */
async function login(rt: Runtime, c: any): Promise<void> {
  const command = rt.agyPath();
  if (!command) return c.ui.notify("agy is not installed. Install the Antigravity CLI.", "error");
  // Without a display agy prints the URL instead of opening a local browser.
  const child = spawn(command, ["acp", "--login"], { env: rt.childEnv({ DISPLAY: undefined, WAYLAND_DISPLAY: undefined, BROWSER: undefined }), stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => {}); // EPIPE if it already exited; reported via the exit code
  let out = "";
  const exited = new Promise<number | null>((r) => {
    child.on("exit", (code) => r(code));
    child.on("error", (err) => { out += String(err); r(-1); });
  });
  try {
    await loginFlow(rt, c, child, exited, () => out, (s) => { out += s; });
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

async function loginFlow(rt: Runtime, c: any, child: ReturnType<typeof spawn>, exited: Promise<number | null>, output: () => string, append: (s: string) => void): Promise<void> {
  const url = await new Promise<string | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 20_000);
    const onData = (d: Buffer) => {
      append(d.toString());
      const m = output().match(/https:\/\/accounts\.google\.com\/\S+/);
      if (m) { clearTimeout(timer); resolve(m[0]); }
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    void exited.then(() => { clearTimeout(timer); resolve(undefined); });
  });
  if (!url) return c.ui.notify(`Sign-in failed: agy gave no sign-in link.${tail(output())}`, "error");
  // the notice makes the link clickable; the dialog keeps it for when the notice is gone
  c.ui.notify(`Sign in with Google: ${url}`, "info");
  const code = await c.ui.input(`Sign in with Google, then paste the code (or the address of the page you land on):\n\n${url}`, "Code or address", { timeout: 600_000 });
  if (!code?.trim()) return c.ui.notify("Sign-in cancelled.", "warning");
  child.stdin!.write(code.trim() + "\n");
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([exited, new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), 120_000); })]);
  clearTimeout(timer);
  if (result === "timeout") return c.ui.notify("Sign-in timed out. Try again.", "error");
  if (result !== 0) return c.ui.notify(`Sign-in failed.${tail(output())}`, "error");
  await rt.shutdown(); // next start picks up the new credentials
  try {
    await rt.listSessionIds();
    c.ui.notify("Signed in to Antigravity.", "info");
  } catch (err) {
    c.ui.notify(`Signed in, but agy did not respond: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
}

/** The last few lines of agy's output, for a failure notice. */
function tail(output: string): string {
  const lines = output.trim().split("\n").slice(-3).join("\n").slice(-300);
  return lines ? `\n${lines}` : "";
}
