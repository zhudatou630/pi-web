import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

export const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
export const jitiJsx = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });

export function makeJiti(url = import.meta.url, opts = {}) {
  return createJiti(url, { tsconfigPaths: true, ...opts });
}

export function makeTempDir(tOrAfter, prefix = "pi-web-test-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  if (typeof tOrAfter === "function") tOrAfter(cleanup);
  else if (tOrAfter && typeof tOrAfter.after === "function") tOrAfter.after(cleanup);
  return dir;
}

export async function withTempDir(fn, prefix = "pi-web-test-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function withAgentDir(fn, prefix = "pi-web-agent-") {
  return await withTempDir((dir) => withEnv({ PI_CODING_AGENT_DIR: dir }, () => fn(dir)), prefix);
}

export function writeJsonl(filePath, entries) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n")}\n`);
  return filePath;
}

export function jsonReq(url, method = "POST", body = undefined, headers = {}) {
  const u = new URL(url, "http://localhost");
  const init = {
    method,
    headers: {
      host: u.host,
      origin: u.origin,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
  };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(u.toString(), init);
}

export async function readJson(res) {
  return [res.status, await res.json()];
}
