/**
 * What Settings › MCP may show of an `mcp.json` entry: env/header/client-secret names and value
 * kinds, never values, and connection text with secret-looking parts masked. The raw entry only
 * leaves the server through an explicit "Edit JSON" request.
 */
import type { McpConfigValue, McpServerFacts, McpServerView, McpSettingsResponse } from "./api-types";
import type { McpValueParsers } from "./mcp-transport";
import type { MessageKey, Translate } from "./i18n/types";

const MCP_BUILTIN_KEYS: ReadonlyMap<string, MessageKey> = new Map([
  ["mcp", "mcp.builtin.mcp"],
  ["codemode", "mcp.builtin.codemode"],
  ["tool-search", "mcp.builtin.tool-search"],
]);

export function mcpBuiltinLabel(name: string, t: Translate): string {
  const key = MCP_BUILTIN_KEYS.get(name);
  return key ? t(key) : name;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const MASK = "•••";
const SECRET_FLAG = /^--?[\w-]*(?:key|token|secret|password|passwd|auth)[\w-]*$/i;
const SECRET_MEMBER = /(?:key|token|secret|password|passwd|auth|credential|cookie|bearer)/i;
const ENV_REFERENCE = /^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Z_][A-Z0-9_]*\})$/;

/** Origin and path only: userinfo, query, and fragment often carry credentials. */
export function redactUrl(value: string): string {
  if (!value.includes("://")) return value;
  let url: URL;
  try { url = new URL(value); } catch { return value; }
  if (!url.host) return value;
  const origin = (url.protocol === "http:" || url.protocol === "https:") ? url.origin : `${url.protocol}//${url.host}`;
  return `${origin}${url.pathname}${url.search ? `?${MASK}` : ""}`;
}

function redactInlineString(value: string): string {
  if (!value || ENV_REFERENCE.test(value)) return value;
  if (/^\s*(?:Bearer|Basic|Token)\s+\S/i.test(value)) return MASK;
  if (/^\s*(?:\{|\[)/.test(value)) return redactJsonArg(value);
  // Header form: "Authorization: Bearer ..." or "X-Api-Key: secret"
  const header = /^([A-Za-z0-9_-]+):(\s*)(.+)$/.exec(value);
  if (header && !header[3]!.startsWith("//") && SECRET_MEMBER.test(header[1]!)) {
    return ENV_REFERENCE.test(header[3]!.trim()) ? value : `${header[1]}:${header[2]}${MASK}`;
  }
  // Key=value / connection-string segments: "api_key=secret" or "Host=h;Password=p"
  if (value.includes("=") && !value.includes("://")) {
    let changed = false;
    const parts = value.split(";").map((part) => {
      const assign = /^(\s*[\w.-]+)=(.+)$/.exec(part);
      if (!assign || !SECRET_MEMBER.test(assign[1]!) || ENV_REFERENCE.test(assign[2]!.trim())) return part;
      changed = true;
      return `${assign[1]}=${MASK}`;
    });
    if (changed) return parts.join(";");
  }
  return redactUrl(value);
}

function redactJsonArg(value: string): string {
  if (!/^\s*(?:\{|\[)/.test(value)) return value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // Malformed JSON-like argument: fail closed if it looks like it contains credentials or URLs.
    return (SECRET_MEMBER.test(value) || value.includes("://")) ? MASK : value;
  }
  let changed = false;
  function redact(member: unknown, secret: boolean): unknown {
    if (typeof member === "string") {
      if (!member || ENV_REFERENCE.test(member)) return member;
      const masked = secret ? MASK : redactInlineString(member);
      changed ||= masked !== member;
      return masked;
    }
    if (secret && (typeof member === "number" || typeof member === "boolean")) {
      changed = true;
      return MASK;
    }
    if (Array.isArray(member)) return member.map((item) => redact(item, secret));
    if (isRecord(member)) {
      // Only overwrite existing own properties, including a literal __proto__ key.
      for (const [key, item] of Object.entries(member)) member[key] = redact(item, secret || SECRET_MEMBER.test(key));
    }
    return member;
  }
  try {
    const redacted = redact(parsed, false);
    return changed ? JSON.stringify(redacted) : value;
  } catch {
    // Deep JSON can exceed the stack limit; never fall back to showing secrets.
    return MASK;
  }
}

/** Mask argument values after secret flags, and secrets in URLs or structured arguments. */
export function redactArgs(args: readonly string[]): string[] {
  return args.map((arg, index) => {
    if (index > 0 && SECRET_FLAG.test(args[index - 1]!) && !arg.startsWith("-")) return MASK;
    const [, flag, value = arg] = /^(--?[\w-]+)=([\s\S]*)$/.exec(arg) ?? [];
    if (flag && SECRET_FLAG.test(flag)) return `${flag}=${MASK}`;
    const redacted = redactJsonArg(redactUrl(value));
    return flag ? `${flag}=${redacted}` : redacted;
  });
}

function describeValues(values: unknown, parsers: McpValueParsers): McpConfigValue[] {
  if (!isRecord(values)) return [];
  return Object.entries(values).map(([name, value]): McpConfigValue => {
    if (typeof value !== "string") return { name, kind: "literal" };
    // The command text is a value too (`!printf 'Bearer …'`); Edit JSON shows it.
    if (parsers.isCommandConfigValue(value)) return { name, kind: "command" };
    const vars = parsers.getConfigValueEnvVarNames(value);
    return vars.length > 0 ? { name, kind: "env", detail: vars.join(", ") } : { name, kind: "literal" };
  });
}

/**
 * A tool's exposure under `rules` (`toolExposure`): its exact entry, else the first matching `*`
 * pattern, else the server's. The SDK's `getMcpToolExposure`, with an own-property lookup.
 */
export function toolExposureOf(rules: Record<string, string>, serverExposure: string, tool: string): string {
  if (Object.hasOwn(rules, tool)) return rules[tool]!;
  for (const [pattern, exposure] of Object.entries(rules)) {
    if (!pattern.includes("*")) continue;
    const source = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    if (new RegExp(`^${source}$`).test(tool)) return exposure;
  }
  return serverExposure;
}

/** Either discovery tool can reach MCP tools; pi auto-activates them from the enabled servers' exposure. */
export function mcpNeedsCodemode(server: McpServerView, settings: McpSettingsResponse, codemodeEnabled: boolean): boolean {
  if (!server.enabled || server.overridden) return false;
  const exposures = (entry: McpServerView) => [entry.exposure, ...Object.values(entry.toolExposure)];
  if (!exposures(server).some((value) => value === "codemode" || value === "deferred")) return false;
  const enabled = (name: string) => settings.builtins.some((builtin) => builtin.name === name && builtin.enabled);
  if (!enabled("mcp") || enabled("tool-search")) return false;
  const autoCodemode = settings.autoEnableCodemode !== false && settings.servers.some((entry) => entry.enabled && !entry.overridden && exposures(entry).includes("codemode"));
  return !(enabled("codemode") && (codemodeEnabled || autoCodemode));
}

/** One server's records in an `mcp.log` tail; continuation lines (indented) stay with their record. */
export function mcpLogRecords(tail: string, server: string): string {
  const records: string[] = [];
  let keep = false;
  for (const line of tail.split("\n")) {
    if (!/^\s/.test(line)) keep = line.includes(` [${server}] `);
    if (keep) records.push(line);
  }
  return records.join("\n");
}

/** The facts of one entry as written; `config` may be the merged entry of a project override. */
export function describeMcpServer(config: Record<string, unknown>, parsers: McpValueParsers): McpServerFacts {
  const http = typeof config.url === "string";
  const args = Array.isArray(config.args) ? config.args.filter((arg): arg is string => typeof arg === "string") : [];
  const oauth = isRecord(config.oauth) ? config.oauth : undefined;
  const auth = isRecord(config.auth) && typeof config.auth.provider === "string" ? config.auth.provider : undefined;
  const headers = describeValues(http ? config.headers : undefined, parsers);
  return {
    type: http ? "http" : "stdio",
    transport: http ? redactUrl(config.url as string) : [String(config.command ?? ""), ...redactArgs(args)].join(" ").trim(),
    ...(typeof config.description === "string" && config.description.trim() ? { description: config.description.trim() } : {}),
    ...(!http && typeof config.cwd === "string" ? { cwd: config.cwd } : {}),
    ...(typeof config.timeout === "number" ? { timeout: config.timeout } : {}),
    ...(typeof config.protocol === "string" ? { protocol: config.protocol } : {}),
    env: describeValues(http ? undefined : config.env, parsers),
    headers,
    ...(oauth ? { oauth: Object.keys(oauth).filter((key) => key !== "clientSecret").sort() } : {}),
    ...(oauth && typeof oauth.clientSecret === "string" ? { clientSecret: describeValues({ clientSecret: oauth.clientSecret }, parsers)[0] } : {}),
    ...(auth ? { authProvider: auth } : {}),
    // The SDK's rule (`usesOAuth`, extensions/mcp/runtime.js): HTTP without auth.provider or an Authorization header.
    usesOAuth: http && !auth && !headers.some((header) => header.name.toLowerCase() === "authorization"),
    toolExposure: isRecord(config.toolExposure)
      ? Object.fromEntries(Object.entries(config.toolExposure).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : {},
  };
}
