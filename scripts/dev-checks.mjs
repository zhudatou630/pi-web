#!/usr/bin/env node
// Fast incremental runner for test, lint, typecheck, and build.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const ROOT_DIR = path.resolve(path.dirname(SCRIPT_PATH), "..");
const CACHE_DIR = path.join(ROOT_DIR, ".next", "cache");
const STAMP_DIR = path.join(CACHE_DIR, "stamps");
const COMPILE_CACHE_DIR = path.join(CACHE_DIR, "node-compile");

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".pi",
  ".claude",
  "test-results",
  "coverage",
  "out",
  "build",
  "dist",
]);

const DEFAULT_TEST_GLOBS = [
  "app/**/*.test.mjs",
  "bin/**/*.test.mjs",
  "components/**/*.test.mjs",
  "hooks/**/*.test.mjs",
  "lib/**/*.test.mjs",
  "public/**/*.test.mjs",
];

function statLine(absPath) {
  try {
    const s = fs.statSync(absPath, { bigint: true });
    return `${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch {
    return "missing";
  }
}

/** Escape `[` so `node --test` treats `[id]` / `[provider]` route paths as literals, not globs. */
export function escapeTestGlob(filePath) {
  return filePath.replace(/\[/g, "[[]");
}

export function collectFiles(rootDir, relDirs, predicate, out = []) {
  for (const relDir of relDirs) {
    const startDir = relDir ? path.join(rootDir, relDir) : rootDir;
    if (!fs.existsSync(startDir)) continue;
    const stack = [startDir];
    while (stack.length > 0) {
      const current = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.name.endsWith(".tsbuildinfo")) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (relDir !== "" && !SKIP_DIRS.has(entry.name)) stack.push(full);
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          const rel = path.relative(rootDir, full).replaceAll("\\", "/");
          if (!predicate || predicate(rel)) out.push(rel);
        }
      }
    }
  }
  return out;
}

export function computeWorkspaceStamp({
  rootDir = ROOT_DIR,
  files = [],
  dirs = [],
  extraDirs = [],
  includeRootFiles = false,
  predicate,
  env = {},
}) {
  const hash = createHash("sha256");
  hash.update(`v2\0${process.version}\0${process.platform}\0`);
  for (const [k, v] of Object.entries(env).sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(`env:${k}=${v ?? ""}\0`);
  }
  for (const baseFile of ["package.json", "package-lock.json", "node_modules/.package-lock.json", ...files]) {
    hash.update(`f:${baseFile}:${statLine(path.join(rootDir, baseFile))}\0`);
  }
  if (includeRootFiles) {
    for (const rel of collectFiles(rootDir, [""], predicate)) {
      hash.update(`r:${rel}:${statLine(path.join(rootDir, rel))}\0`);
    }
  }
  for (const rel of collectFiles(rootDir, dirs, predicate)) {
    hash.update(`d:${rel}:${statLine(path.join(rootDir, rel))}\0`);
  }
  // Extra dirs inside otherwise-skipped trees (e.g. .next/types), content-hashed so
  // idempotent regenerations during `next build` do not invalidate typecheck stamps.
  for (const extra of extraDirs) {
    const start = path.join(rootDir, extra);
    if (!fs.existsSync(start)) {
      hash.update(`x:${extra}:missing\0`);
      continue;
    }
    const stack = [start];
    while (stack.length > 0) {
      const cur = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          const rel = path.relative(rootDir, full).replaceAll("\\", "/");
          const contentDigest = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
          hash.update(`x:${rel}:${contentDigest}\0`);
        }
      }
    }
  }
  return hash.digest("hex");
}

function readStamp(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(STAMP_DIR, `${name}.json`), "utf8")).digest;
  } catch {
    return null;
  }
}

function writeStamp(name, digest) {
  fs.mkdirSync(STAMP_DIR, { recursive: true });
  fs.writeFileSync(path.join(STAMP_DIR, `${name}.json`), JSON.stringify({ digest, updatedAt: Date.now() }));
}

const ISOLATED_TEST_SOURCE_RE = new RegExp([
  "\\bdescribe\\s*\\(",
  "mock\\.(?:timers|method)",
  "PrismLight",
  "\\bglobalThis\\b",
  "\\bprocess\\.env\\b",
  "moduleCache\\s*:\\s*false",
  "jsx\\s*:",
  "process\\.chdir\\b",
].join("|"));

export function needsIsolatedProcess(relPath, source) {
  if (relPath.endsWith(".integration.test.mjs")) return true;
  return ISOLATED_TEST_SOURCE_RE.test(source);
}

const activeChildren = new Set();

function childEnv(extra = {}) {
  fs.mkdirSync(COMPILE_CACHE_DIR, { recursive: true });
  return {
    ...process.env,
    NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || COMPILE_CACHE_DIR,
    ...extra,
  };
}

function runCommand(bin, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd ?? ROOT_DIR,
      env: childEnv(opts.env),
      stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";
    if (opts.capture) {
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
    }
    child.on("close", (code, signal) => {
      activeChildren.delete(child);
      resolve({ code: code ?? (signal ? 1 : 0), stdout, stderr });
    });
  });
}

function formatTestFailure(stdout, stderr) {
  const parts = [];
  const failMarker = stdout.indexOf("✖ failing tests:");
  if (failMarker >= 0) {
    parts.push(stdout.slice(failMarker).trimEnd());
  } else if (stdout.trim()) {
    parts.push(stdout.slice(-4000).trimEnd());
  }
  if (stderr.trim()) {
    parts.push(stderr.slice(-2000).trimEnd());
  }
  return parts.join("\n") || "(no output)";
}

async function cmdTest(args, force) {
  if (args.length > 0) {
    const hasPositional = args.some((a) => !a.startsWith("-"));
    const mappedArgs = args.map((a) => (!a.startsWith("-") && fs.existsSync(path.resolve(ROOT_DIR, a)) ? escapeTestGlob(a) : a));
    const finalArgs = hasPositional ? mappedArgs : [...mappedArgs, ...DEFAULT_TEST_GLOBS];
    const tempAgent = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-"));
    try {
      const res = await runCommand(process.execPath, ["--test", ...finalArgs], {
        env: { PI_CODING_AGENT_DIR: tempAgent },
      });
      return res.code;
    } finally {
      fs.rmSync(tempAgent, { recursive: true, force: true });
    }
  }

  const mainStamp = computeWorkspaceStamp({
    files: ["tsconfig.json", "scripts/dev-checks.mjs"],
    includeRootFiles: true,
    dirs: ["app", "bin", "components", "hooks", "lib", "public", "types", "extensions/agy/src"],
  });
  const agyStamp = computeWorkspaceStamp({
    files: ["lib/agy.ts", "lib/paths.ts", "lib/session-liveness.ts", "scripts/dev-checks.mjs"],
    dirs: ["extensions/agy"],
  });

  const runMain = force || readStamp("test-main") !== mainStamp;
  const runAgy = force || readStamp("test-agy") !== agyStamp;
  if (!runMain && !runAgy) {
    console.log("✓ Tests up to date (cached)");
    return 0;
  }

  // Leave headroom on multi-core hosts so child MCP/ACP servers never hit startup timeouts.
  const cpus = os.availableParallelism();
  const concurrency = Math.max(2, cpus >= 8 ? cpus - 1 : cpus);
  const tasks = [];

  if (runAgy) {
    const agyDir = path.join(ROOT_DIR, "extensions", "agy");
    const agyTests = collectFiles(agyDir, ["test"], (rel) => rel.endsWith(".test.ts"));
    for (const rel of agyTests) {
      const size = fs.statSync(path.join(agyDir, rel)).size;
      tasks.push({
        domain: "agy",
        label: `extensions/agy/${rel}`,
        weight: size * 2,
        exec: (agentDir) => runCommand(process.execPath, ["--test", escapeTestGlob(rel)], {
          cwd: agyDir,
          capture: true,
          env: { PI_CODING_AGENT_DIR: agentDir },
        }),
      });
    }
  }

  if (runMain) {
    const testFiles = collectFiles(ROOT_DIR, ["app", "bin", "components", "hooks", "lib", "public"], (rel) => rel.endsWith(".test.mjs"));
    const isolated = [];
    const shardable = [];
    for (const rel of testFiles) {
      const full = path.join(ROOT_DIR, rel);
      const source = fs.readFileSync(full, "utf8");
      const size = Buffer.byteLength(source);
      if (needsIsolatedProcess(rel, source)) {
        isolated.push({ rel, size });
      } else {
        shardable.push({ rel, size });
      }
    }

    for (const item of isolated) {
      tasks.push({
        domain: "main",
        label: item.rel,
        weight: item.size,
        exec: (agentDir) => runCommand(process.execPath, ["--test", escapeTestGlob(item.rel)], {
          capture: true,
          env: { PI_CODING_AGENT_DIR: agentDir },
        }),
      });
    }

    if (shardable.length > 0) {
      shardable.sort((a, b) => b.size - a.size);
      const shardCount = Math.min(concurrency, Math.ceil(shardable.length / 8));
      const shards = Array.from({ length: shardCount }, () => ({ files: [], totalSize: 0 }));
      for (const item of shardable) {
        shards.sort((a, b) => a.totalSize - b.totalSize);
        shards[0].files.push(escapeTestGlob(item.rel));
        shards[0].totalSize += item.size;
      }
      for (const [idx, shard] of shards.entries()) {
        tasks.push({
          domain: "main",
          label: `shard-${idx + 1} (${shard.files.length} files)`,
          weight: shard.totalSize,
          // --experimental-test-isolation=none supports both Node 22 (>=22.19) and Node 24.
          exec: (agentDir) => runCommand(
            process.execPath,
            ["--test", "--experimental-test-isolation=none", "--test-concurrency=1", ...shard.files],
            { capture: true, env: { PI_CODING_AGENT_DIR: agentDir } },
          ),
        });
      }
    }
  }

  tasks.sort((a, b) => b.weight - a.weight);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-tests-"));
  const abortCleanup = (exitCode) => {
    for (const child of activeChildren) {
      try { child.kill("SIGTERM"); } catch {}
    }
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
    process.exit(exitCode);
  };
  process.once("SIGINT", () => abortCleanup(130));
  process.once("SIGTERM", () => abortCleanup(143));

  let nextIdx = 0;
  let completed = 0;
  let mainOk = true;
  let agyOk = true;
  const failures = [];
  const start = Date.now();

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, async (_, workerId) => {
      while (nextIdx < tasks.length) {
        const current = nextIdx++;
        const task = tasks[current];
        const agentDir = path.join(tempRoot, `w${workerId}-${current}`);
        fs.mkdirSync(agentDir, { recursive: true });
        const res = await task.exec(agentDir);
        completed++;
        const ranZeroTests = /(?:ℹ|#)\s+tests 0\b/.test(res.stdout);
        if (res.code !== 0 || ranZeroTests) {
          if (task.domain === "main") mainOk = false;
          if (task.domain === "agy") agyOk = false;
          const stdout = ranZeroTests && res.code === 0 ? `${res.stdout}\nError: matched 0 tests` : res.stdout;
          failures.push({ label: task.label, stdout, stderr: res.stderr });
          process.stderr.write(`✖ ${task.label}\n`);
        }
      }
    }));
  } finally {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }

  if (runMain && mainOk) writeStamp("test-main", mainStamp);
  if (runAgy && agyOk) writeStamp("test-agy", agyStamp);

  const elapsed = ((Date.now() - start) / 1000).toFixed(2);
  if (failures.length > 0) {
    for (const f of failures) {
      process.stderr.write(`\n=== Failure: ${f.label} ===\n${formatTestFailure(f.stdout, f.stderr)}\n`);
    }
    process.stderr.write(`\n✖ ${failures.length}/${completed} test unit(s) failed in ${elapsed}s\n`);
    return 1;
  }

  console.log(`✓ ${completed} test unit(s) passed in ${elapsed}s`);
  return 0;
}

async function cmdLint(args, force) {
  const eslintJs = path.join(ROOT_DIR, "node_modules", "eslint", "bin", "eslint.js");
  if (args.length > 0) {
    const res = await runCommand(process.execPath, [eslintJs, ...args]);
    return res.code;
  }

  const stamp = computeWorkspaceStamp({
    files: ["eslint.config.mjs", "tsconfig.json", "scripts/dev-checks.mjs"],
    includeRootFiles: true,
    dirs: ["app", "bin", "components", "e2e", "hooks", "lib", "public", "scripts", "types"],
    predicate: (rel) => /\.(?:[cm]?[jt]sx?|d\.ts)$/.test(rel),
  });

  if (!force && readStamp("lint") === stamp) {
    console.log("✓ Lint up to date (cached)");
    return 0;
  }

  // Run without ESLint's per-file --cache so cross-file type-aware @typescript-eslint/return-await stays sound.
  const res = await runCommand(process.execPath, [eslintJs, "."]);
  if (res.code === 0) writeStamp("lint", stamp);
  return res.code;
}

async function cmdTypecheck(args, force) {
  const tscJs = path.join(ROOT_DIR, "node_modules", "typescript", "bin", "tsc");
  if (args.length > 0) {
    const res = await runCommand(process.execPath, [tscJs, "--noEmit", ...args]);
    return res.code;
  }

  const rootStamp = computeWorkspaceStamp({
    files: ["tsconfig.json", "scripts/dev-checks.mjs"],
    includeRootFiles: true,
    dirs: ["app", "components", "hooks", "lib", "types"],
    extraDirs: [".next/types", ".next/dev/types"],
    predicate: (rel) => /\.(?:[cm]?tsx?|d\.ts|json)$/.test(rel),
  });
  const agyStamp = computeWorkspaceStamp({
    files: ["extensions/agy/tsconfig.json", "lib/agy.ts", "lib/paths.ts", "lib/session-liveness.ts", "scripts/dev-checks.mjs"],
    dirs: ["extensions/agy"],
    predicate: (rel) => /\.(?:[cm]?tsx?|d\.ts|json)$/.test(rel),
  });

  const rootBuildInfo = fs.existsSync(path.join(ROOT_DIR, "tsconfig.tsbuildinfo"));
  const agyBuildInfo = fs.existsSync(path.join(ROOT_DIR, "extensions", "agy", "tsconfig.tsbuildinfo"));
  const needRoot = force || !rootBuildInfo || readStamp("typecheck-root") !== rootStamp;
  const needAgy = force || !agyBuildInfo || readStamp("typecheck-agy") !== agyStamp;

  if (!needRoot && !needAgy) {
    console.log("✓ Typecheck up to date (cached)");
    return 0;
  }

  const jobs = [];
  if (needRoot) {
    jobs.push(runCommand(process.execPath, [tscJs, "--noEmit"]).then((r) => {
      if (r.code === 0) writeStamp("typecheck-root", rootStamp);
      return r.code;
    }));
  }
  if (needAgy) {
    jobs.push(runCommand(process.execPath, [tscJs, "--noEmit", "-p", "extensions/agy"]).then((r) => {
      if (r.code === 0) writeStamp("typecheck-agy", agyStamp);
      return r.code;
    }));
  }

  const codes = await Promise.all(jobs);
  return codes.find((c) => c !== 0) ?? 0;
}

async function cmdBuild(args, force) {
  const nextJs = path.join(ROOT_DIR, "node_modules", "next", "dist", "bin", "next");
  if (args.length > 0) {
    const res = await runCommand(process.execPath, [nextJs, "build", ...args]);
    return res.code;
  }

  const nextPublicEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k.startsWith("NEXT_PUBLIC_") || k === "PI_WEB_MAX_BODY_SIZE"),
  );
  const makeBuildStamp = () => computeWorkspaceStamp({
    files: ["scripts/dev-checks.mjs"],
    includeRootFiles: true,
    dirs: ["app", "components", "hooks", "lib", "public", "types"],
    predicate: (rel) => !rel.endsWith(".test.mjs") && !rel.endsWith(".bench.mjs") && !rel.endsWith(".md"),
    env: nextPublicEnv,
  });

  const nextDir = path.join(ROOT_DIR, ".next");
  const hasBuildArtifacts = fs.existsSync(path.join(nextDir, "BUILD_ID"))
    && fs.existsSync(path.join(nextDir, "prerender-manifest.json"))
    && !fs.existsSync(path.join(nextDir, "node_modules"));

  if (!force && hasBuildArtifacts && readStamp("build") === makeBuildStamp()) {
    console.log("✓ Build up to date (cached)");
    return 0;
  }

  // Keep --webpack for npm package compatibility: Turbopack writes hashed external symlinks
  // under .next/node_modules/, which `npm pack` strips from published tarballs.
  const res = await runCommand(process.execPath, [nextJs, "build", "--webpack"]);
  // Recompute after build because Next may touch next-env.d.ts / tsconfig.json during the build.
  if (res.code === 0) writeStamp("build", makeBuildStamp());
  return res.code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  const rawArgs = process.argv.slice(2);
  const subcommand = rawArgs[0];
  const rest = rawArgs.slice(1);
  const force = process.env.PI_WEB_NO_CACHE === "1" || rest.includes("--force");
  const passArgs = rest.filter((a) => a !== "--force");

  let exitCode = 0;
  if (subcommand === "test") exitCode = await cmdTest(passArgs, force);
  else if (subcommand === "lint") exitCode = await cmdLint(passArgs, force);
  else if (subcommand === "typecheck") exitCode = await cmdTypecheck(passArgs, force);
  else if (subcommand === "build") exitCode = await cmdBuild(passArgs, force);
  else {
    console.error("Usage: node scripts/dev-checks.mjs <test|lint|typecheck|build> [--force]");
    exitCode = 1;
  }
  process.exit(exitCode);
}
