import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { describeMcpServer, MASK, redactArgs } = await createJiti(import.meta.url).import("./mcp-view.ts");

test("Smithery config arguments and JSON headers hide secrets in the Settings transport", () => {
  const args = ["--config", '{"braveApiKey":"BSAk3yValue","country":"US"}', '--config={\n  "apiKey":"secret"\n}',
    "--headers", '{"Authorization":"Bearer abc123","X-Trace":"on"}'];
  const redacted = ["--config", JSON.stringify({ braveApiKey: MASK, country: "US" }), `--config={"apiKey":"${MASK}"}`,
    "--headers", JSON.stringify({ Authorization: MASK, "X-Trace": "on" })];
  assert.deepEqual(redactArgs(args), redacted);
  assert.equal(describeMcpServer({ command: "smithery", args }, {}).transport, ["smithery", ...redacted].join(" "));
});

test("nested objects and arrays redact URLs and auth values without touching ordinary data", () => {
  const input = JSON.stringify([{ enabled: true, retries: 3, empty: null, country: 'U"S', db: { urls: [
    "postgres://u:p@h/db", "https://u:p@h/p?k=v#fragment", "https://u:p@h/path?token=x", "postgres://host/db",
  ] }, headers: ["Bearer abc", "Basic def", "Token ghi", "plain text"] }]);
  assert.deepEqual(JSON.parse(redactArgs([input])[0]), [{ enabled: true, retries: 3, empty: null, country: 'U"S', db: { urls: [
    "postgres://h/db", `https://h/p?${MASK}`, `https://h/path?${MASK}`, "postgres://host/db",
  ] }, headers: [MASK, MASK, MASK, "plain text"] }]);
});

test("secret members preserve empty strings and exact env references, not dollar-prefixed literals", () => {
  const input = JSON.stringify({
    ["__proto__"]: { cookie: "literal" }, tokens: ["abc", ['"secret"', "${BRAVE_API_KEY}", "$BRAVE_API_KEY"]],
    passwd: "$Passw0rd", credentials: { value: "literal" }, bearer: "", clientSecret: "prefix ${TOKEN}",
  });
  assert.deepEqual(JSON.parse(redactArgs([input])[0]), {
    ["__proto__"]: { cookie: MASK }, tokens: [MASK, [MASK, "${BRAVE_API_KEY}", "$BRAVE_API_KEY"]], passwd: MASK,
    credentials: { value: MASK }, bearer: "", clientSecret: MASK,
  });
});

test("non-HTTP URLs mask query and fragment credentials, and JSON scalars/nested strings/headers/malformed secrets are redacted", () => {
  assert.deepEqual(
    redactArgs(["postgres://host/db?password=example#token", "mailto:user@example.com", "C:\\repo\\file.ts"]),
    [`postgres://host/db?${MASK}`, "mailto:user@example.com", "C:\\repo\\file.ts"],
  );
  const tricky = [
    JSON.stringify({
      password: 1234,
      secretFlag: true,
      config: JSON.stringify({ apiKey: "nested-secret", mode: "fast" }),
      headers: ["Authorization: Bearer example", "X-Api-Key: secret-val", "Accept: application/json"],
      dsn: "Host=db;Password=pw123;User=app",
      pair: "api_key=abc999",
      dbUrl: "postgres://host/db?password=example#frag",
    }),
    '{"apiKey":"unterminated}',
    '--config={"apiKey":}',
    ' { "country": "US" } ',
    '--config="plain string"',
  ];
  const out = redactArgs(tricky);
  assert.deepEqual(JSON.parse(out[0]), {
    password: MASK,
    secretFlag: MASK,
    config: JSON.stringify({ apiKey: MASK, mode: "fast" }),
    headers: [`Authorization: ${MASK}`, `X-Api-Key: ${MASK}`, "Accept: application/json"],
    dsn: `Host=db;Password=${MASK};User=app`,
    pair: `api_key=${MASK}`,
    dbUrl: `postgres://host/db?${MASK}`,
  });
  assert.equal(out[1], MASK, "malformed JSON naming a secret fails closed");
  assert.equal(out[2], `--config=${MASK}`, "malformed --flag=JSON naming a secret fails closed");
  assert.equal(out[3], ' { "country": "US" } ');
  assert.equal(out[4], '--config="plain string"');

  const transport = describeMcpServer({ command: "mcp", args: ["--config", tricky[0], "--raw", tricky[1]] }, {}).transport;
  assert.ok(!transport.includes("1234") && !transport.includes("nested-secret") && !transport.includes("pw123") && !transport.includes("unterminated"), transport);
  assert.deepEqual(redactArgs(["--api-key", "literal", "--token=literal", "--url=https://u:p@h/p?k=v"]),
    ["--api-key", MASK, `--token=${MASK}`, `--url=https://h/p?${MASK}`]);
});
