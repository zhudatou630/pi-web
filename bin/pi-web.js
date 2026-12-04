#!/usr/bin/env node
"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getUnsupportedNodeVersionMessage, isNodeVersionSupported } = require("./node-version");

if (!isNodeVersionSupported(process.versions.node)) {
  console.error(getUnsupportedNodeVersionMessage(process.versions.node));
  process.exit(1);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn } = require("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getHelpText, parseLaunchOptions } = require("./pi-web-options");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ignoreClosedOutput, wireChildProcessLifecycle } = require("./process-lifecycle");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getGlobalNpmCli } = require("./app-update");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { rotatePreviewSecrets, getRotationError } = require("./rotate-preview-secrets");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { waitForPage } = require("./wait-for-page");

let launchOptions;
try {
  launchOptions = parseLaunchOptions();
} catch (error) {
  fs.writeSync(
    process.stderr.fd,
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
}

if (launchOptions.help) {
  fs.writeSync(process.stdout.fd, getHelpText());
  process.exit(0);
}

const { port, hostname, openBrowser } = launchOptions;

const pkgDir = path.join(__dirname, "..");
const nextDir = path.join(pkgDir, ".next");

// Resolve next's CLI entry directly to avoid relying on .bin symlinks (which
// may not exist when installed via npx).
let nextBin;
try {
  nextBin = require.resolve("next/dist/bin/next", { paths: [pkgDir] });
} catch {
  // Fallback: locate next package root and derive the bin path manually.
  try {
    const nextPkg = require.resolve("next/package.json", { paths: [pkgDir] });
    nextBin = path.join(path.dirname(nextPkg), "dist", "bin", "next");
  } catch {
    nextBin = path.join(pkgDir, "node_modules", "next", "dist", "bin", "next");
  }
}

const loopbackHostnames = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const passwordEnabled = Boolean(process.env.PI_WEB_PASSWORD);

if (!fs.existsSync(nextDir)) {
  console.error("Build artifacts not found. Please report this issue.");
  process.exit(1);
}

if (!loopbackHostnames.has(hostname)) {
  if (passwordEnabled) {
    console.warn(
      `Warning: pi-web is listening on ${hostname} with password authentication over HTTP. Use HTTPS or a trusted VPN to protect the password in transit.`,
    );
  } else {
    console.warn(
      `Warning: pi-web is listening on ${hostname} without authentication. Only use this on a trusted network.`,
    );
  }
}

const nextArgs = ["start", "-p", port];
nextArgs.push("-H", hostname);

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
  // Every spawn (including post-update restarts) must invalidate the public
  // preview id, which otherwise lets x-prerender-revalidate bypass the proxy.
  const rotation = rotatePreviewSecrets(nextDir);
  if (!rotation.ok) {
    console.error(getRotationError(rotation.reason));
    process.exit(1);
    return;
  }
  // Run next's JS entry directly, avoiding .bin symlinks and shell escaping.
  const child = spawn(process.execPath, [nextBin, ...nextArgs], {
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
      const isWindows = process.platform === "win32";
      const isMac = process.platform === "darwin";
      // Avoid `shell: true` to suppress Node.js DEP0190 deprecation
      // ("Passing args to a child process with shell option true can lead to
      // security vulnerabilities, as the arguments are not escaped").
      // Pass a structured argv so Node.js handles escaping instead of
      // concatenating the args into a shell command string.
      let opener;
      if (isWindows) {
        // `start` is a cmd.exe built-in, so invoke cmd directly. The empty
        // title argument is required by `start` before the target URL.
        opener = spawn(process.env.ComSpec || "cmd.exe", ["/c", "start", "", url], {
          stdio: "ignore",
          detached: true,
        });
      } else if (isMac) {
        opener = spawn("open", [url], {
          stdio: "ignore",
          detached: true,
        });
      } else {
        opener = spawn("xdg-open", [url], {
          stdio: "ignore",
          detached: true,
        });
      }

      opener.on("error", (error) => {
        console.warn(`Could not open browser automatically: ${error.message}`);
      });

      opener.unref();
    }
  });
}

startServer(openBrowser);
