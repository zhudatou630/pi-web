#!/usr/bin/env node
"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- Packaged launcher runs as CommonJS. */
const { getUnsupportedNodeVersionMessage, isNodeVersionSupported } = require("./node-version");

if (!isNodeVersionSupported(process.versions.node)) {
  console.error(getUnsupportedNodeVersionMessage(process.versions.node));
  process.exit(1);
}

const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { getHelpText, parseLaunchOptions } = require("./pi-web-options");
const { ignoreClosedOutput, wireChildProcessLifecycle } = require("./process-lifecycle");
const { getGlobalNpmCli } = require("./app-update");
const { waitForPage } = require("./wait-for-page");
/* eslint-enable @typescript-eslint/no-require-imports */

let launchOptions;
try {
  launchOptions = parseLaunchOptions();
} catch (error) {
  fs.writeSync(process.stderr.fd, `${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

if (launchOptions.help) {
  fs.writeSync(process.stdout.fd, getHelpText());
  process.exit(0);
}

const { port, hostname, openBrowser } = launchOptions;

const pkgDir = path.join(__dirname, "..");
const nextDir = path.join(pkgDir, ".next");

const loopbackHostnames = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const passwordEnabled = Boolean(process.env.PI_WEB_PASSWORD);

if (!fs.existsSync(nextDir)) {
  console.error("Build artifacts not found. Please report this issue.");
  process.exit(1);
}

if (!loopbackHostnames.has(hostname)) {
  console.warn(passwordEnabled
    ? `Warning: pi-web is listening on ${hostname} with password authentication over HTTP. Use HTTPS or a trusted VPN to protect the password in transit.`
    : `Warning: pi-web is listening on ${hostname} without authentication. Only use this on a trusted network.`);
}

const nextArgs = ["start", "-p", port, "-H", hostname];

const npmUpdate = getGlobalNpmCli(pkgDir);
const npmCli = npmUpdate?.npmCli;

const OFFICIAL_REGISTRY = "https://registry.npmjs.org";

// Try the user's configured registry (often a mirror) first; if it fails, e.g. the
// mirror has not synced the new version yet, retry once against the official one.
function installUpdate(version = "latest", registry) {
  console.log(`[pi-web] Installing ${version}${registry ? ` from ${registry}` : ""}…`);
  const args = [npmCli, "install", "-g", `@calmabacus/pi-web@${version}`];
  if (registry) args.push(`--registry=${registry}`);
  const installer = spawn(process.execPath, args, {
    cwd: path.dirname(pkgDir),
    stdio: "inherit",
    env: process.env,
  });
  wireChildProcessLifecycle(installer, process, 5000, console.error, (code, signal, shuttingDown) => {
    if (shuttingDown) return false;
    if (code === 0 && !signal) {
      startServer(false);
    } else if (!registry) {
      console.error("[pi-web] Install failed; retrying with the official npm registry.");
      installUpdate(version, OFFICIAL_REGISTRY);
    } else {
      // npm usually fails before touching the installed files (network), so
      // the old version is still intact — keep serving it instead of leaving
      // a silently dead port under a process supervisor.
      // ponytail: a half-written package would crash this restart and let the
      // supervisor loop; rare and visible in logs, real fix = tarball rollback.
      console.error("[pi-web] Update failed; still running the previous version. To retry: npm install -g @calmabacus/pi-web@latest && pi-web");
      startServer(false);
    }
    return true;
  });
}

function startServer(shouldOpenBrowser) {
  ignoreClosedOutput();
  let updating = false;
  let updateVersion;
  let stopTimer;
  // Run the JS entry directly: .bin symlinks may not exist under npx, and no shell escaping is needed.
  const child = spawn(process.execPath, [path.join(__dirname, "next-server.js"), ...nextArgs], {
    cwd: pkgDir,
    stdio: ["inherit", "pipe", "inherit", "ipc"],
    env: {
      ...process.env,
      PI_WEB_LAUNCHER_IPC: "1",
      PI_WEB_HOSTNAME: hostname,
      PI_WEB_CAN_UPDATE: npmCli ? "1" : "0",
      ...(npmUpdate?.reason ? { PI_WEB_UPDATE_BLOCKED: npmUpdate.reason } : {}),
    },
  });
  wireChildProcessLifecycle(child, process, 5000, console.error, (_code, _signal, shuttingDown) => {
    clearTimeout(stopTimer);
    if (!updating || shuttingDown) return false;
    installUpdate(updateVersion);
    return true;
  });
  child.on("message", (message) => {
    if (!npmCli || message?.type !== "pi-web:update" || updating) return;
    updating = true;
    updateVersion = message.version;
    child.kill("SIGTERM");
    stopTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    stopTimer.unref();
  });

  let browserOpened = false;
  const browserHost = hostname === "0.0.0.0" ? "127.0.0.1" : hostname === "::" || hostname === "[::]" ? "::1" : hostname;
  const urlHost = browserHost.includes(":") && !browserHost.startsWith("[") ? `[${browserHost}]` : browserHost;
  const url = `http://${urlHost}:${port}`;

  child.stdout.on("data", async (chunk) => {
    const text = chunk.toString();
    process.stdout.write(text);
    if (shouldOpenBrowser && !browserOpened && text.includes("Ready")) {
      browserOpened = true;
      await waitForPage(url);
      if (updating) return;
      // Invoke Windows' built-in start with an empty title; pass argv directly on every platform.
      const [command, args] = process.platform === "win32"
        ? [process.env.ComSpec || "cmd.exe", ["/c", "start", "", url]]
        : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
      const opener = spawn(command, args, { stdio: "ignore", detached: true });
      opener.on("error", (error) => {
        console.warn(`Could not open browser automatically: ${error.message}`);
      });

      opener.unref();
    }
  });
}

startServer(openBrowser);
