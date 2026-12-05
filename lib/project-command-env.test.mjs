import assert from "node:assert/strict";
import { delimiter, join } from "node:path";
import test from "node:test";
import { DefaultResourceLoader, createLocalBashOperations, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// === project-command-env.test.mjs ===
{
const {
  createProjectCommandBashExtension,
  createProjectCommandBashOperations,
  createProjectCommandPowerShellExtension,
  preferUserShellExtensions,
  sanitizeProjectCommandEnvironment,
} = await createJiti(import.meta.url).import("./project-command-env.ts");

const HOST_ENVIRONMENT = {
  PORT: "30141",
  NODE_ENV: "production",
  NEXT_RUNTIME: "nodejs",
  NEXT_PRIVATE_WORKER: "1",
  PI_WEB_PASSWORD: "web-login",
  PATH: "/usr/local/bin:/usr/bin",
  HOME: "/home/pi",
  HTTPS_PROXY: "http://proxy.example",
  OPENROUTER_API_KEY: "secret",
  PI_USER_SETTING: "preserved",
};

test("host PowerShell uses the sanitized operations without needing a local PowerShell install", async () => {
  const require = createRequire(import.meta.url);
  const sdk = await import("@earendil-works/pi-coding-agent");
  const hostEnvironment = await import("./host-environment.ts");
  const source = readFileSync(new URL("./project-command-env.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
  let environment;
  const exports = {};
  runInNewContext(outputText, { exports, process, setTimeout, clearTimeout, require(id) {
    if (id === "./host-environment") return hostEnvironment;
    if (id !== "@earendil-works/pi-coding-agent") return require(id);
    return { ...sdk, createLocalPowerShellOperations: () => ({
      async exec(_command, _cwd, options) { environment = options.env; return { exitCode: 0 }; },
    }) };
  } });
  let tool;
  exports.createProjectCommandPowerShellExtension(process.cwd()).factory({ registerTool(value) { tool = value; } });
  assert.equal(tool.defaultActive, false);
  const original = process.env.PI_WEB_PASSWORD;
  process.env.PI_WEB_PASSWORD = "must-not-leak";
  try {
    await tool.execute("ps", { command: "echo ready" }, undefined, undefined, {
      sessionManager: { getSessionId: () => "ps-session", getSessionFile: () => undefined },
    });
    assert.equal(environment.PI_WEB_PASSWORD, undefined);
    assert.equal(environment.PI_SESSION_ID, "ps-session");
  } finally {
    if (original === undefined) delete process.env.PI_WEB_PASSWORD;
    else process.env.PI_WEB_PASSWORD = original;
  }
});

test("sanitizes host variables using platform casing rules", () => {
  assert.deepEqual(
    sanitizeProjectCommandEnvironment(HOST_ENVIRONMENT, "linux"),
    {
      PATH: HOST_ENVIRONMENT.PATH,
      HOME: HOST_ENVIRONMENT.HOME,
      HTTPS_PROXY: HOST_ENVIRONMENT.HTTPS_PROXY,
      OPENROUTER_API_KEY: HOST_ENVIRONMENT.OPENROUTER_API_KEY,
      PI_USER_SETTING: HOST_ENVIRONMENT.PI_USER_SETTING,
    },
  );
  assert.deepEqual(
    sanitizeProjectCommandEnvironment(
      {
        Port: "30141",
        node_env: "production",
        Next_Runtime: "nodejs",
        NEXT_PUBLIC_FLAG: "1",
        Path: "C:\\Windows",
      },
      "win32",
    ),
    { Path: "C:\\Windows" },
  );
  assert.deepEqual(
    sanitizeProjectCommandEnvironment(
      {
        PORT: "30141",
        Port: "project-value",
        NODE_ENV: "production",
        node_env: "project-mode",
        NEXT_RUNTIME: "nodejs",
        Next_Runtime: "project-runtime",
      },
      "linux",
    ),
    {
      Port: "project-value",
      node_env: "project-mode",
      Next_Runtime: "project-runtime",
    },
  );
});

test("agent bash removes host variables while preserving SDK and user environment", async () => {
  const original = {
    PORT: process.env.PORT,
    NODE_ENV: process.env.NODE_ENV,
    NEXT_RUNTIME: process.env.NEXT_RUNTIME,
    NEXT_PRIVATE_WORKER: process.env.NEXT_PRIVATE_WORKER,
    PI_USER_SETTING: process.env.PI_USER_SETTING,
  };
  Object.assign(process.env, {
    PORT: "30141",
    NODE_ENV: "production",
    NEXT_RUNTIME: "nodejs",
    NEXT_PRIVATE_WORKER: "1",
    PI_USER_SETTING: "preserved",
  });

  try {
    const extension = createProjectCommandBashExtension({
      cwd: process.cwd(),
      settings: {
        getShellCommandPrefix: () => undefined,
        getShellPath: () => undefined,
      },
    });
    let registeredTool;
    await extension.factory({
      registerTool(tool) {
        registeredTool = tool;
      },
    });

    const result = await registeredTool.execute(
      "issue-484",
      {
        command: `node -e 'console.log(JSON.stringify({PORT:process.env.PORT,NODE_ENV:process.env.NODE_ENV,NEXT_RUNTIME:process.env.NEXT_RUNTIME,NEXT_PRIVATE_WORKER:process.env.NEXT_PRIVATE_WORKER,PI_USER_SETTING:process.env.PI_USER_SETTING,PI_SESSION_ID:process.env.PI_SESSION_ID,PATH:process.env.PATH}))'`,
      },
      undefined,
      undefined,
      {
        model: undefined,
        thinkingLevel: "off",
        sessionManager: {
          getSessionId: () => "session-484",
          getSessionFile: () => undefined,
        },
      },
    );
    // The output also carries stderr: a proxied host's Node adds a warning line.
    const childEnvironment = JSON.parse(result.content[0].text.split("\n").find((line) => line.startsWith("{")));

    assert.equal(childEnvironment.PORT, undefined);
    assert.equal(childEnvironment.NODE_ENV, undefined);
    assert.equal(childEnvironment.NEXT_RUNTIME, undefined);
    assert.equal(childEnvironment.NEXT_PRIVATE_WORKER, undefined);
    assert.equal(childEnvironment.PI_USER_SETTING, "preserved");
    assert.equal(childEnvironment.PI_SESSION_ID, "session-484");
    assert.ok(childEnvironment.PATH.split(delimiter).includes(join(getAgentDir(), "bin")));
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("agent bash reads current shell settings for every execution", async () => {
  let commandPrefix = "export PI_WEB_PREFIX=first";
  const extension = createProjectCommandBashExtension({
    cwd: process.cwd(),
    settings: {
      getShellCommandPrefix: () => commandPrefix,
      getShellPath: () => undefined,
    },
  });
  let registeredTool;
  await extension.factory({
    registerTool(tool) {
      registeredTool = tool;
    },
  });
  const execute = () => registeredTool.execute(
    "settings-reload",
    { command: "printf %s \"$PI_WEB_PREFIX\"" },
    undefined,
    undefined,
    undefined,
  );

  assert.equal((await execute()).content[0].text, "first");
  commandPrefix = "export PI_WEB_PREFIX=second";
  assert.equal((await execute()).content[0].text, "second");
});

test("direct bash removes host variables and allows explicit project values", async () => {
  const agentBinDir = join(process.cwd(), ".test-agent", "bin");
  const operations = createProjectCommandBashOperations({
    agentBinDir,
    baseEnvironment: {
      ...HOST_ENVIRONMENT,
      PATH: process.env.PATH,
      PI_SESSION_ID: "stale-host-value",
    },
    localOperations: createLocalBashOperations(),
  });
  let output = "";

  await operations.exec(
    `NODE_ENV=test PORT=3200 node -e 'console.log(JSON.stringify({PORT:process.env.PORT,NODE_ENV:process.env.NODE_ENV,NEXT_RUNTIME:process.env.NEXT_RUNTIME,PI_USER_SETTING:process.env.PI_USER_SETTING,PATH:process.env.PATH}))'`,
    process.cwd(),
    { onData: (chunk) => { output += chunk.toString(); } },
  );
  const childEnvironment = JSON.parse(output);

  assert.equal(childEnvironment.PORT, "3200");
  assert.equal(childEnvironment.NODE_ENV, "test");
  assert.equal(childEnvironment.NEXT_RUNTIME, undefined);
  assert.equal(childEnvironment.PI_USER_SETTING, "preserved");
  assert.ok(childEnvironment.PATH.split(delimiter).includes(agentBinDir));
});

test("direct bash preserves execution controls and streaming callbacks", async () => {
  const signal = new AbortController().signal;
  let received;
  let streamed = "";
  const operations = createProjectCommandBashOperations({
    baseEnvironment: HOST_ENVIRONMENT,
    localOperations: {
      async exec(command, cwd, options) {
        received = { command, cwd, options };
        options.onData(Buffer.from("streamed"));
        return { exitCode: 0 };
      },
    },
  });

  await operations.exec("echo ready", "/project", {
    onData: (chunk) => { streamed += chunk.toString(); },
    signal,
    timeout: 12,
  });

  assert.equal(received.command, "echo ready");
  assert.equal(received.cwd, "/project");
  assert.equal(received.options.signal, signal);
  assert.equal(received.options.timeout, 12);
  assert.equal(streamed, "streamed");
});

async function captureOperationEnvironment(options) {
  let environment;
  const operations = createProjectCommandBashOperations({
    ...options,
    localOperations: {
      async exec(_command, _cwd, executionOptions) {
        environment = executionOptions.env;
        return { exitCode: 0 };
      },
    },
  });
  await operations.exec("echo ready", "/project", {
    onData() {},
  });
  return environment;
}

test("direct bash updates the platform PATH key", async () => {
  const agentBinDir = join(process.cwd(), ".test-agent", "bin");
  const cases = [
    {
      options: { agentBinDir, baseEnvironment: { Path: "project-metadata", PATH: "/usr/bin" }, platform: "linux" },
      expected: { Path: "project-metadata", PATH: `${agentBinDir}${delimiter}/usr/bin` },
    },
    {
      options: { agentBinDir: "C:\\pi-agent\\bin", baseEnvironment: { Path: "C:\\Windows" }, platform: "win32" },
      expected: { Path: "C:\\pi-agent\\bin;C:\\Windows" },
    },
  ];

  for (const { options, expected } of cases) {
    assert.deepEqual(await captureOperationEnvironment(options), expected);
  }
});

test("a user extension keeps priority over each Pi Web fallback shell tool", async () => {
  for (const name of ["bash", "powershell"]) {
    const userShell = {
      name: "user-shell",
      factory: (pi) => {
        pi.registerTool({
          name,
          label: "user shell",
          description: "user override",
          parameters: { type: "object", properties: {} },
          async execute() {
            return { content: [{ type: "text", text: "user override" }], details: undefined };
          },
        });
      },
    };
    const hostBash = createProjectCommandBashExtension({
      cwd: process.cwd(),
      settings: {
        getShellCommandPrefix: () => undefined,
        getShellPath: () => undefined,
      },
    });
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: join(process.cwd(), ".test-agent"),
      extensionFactories: [userShell, hostBash, createProjectCommandPowerShellExtension(process.cwd())],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionsOverride: (base) => preferUserShellExtensions(base),
    });
    await loader.reload();
    const extensions = loader.getExtensions();
    const shellDefinitions = extensions.extensions
      .map((extension) => extension.tools.get(name)?.definition)
      .filter(Boolean);

    assert.equal(shellDefinitions.length, 1);
    assert.equal(shellDefinitions[0].description, "user override");
    assert.deepEqual(extensions.errors, []);
  }
});
}

// === project-command-env-settle.test.mjs ===
{
const { createProjectCommandBashOperations } = await createJiti(import.meta.url).import("./project-command-env.ts");

for (const cause of ["abort", "pre-aborted", "timeout"]) {
  test(`hung bash settles after ${cause} grace and ignores a survivor's late output`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const controller = new AbortController();
    if (cause === "pre-aborted") controller.abort();
    let backendOptions;
    let finishBackend;
    const chunks = [];
    const operations = createProjectCommandBashOperations({
      baseEnvironment: {},
      localOperations: {
        exec(_command, _cwd, options) {
          backendOptions = options;
          return new Promise((_resolve, reject) => { finishBackend = reject; });
        },
      },
    });
    const command = operations.exec("surviving-child", "/tmp", {
      signal: controller.signal,
      ...(cause === "timeout" ? { timeout: 2 } : {}),
      onData: (data) => chunks.push(data),
    });
    let settled = false;
    const rejected = assert.rejects(command, cause === "timeout" ? /^Error: timeout:2$/ : /^Error: aborted$/).then(() => { settled = true; });
    if (cause === "abort") controller.abort();
    const deadline = cause === "timeout" ? 3_000 : 1_000;
    t.mock.timers.tick(deadline - 1);
    backendOptions.onData("last chunk");
    await Promise.resolve();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await rejected;
    backendOptions.onData("survivor chunk");
    finishBackend(new Error("late backend rejection"));
    await Promise.resolve();
    assert.deepEqual(chunks, ["last chunk"]);
  });
}

test("normal SDK abort wins before grace; cleanup cancels the fallback timers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  let finishBackend;
  const operations = createProjectCommandBashOperations({
    baseEnvironment: {},
    localOperations: { exec: () => new Promise((resolve) => { finishBackend = resolve; }) },
  });
  const command = operations.exec("normal-child", "/tmp", { signal: controller.signal, timeout: 2, onData() {} });
  controller.abort();
  finishBackend({ exitCode: 137 });
  assert.deepEqual(await command, { exitCode: 137 });
  t.mock.timers.tick(10_000);
});
}
