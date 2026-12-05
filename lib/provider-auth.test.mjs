import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import lockfile from "proper-lockfile";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

// === provider-api-key-route.test.mjs ===
{
test("API key saves do not use ModelRuntime.login's network refresh", async () => {
  const source = await readFile(new URL("../app/api/auth/api-key/[provider]/route.ts", import.meta.url), "utf-8");

  assert.doesNotMatch(source, /modelRuntime\.login\(/);
  assert.match(source, /apiKeyAuth\.login\(/);
  assert.match(source, /const signal = llama \? AbortSignal\.any\(\[req\.signal, AbortSignal\.timeout\(15_000\)\]\) : req\.signal/);
  assert.match(source, /apiKeyAuth\.login\(\{\s*signal,/);
  assert.match(source, /const allowNetwork = !isPiOffline\(\)/);
  assert.match(source, /if \(llama\) \{[\s\S]*?modelRuntime\.refresh\(\{ providers: \[provider\], allowNetwork, force: true, signal \}\)/);
  assert.match(source, /storeProviderCredential\(provider, credential\)/);
});

test("disconnect does not rewrite enabledModels", async () => {
  const apiKeySource = await readFile(new URL("../app/api/auth/api-key/[provider]/route.ts", import.meta.url), "utf-8");
  const logoutSource = await readFile(new URL("../app/api/auth/logout/[provider]/route.ts", import.meta.url), "utf-8");
  assert.doesNotMatch(apiKeySource, /enabledModels|clearExactEnabledModelsForProvider/);
  assert.doesNotMatch(logoutSource, /enabledModels|clearExactEnabledModelsForProvider/);
  assert.match(apiKeySource, /type_mismatch/);
  assert.match(logoutSource, /type_mismatch/);
});
}

// === provider-credential-store.test.mjs ===
{
const { removeStoredCredentialIfType, storeProviderCredential } = await createJiti(import.meta.url)
  .import("./provider-credential-store.ts");

async function withAuthFile(data, run) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-provider-auth-"));
  const authPath = join(dir, "auth.json");
  await writeFile(authPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  try {
    await run(authPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readAuthFile(authPath) {
  return JSON.parse(await readFile(authPath, "utf-8"));
}

test("credential writes accept a BOM or empty input but never overwrite invalid JSON", async () => {
  for (const text of ["", " \n\t", "\uFEFF", "\uFEFF \n", '\uFEFF{"other":{"type":"api_key","key":"keep"}}']) {
    await withAuthFile({}, async (authPath) => {
      await writeFile(authPath, text);
      await storeProviderCredential("test", { type: "api_key", key: "new" }, authPath);
      const saved = await readAuthFile(authPath);
      assert.equal(saved.test.key, "new");
      if (text.includes("other")) assert.equal(saved.other.key, "keep");
    });
  }
  for (const text of ["{broken", "\uFEFF{broken", "[]", "null"]) {
    await withAuthFile({}, async (authPath) => {
      await writeFile(authPath, text);
      await assert.rejects(storeProviderCredential("test", { type: "api_key", key: "new" }, authPath));
      await assert.rejects(removeStoredCredentialIfType("test", "api_key", authPath));
      assert.equal(await readFile(authPath, "utf8"), text);
    });
  }
});

test("removes only the expected credential type and preserves other providers", async () => {
  await withAuthFile({
    anthropic: { type: "api_key", key: "secret" },
    openai: { type: "api_key", key: "other" },
  }, async (authPath) => {
    assert.deepEqual(
      await removeStoredCredentialIfType("anthropic", "api_key", authPath),
      { status: "removed" },
    );
    assert.deepEqual(await readAuthFile(authPath), {
      openai: { type: "api_key", key: "other" },
    });
  });
});

test("stores a provider credential while preserving other providers", async () => {
  await withAuthFile({
    anthropic: { type: "oauth", access: "old-token" },
    openai: { type: "api_key", key: "other" },
  }, async (authPath) => {
    await storeProviderCredential(
      "anthropic",
      { type: "api_key", key: "replacement" },
      authPath,
    );

    assert.deepEqual(await readAuthFile(authPath), {
      anthropic: { type: "api_key", key: "replacement" },
      openai: { type: "api_key", key: "other" },
    });
  });
});

test("a stale API-key delete cannot remove a newly stored OAuth credential", async () => {
  await withAuthFile({
    anthropic: { type: "api_key", key: "old" },
  }, async (authPath) => {
    const release = await lockfile.lock(authPath, { stale: 30_000 });
    const removal = removeStoredCredentialIfType("anthropic", "api_key", authPath);

    await writeFile(authPath, JSON.stringify({
      anthropic: { type: "oauth", access: "new-token", expires: Date.now() + 60_000 },
    }, null, 2), { mode: 0o600 });
    await release();

    assert.deepEqual(await removal, {
      status: "type_mismatch",
      storedType: "oauth",
    });
    assert.equal((await readAuthFile(authPath)).anthropic.access, "new-token");
  });
});

test("missing credentials are a successful no-op", async () => {
  await withAuthFile({}, async (authPath) => {
    assert.deepEqual(
      await removeStoredCredentialIfType("anthropic", "oauth", authPath),
      { status: "not_found" },
    );
    assert.deepEqual(await readAuthFile(authPath), {});
  });
});

test("saving and removing an API key updates the SDK authentication status", async (t) => {
  // Since pi 1.6.1 a stored key is configured only when it resolves for a registered
  // provider. Its environment key is unset so removal leaves it unconfigured.
  const providerId = "deepseek";
  const envKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (envKey !== undefined) process.env.DEEPSEEK_API_KEY = envKey;
  });
  await withAuthFile({}, async (authPath) => {

    await storeProviderCredential(
      providerId,
      { type: "api_key", key: "test-secret" },
      authPath,
    );
    let runtime = await ModelRuntime.create({ authPath, modelsPath: null });
    assert.deepEqual(runtime.getProviderAuthStatus(providerId), {
      configured: true,
      source: "stored",
    });
    assert.deepEqual(await runtime.listCredentials(), [
      { providerId, type: "api_key" },
    ]);

    await storeProviderCredential(
      providerId,
      { type: "api_key", key: "replacement-secret" },
      authPath,
    );
    runtime = await ModelRuntime.create({ authPath, modelsPath: null });
    assert.equal(runtime.getProviderAuthStatus(providerId).configured, true);
    assert.equal((await readAuthFile(authPath))[providerId].key, "replacement-secret");

    assert.deepEqual(
      await removeStoredCredentialIfType(providerId, "api_key", authPath),
      { status: "removed" },
    );
    runtime = await ModelRuntime.create({ authPath, modelsPath: null });
    assert.deepEqual(runtime.getProviderAuthStatus(providerId), { configured: false });
    assert.deepEqual(await runtime.listCredentials(), []);
  });
});
}

// === provider-listing.test.mjs ===
{
async function loadSubject() {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import("./provider-listing.ts");
  } catch {
    return import("./provider-listing.ts");
  }
}

const { buildAmbientProviderList, buildApiKeyProviderList, buildOAuthProviderList, providerDisplayName } = await loadSubject();

test("provider name precedence is shared by editor and selector", () => {
  assert.equal(providerDisplayName("id", " Models name ", "OAuth", "API"), "Models name");
  assert.equal(providerDisplayName("id", " ", "OAuth", "API"), "OAuth");
  assert.equal(providerDisplayName("id", undefined, undefined, "API"), "API");
  assert.equal(providerDisplayName("id"), "id");
});

const provider = (overrides) => ({
  id: "anthropic",
  name: "Anthropic",
  hasApiKeyLogin: true,
  hasOAuth: true,
  oauthName: "Anthropic (Claude Pro/Max)",
  status: { configured: false },
  modelCount: 12,
  ...overrides,
});

test("lists an API-key-configured dual-auth provider in the API-key list (#309)", () => {
  const providers = [provider({ status: { configured: true, source: "stored" }, credentialType: "api_key" })];

  const apiKey = buildApiKeyProviderList(providers);
  assert.deepEqual(apiKey, [{
    id: "anthropic",
    displayName: "Anthropic",
    configured: true,
    source: "stored",
    modelCount: 12,
    supportsOAuth: true,
  }]);

  // …and only as a not-logged-in entry in the OAuth list, so it renders once.
  const oauth = buildOAuthProviderList(providers);
  assert.equal(oauth.length, 1);
  assert.equal(oauth[0].loggedIn, false);
  assert.equal(oauth[0].name, "Anthropic (Claude Pro/Max)");
  assert.equal(oauth[0].supportsApiKey, true);
});

test("an unresolved stored key stays identifiable without claiming working auth", () => {
  const status = { configured: false, source: "stored" };
  const providers = [provider({ status, credentialType: "api_key" })];
  const [key] = buildApiKeyProviderList(providers);
  assert.equal(key.configured, false);
  assert.equal(key.unresolved, true);
  assert.equal(key.source, "stored");
  assert.equal(buildOAuthProviderList(providers)[0].loggedIn, false);
  assert.equal(buildApiKeyProviderList([provider({ status, credentialType: "oauth" })])[0].unresolved, undefined);
  assert.equal(buildApiKeyProviderList([provider({})])[0].unresolved, undefined);
});

test("an OAuth-authenticated provider counts as configured only in the OAuth list", () => {
  const providers = [provider({ status: { configured: true, source: "stored" }, credentialType: "oauth" })];

  assert.deepEqual(buildApiKeyProviderList(providers).map((p) => [p.id, p.configured, p.source]), [
    ["anthropic", false, undefined],
  ]);
  assert.deepEqual(buildOAuthProviderList(providers).map((p) => [p.id, p.loggedIn]), [["anthropic", true]]);
});

test("switching auth method moves the provider between lists in both directions", () => {
  // API key → OAuth: the API-key row goes inactive as the OAuth row lights up.
  const afterOAuthLogin = [provider({ status: { configured: true, source: "stored" }, credentialType: "oauth" })];
  assert.equal(buildApiKeyProviderList(afterOAuthLogin)[0].configured, false);
  assert.equal(buildOAuthProviderList(afterOAuthLogin)[0].loggedIn, true);

  // OAuth → API key: and back again.
  const afterKeySaved = [provider({ status: { configured: true, source: "stored" }, credentialType: "api_key" })];
  assert.equal(buildApiKeyProviderList(afterKeySaved)[0].configured, true);
  assert.equal(buildOAuthProviderList(afterKeySaved)[0].loggedIn, false);
});

test("environment-provided keys are reported as configured", () => {
  const providers = [provider({ id: "openai", name: "OpenAI", hasOAuth: false, oauthName: undefined, status: { configured: true, source: "environment" } })];

  const apiKey = buildApiKeyProviderList(providers);
  assert.equal(apiKey[0].configured, true);
  assert.equal(apiKey[0].source, "environment");
  assert.equal(apiKey[0].supportsOAuth, false);
  assert.deepEqual(buildOAuthProviderList(providers), []);
});

test("custom models.json providers stay out of the API-key list", () => {
  const providers = [
    provider({ id: "acme-gateway", name: "acme-gateway", hasOAuth: false, oauthName: undefined, status: { configured: true, source: "models_json_key" } }),
    provider({ id: "acme-cmd", name: "acme-cmd", hasOAuth: false, oauthName: undefined, status: { configured: true, source: "models_json_command" } }),
  ];

  assert.deepEqual(buildApiKeyProviderList(providers), []);
});

test("providers without an API-key login method are excluded", () => {
  const providers = [provider({ id: "subscription-only", name: "Subscription Only", hasApiKeyLogin: false, oauthName: undefined })];

  assert.deepEqual(buildApiKeyProviderList(providers), []);
  assert.deepEqual(buildOAuthProviderList(providers).map((p) => p.name), ["Subscription Only"]);
});

test("keeps friendlier OAuth labels and falls back to the provider name", () => {
  const providers = [
    // Keep Codex distinct from the openai provider's Sign in with ChatGPT.
    provider({ id: "openai-codex", name: "OpenAI Codex", hasApiKeyLogin: false, oauthName: "Sign in with ChatGPT" }),
    provider({ id: "github-copilot", name: "GitHub Copilot Provider", oauthName: "Copilot" }),
    provider({ id: "xai", name: "xAI", oauthName: undefined }),
  ];

  assert.deepEqual(buildOAuthProviderList(providers).map((p) => p.name), [
    "OpenAI Codex",
    "GitHub Copilot",
    "xAI",
  ]);
});

test("duplicate provider ids are collapsed", () => {
  const providers = [provider({}), provider({ status: { configured: true, source: "stored" }, credentialType: "api_key" })];

  assert.deepEqual(buildApiKeyProviderList(providers).map((p) => [p.id, p.configured]), [["anthropic", false]]);
  assert.equal(buildOAuthProviderList(providers).length, 1);
});

test("a provider configured outside pi with no login method is listed as ambient", () => {
  const providers = [
    // e.g. an extension provider that runs a local CLI with its own login
    provider({ id: "cli-agent", name: "CLI Agent", hasApiKeyLogin: false, hasOAuth: false, oauthName: undefined, status: { configured: true, source: "environment", label: "CLI Agent (local)" }, modelCount: 3 }),
    // not configured (CLI missing): nothing to show
    provider({ id: "cli-missing", name: "CLI Missing", hasApiKeyLogin: false, hasOAuth: false, oauthName: undefined, status: { configured: false } }),
    // providers with a login method stay in their own lists
    provider({ id: "openai", name: "OpenAI", hasOAuth: false, oauthName: undefined, status: { configured: true, source: "environment" } }),
    provider({ id: "acme", name: "acme", hasApiKeyLogin: false, hasOAuth: false, oauthName: undefined, status: { configured: true, source: "models_json_key" } }),
  ];

  assert.deepEqual(buildAmbientProviderList(providers), [{ id: "cli-agent", displayName: "CLI Agent", label: "CLI Agent (local)", modelCount: 3 }]);
  assert.deepEqual(buildApiKeyProviderList(providers).map((p) => p.id), ["openai"]);
  assert.deepEqual(buildOAuthProviderList(providers), []);
});
}
