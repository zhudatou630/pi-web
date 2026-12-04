// /agy usage: agy's quota windows (`agy usage --json`), and what the account spent in each weekly
// window per pi's own session files, scaled up by the used share to a full week.
import fs from "node:fs/promises";
import path from "node:path";

/** One agy reply's billed totals, from a pi session file. */
export interface Spend {
  ts: number;
  /** Quota group: Gemini, or Claude and GPT ("3p"). */
  pool: "gemini" | "3p";
  tokens: number;
  cost: number;
}

const WINDOW_MS: Record<string, number> = { weekly: 7 * 86_400_000, "5h": 5 * 3_600_000 };
const BAR = 12;
const MARK = '"provider":"antigravity"';
const BILLED_MARK = '"billed"';
const READ_CONCURRENCY = 4;

/** Billed totals of agy replies in session files touched since `since`. */
export async function readSpend(sessionsDir: string, since: number): Promise<Spend[]> {
  const files: string[] = [];
  const collect = async (dir: string): Promise<void> => {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await collect(p);
      else if (e.name.endsWith(".jsonl")) files.push(p);
    }
  };
  await collect(sessionsDir);
  if (!files.length) return [];

  const out: Spend[] = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < files.length) {
      const p = files[cursor++];
      try {
        if ((await fs.stat(p)).mtimeMs < since) continue;
        const text = await fs.readFile(p, "utf8");
        let at = text.indexOf(BILLED_MARK);
        if (at < 0) continue;
        // a fork, side chat or subagent copies earlier replies into its file: count only its own, made after its header
        const nl = text.indexOf("\n");
        const from = Math.max(since, Date.parse(JSON.parse(nl < 0 ? text : text.slice(0, nl)).timestamp) || Infinity);
        // jump by "billed" first: intermediate toolUse replies name antigravity without billed totals
        for (; at >= 0; at = text.indexOf(BILLED_MARK, at + 1)) {
          const start = text.lastIndexOf("\n", at) + 1;
          const end = text.indexOf("\n", at);
          const line = text.slice(start, end < 0 ? undefined : end);
          at = end < 0 ? text.length : end; // one line, however often it mentions billed
          if (!line.includes(MARK)) continue;
          let m;
          try { m = JSON.parse(line).message; } catch { continue; } // a line still being written
          const b = m?.usage?.billed;
          if (m?.role !== "assistant" || m.provider !== "antigravity" || !b || !(m.timestamp >= from)) continue;
          out.push({
            ts: m.timestamp,
            pool: /^gemini/i.test(m.model ?? "") ? "gemini" : "3p",
            tokens: b.input + b.cacheRead + b.cacheWrite + b.output,
            cost: m.usage.cost?.total ?? 0,
          });
        }
      } catch {} // a file being written or removed: skip it
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, worker));
  return out;
}

/**
 * When the account agy now runs as was the active one, from agy-swap's switch history.
 * shortcut: agy-swap is a local account switcher; without its history the whole window counts.
 */
export async function readAccount(historyFile: string, now: number): Promise<[number, number][] | undefined> {
  let switches: { at: number; email: string }[];
  try {
    switches = (await fs.readFile(historyFile, "utf8")).split("\n").flatMap((line) => {
      try {
        const e = JSON.parse(line);
        const at = Date.parse(e.at);
        return e.kind === "switch" && typeof e.email === "string" && at ? [{ at, email: e.email }] : [];
      } catch { return []; }
    }).sort((a, b) => a.at - b.at);
  } catch { return undefined; }
  const email = switches.at(-1)?.email;
  if (!email) return undefined;
  return switches.flatMap((s, i): [number, number][] => s.email === email ? [[s.at, switches[i + 1]?.at ?? now]] : []);
}

/** The usage report, or undefined when `json` holds no quota. */
export function usageReport(json: string, o: { now: number; spend: Spend[]; spans?: [number, number][] }): string | undefined {
  let groups: any[];
  try { groups = JSON.parse(json)?.command?.data?.groups; } catch { return undefined; }
  if (!Array.isArray(groups) || !groups.length) return undefined;
  const rows: { label: string; line?: string; spent?: string }[] = [];
  for (const g of groups) {
    const group = String(g.name ?? "").replace(/^Claude and GPT models$/i, "Claude/GPT").replace(/ models$/i, "");
    const buckets: any[] = g.buckets ?? [];
    // agy sends 1970 for a window that has not started
    const live = (b: any) => Date.parse(b.reset_time) > o.now && WINDOW_MS[b.window];
    if (buckets.length && buckets.every((b) => !live(b) && b.remaining_fraction === 1)) { rows.push({ label: group, line: "unused" }); continue; }
    for (const b of buckets) {
      const label = b.window === "5h" ? `${group} 5h` : group;
      if (typeof b.remaining_fraction !== "number") { rows.push({ label, line: "unknown" }); continue; }
      const used = (1 - b.remaining_fraction) * 100;
      if (!live(b)) { rows.push({ label, line: `${pct(used)} used` }); continue; }
      const reset = Date.parse(b.reset_time), length = WINDOW_MS[b.window], start = reset - length;
      const time = Math.min(100, Math.max(0, ((o.now - start) / length) * 100));
      const row: (typeof rows)[number] = { label, line: `${bar(used)} ${pct(used)} used, ${pct(time)} of time · resets ${left(reset - o.now)}` };
      if (b.window === "weekly") {
        const pool = String(b.id ?? "").startsWith("3p") ? "3p" : "gemini";
        const s = o.spend.filter((x) => x.pool === pool && x.ts >= start && x.ts <= o.now && (!o.spans || o.spans.some(([a, z]) => x.ts >= a && x.ts < z)));
        const tokens = sum(s, "tokens"), cost = sum(s, "cost");
        // week = spent ÷ used share; month = 4 weeks
        if (tokens) row.spent = [`${tok(tokens)} · ${usd(cost)}`, ...(used > 0 ? [`week ≈ $${Math.round((cost * 100) / used)}`, `month ≈ $${Math.round((cost * 400) / used)}`] : []), `$${((cost / tokens) * 1e6).toFixed(2)}/M`].join(" · ");
      }
      rows.push(row);
    }
  }
  if (!rows.length) return undefined;
  const width = Math.max(...rows.map((r) => r.label.length));
  return rows.flatMap((r) => [`${r.label.padEnd(width)}  ${r.line}`, ...(r.spent ? [r.spent] : [])]).join("\n");
}

const sum = (s: Spend[], k: "tokens" | "cost") => s.reduce((t, x) => t + x[k], 0);

function bar(p: number): string {
  const filled = p > 0 ? Math.max(1, Math.round((Math.min(100, p) / 100) * BAR)) : 0; // any use shows
  return "█".repeat(filled) + "░".repeat(BAR - filled);
}

function pct(v: number): string {
  return Math.abs(v - Math.round(v)) < 0.05 ? `${Math.round(v)}%` : `${v.toFixed(1)}%`;
}

function usd(v: number): string {
  return `$${v.toFixed(2)}`;
}

function tok(n: number): string {
  const f = (v: number) => (Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1));
  return n >= 1e9 ? `${f(n / 1e9)}B tok` : n >= 1e6 ? `${f(n / 1e6)}M tok` : n >= 1e3 ? `${f(n / 1e3)}k tok` : `${Math.round(n)} tok`;
}

function left(ms: number): string {
  const s = Math.max(0, ms / 1000);
  if (s < 90 * 60) return `${Math.round(s / 60)}m`;
  const d = Math.floor(s / 86_400), h = Math.floor((s % 86_400) / 3600);
  return d ? (h ? `${d}d ${h}h` : `${d}d`) : `${(s / 3600).toFixed(1)}h`;
}
