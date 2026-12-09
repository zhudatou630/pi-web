// pi session ↔ ACP session mapping, persisted per pi session, matched by response-id anchors.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MIRROR_PREFIX = "agy_";
const RESPONSE_PREFIX = "agy:";
const MAX_BINDINGS = 5;
const MAX_PRODUCED = 200;

export interface Produced {
  id: string;
  /** error/aborted messages: pi may drop them from later contexts. */
  discardable: boolean;
}

export interface Binding {
  acpSessionId: string;
  cwd: string;
  createdAt: number;
  lastActive: number;
  produced: Produced[];
  /** Hash of a prompt whose turn failed after it reached agy: pi's automatic retry must not resend it. */
  failedKey?: string;
}

export interface BindingFile {
  v: 1;
  piSessionId: string;
  bindings: Binding[];
  /** Set by /agy new so the next prompt starts fresh instead of forking an earlier ACP session. */
  reset?: true;
}

export interface ForkCandidate {
  acpSessionId: string;
  responseId: string;
  anchor: number;
}

export class BindingStore {
  private cache = new Map<string, BindingFile>();
  private dirReady = false;
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  private file(piSessionId: string): string {
    return path.join(this.dir, `${piSessionId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
  }

  load(piSessionId: string): BindingFile {
    const cached = this.cache.get(piSessionId);
    if (cached) return cached;
    let file: BindingFile = { v: 1, piSessionId, bindings: [] };
    try {
      const data = JSON.parse(fs.readFileSync(this.file(piSessionId), "utf8")) as BindingFile;
      if (data?.v === 1 && Array.isArray(data.bindings)) file = data;
    } catch {}
    this.cache.set(piSessionId, file);
    return file;
  }

  save(data: BindingFile): void {
    data.bindings.sort((a, b) => b.lastActive - a.lastActive);
    data.bindings = data.bindings.slice(0, MAX_BINDINGS);
    for (const b of data.bindings) b.produced = b.produced.slice(-MAX_PRODUCED);
    if (!this.dirReady) {
      fs.mkdirSync(this.dir, { recursive: true });
      this.dirReady = true;
    }
    const file = this.file(data.piSessionId);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    this.cache.set(data.piSessionId, data);
  }

  /** Delete mapping files untouched for maxAgeMs. */
  prune(maxAgeMs: number): void {
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch { return; }
    const cutoff = Date.now() - maxAgeMs;
    for (const name of names) {
      const file = path.join(this.dir, name);
      try { if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file); } catch {}
    }
  }

  /**
   * Find a settled parent ACP session whose latest produced reply is the last agy message in `messages`.
   * Only matches the authoring ACP session at its exact head (no later replies, not even failed ones),
   * so native `session/fork` never leaks turns from a parent that has moved on or from a mid-history branch.
   */
  findForkSource(messages: readonly any[], excludePiSessionId: string, hints: readonly string[] = []): ForkCandidate | undefined {
    let anchor = -1;
    let id = "";
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isOurResponse(messages[i])) { anchor = i; id = messages[i].responseId as string; break; }
    }
    if (anchor < 0) return undefined;
    const prefix = responseIdPrefix(id);
    if (!prefix) return undefined;

    const matchFile = (data: BindingFile | undefined): ForkCandidate | undefined => {
      if (!data || data.piSessionId === excludePiSessionId) return undefined;
      for (const b of data.bindings) {
        if (!b.acpSessionId.startsWith(prefix) || b.failedKey || !b.produced.length) continue;
        const last = b.produced[b.produced.length - 1];
        if (last.id === id && !last.discardable) return { acpSessionId: b.acpSessionId, responseId: id, anchor };
      }
      return undefined;
    };

    const checked = new Set<string>([excludePiSessionId]);
    for (const cached of this.cache.values()) {
      checked.add(cached.piSessionId);
      const hit = matchFile(cached);
      if (hit) return hit;
    }
    for (const hint of hints) {
      if (!hint || checked.has(hint)) continue;
      checked.add(hint);
      const p = this.file(hint);
      if (!fs.existsSync(p)) continue;
      const hit = matchFile(this.load(hint));
      if (hit) return hit;
    }
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch { return undefined; }
    const checkedFiles = new Set<string>([...checked].map((sid) => path.basename(this.file(sid))));
    for (const name of names) {
      if (!name.endsWith(".json") || checkedFiles.has(name)) continue;
      try {
        const text = fs.readFileSync(path.join(this.dir, name), "utf8");
        if (!text.includes(id)) continue;
        const data = JSON.parse(text) as BindingFile;
        if (data?.v !== 1 || !Array.isArray(data.bindings)) continue;
        const hit = matchFile(data);
        if (hit) return hit;
      } catch {}
    }
    return undefined;
  }
}

export function newResponseId(acpSessionId: string): string {
  return `${RESPONSE_PREFIX}${acpSessionId.slice(0, 8)}:${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}

export function isOurResponse(msg: any): boolean {
  return msg?.role === "assistant" && typeof msg.responseId === "string" && msg.responseId.startsWith(RESPONSE_PREFIX);
}

function responseIdPrefix(id: string): string | undefined {
  if (!id.startsWith(RESPONSE_PREFIX)) return undefined;
  const end = id.indexOf(":", RESPONSE_PREFIX.length);
  return end > RESPONSE_PREFIX.length ? id.slice(RESPONSE_PREFIX.length, end) : undefined;
}

/** Parent pi session IDs hinted by a forked or side-chat session header, if present. */
export function parentSessionHints(header: unknown): string[] {
  if (!header || typeof header !== "object") return [];
  const h = header as Record<string, any>;
  const out: string[] = [];
  const sideParent = h.piWebSide?.parentSessionId;
  if (typeof sideParent === "string" && sideParent) out.push(sideParent);
  if (typeof h.parentSession === "string" && h.parentSession) {
    const m = /_([0-9a-f-]{8,})\.jsonl$/i.exec(h.parentSession);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

export function inputHash(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);
}

export interface Match {
  binding: Binding;
  /** Index of the anchor message in the context; -1 when agy has not replied in this context yet. */
  anchor: number;
}

/**
 * Find the binding that produced the last agy assistant message in `messages`.
 * Returns undefined when there is no agy message, or the anchor's binding has produced
 * non-discardable messages after it (the context took a different branch).
 */
export function matchBinding(file: BindingFile, messages: readonly any[]): Match | undefined {
  if (!messages.some(isOurResponse)) {
    // nothing from agy in the context yet: reuse a session whose replies were all dropped
    // (first-turn errors), so a retry does not open a new ACP session
    const binding = file.bindings.find((b) => b.produced.length > 0 && b.produced.every((p) => p.discardable));
    return binding ? { binding, anchor: -1 } : undefined;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!isOurResponse(messages[i])) continue;
    const id = messages[i].responseId as string;
    for (const binding of file.bindings) {
      const at = binding.produced.findIndex((p) => p.id === id);
      if (at < 0) continue;
      const later = binding.produced.slice(at + 1);
      if (later.every((p) => p.discardable)) return { binding, anchor: i };
      return undefined;
    }
    return undefined;
  }
  return undefined;
}

/** Messages after the anchor that agy has not seen: drop mirror results and our own discardable replies. */
export function newInputs(messages: readonly any[], anchor: number): any[] {
  const after = anchor >= 0 ? messages.slice(anchor + 1) : splitFresh(messages).inputs;
  return after.filter((m) => {
    if (m.role === "system") return false;
    if (m.role === "toolResult" && typeof m.toolName === "string" && m.toolName.startsWith(MIRROR_PREFIX)) return false;
    if (isOurResponse(m)) return false;
    return true;
  });
}

/** For a fresh ACP session: history to replay + trailing new input (after the last assistant). */
export function splitFresh(messages: readonly any[]): { history: any[]; inputs: any[] } {
  const conv = messages.filter((m) => m.role !== "system");
  let lastAssistant = -1;
  for (let i = conv.length - 1; i >= 0; i--) {
    if (conv[i].role === "assistant") { lastAssistant = i; break; }
  }
  return { history: conv.slice(0, lastAssistant + 1), inputs: conv.slice(lastAssistant + 1) };
}
