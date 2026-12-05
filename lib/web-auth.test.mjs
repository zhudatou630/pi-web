import assert from "node:assert/strict";
import test from "node:test";
import { afterEach } from "node:test";
import { safeLoginDestination } from "./web-auth-login-destination.ts";
import { AUTH_THROTTLE_RESET_AFTER_MS, getAuthRetryAfterMs, recordAuthFailure, recordAuthSuccess, retryAfterSeconds } from "./web-auth-throttle.ts";

// web-auth
async function loadSubject() {
  return import("./web-auth.ts");
}

function authorization(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

test("enables password authentication only for a non-empty configured password", async () => {
  const { isWebPasswordEnabled } = await loadSubject();
  assert.equal(isWebPasswordEnabled(undefined), false);
  assert.equal(isWebPasswordEnabled(""), false);
  assert.equal(isWebPasswordEnabled("secret"), true);
});

test("accepts only the fixed pi username and configured password", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  assert.equal(isValidBasicAuthorization(authorization("pi", "secret"), "secret"), true);
  assert.equal(isValidBasicAuthorization(authorization("admin", "secret"), "secret"), false);
  assert.equal(isValidBasicAuthorization(authorization("pi", "wrong"), "secret"), false);
});

test("supports UTF-8 passwords and colons in the password", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  const password = "口令:with:colons";
  assert.equal(isValidBasicAuthorization(authorization("pi", password), password), true);
});

test("rejects missing, malformed, and non-canonical authorization values", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  const valid = authorization("pi", "secret");

  assert.equal(isValidBasicAuthorization(null, "secret"), false);
  assert.equal(isValidBasicAuthorization("Bearer token", "secret"), false);
  assert.equal(isValidBasicAuthorization("Basic !!!", "secret"), false);
  assert.equal(isValidBasicAuthorization(`${valid}!`, "secret"), false);
  assert.equal(isValidBasicAuthorization(
    `Basic ${Buffer.from("missing-separator", "utf8").toString("base64")}`,
    "secret",
  ), false);
});

test("does not authenticate when password protection is disabled", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  assert.equal(isValidBasicAuthorization(authorization("pi", ""), ""), false);
  assert.equal(isValidBasicAuthorization(authorization("pi", "secret"), undefined), false);
});

test("creates signed sessions that expire and cannot be altered", async () => {
  const { createWebSessionToken, isValidWebSessionToken, PI_WEB_SESSION_MAX_AGE } = await loadSubject();
  const now = Date.UTC(2026, 8, 7);
  const token = createWebSessionToken("secret", now, "a".repeat(32));

  assert.equal(isValidWebSessionToken(token, "secret", now), true);
  assert.equal(isValidWebSessionToken(token, "wrong", now), false);
  assert.equal(isValidWebSessionToken(`${token.slice(0, -1)}0`, "secret", now), false);
  assert.equal(isValidWebSessionToken(token, "secret", now + PI_WEB_SESSION_MAX_AGE * 1000), false);
});

// web-auth-login-destination
const origin = "https://localhost:32123";
test("login returns to same-origin paths, queries and hashes", () => {
  assert.equal(safeLoginDestination("/?session=abc", origin), `${origin}/?session=abc`);
  assert.equal(safeLoginDestination("/?cwd=%2Fhome%2Fpi#top", origin), `${origin}/?cwd=%2Fhome%2Fpi#top`);
});
test("login rejects URL-parser cross-origin tricks and malformed destinations", () => {
  for (const next of [null, "", "session", "https://evil.example/", "javascript:alert(1)", "//evil.example", "/\\evil.example", "/\\/evil.example", "/\t/evil.example", "/\n/evil.example", "/\r/evil.example", "/\\\tevil.example", "//["]) {
    assert.equal(safeLoginDestination(next, origin), "/", JSON.stringify(next));
  }
});

// web-auth-throttle
afterEach(() => recordAuthSuccess());
test("backoff doubles to 60s, outwaiting a block does not reset it, 5 idle minutes do", () => {
  recordAuthSuccess();
  let now = Date.now();
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    assert.equal(getAuthRetryAfterMs(now), 0);
    assert.equal(recordAuthFailure(now), delay);
    assert.equal(getAuthRetryAfterMs(now + 1), delay - 1);
    now += delay;
  }
  now += AUTH_THROTTLE_RESET_AFTER_MS;
  assert.equal(getAuthRetryAfterMs(now), 0);
  assert.equal(recordAuthFailure(now), 1000);
  recordAuthSuccess();
  assert.equal(getAuthRetryAfterMs(now), 0);
  assert.equal(retryAfterSeconds(1001), 2);
  assert.equal(retryAfterSeconds(1), 1);
});
test("independent module instances share Symbol.for state", async () => {
  const other = await import(`./web-auth-throttle.ts?instance=${Date.now()}`);
  recordAuthSuccess();
  recordAuthFailure();
  assert.ok(other.getAuthRetryAfterMs() > 0);
  other.recordAuthSuccess();
  assert.equal(getAuthRetryAfterMs(), 0);
});
