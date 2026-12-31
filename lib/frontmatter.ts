import {
  CORE_SCHEMA, NOT_RESOLVED, defineScalarTag, floatCoreTag, intCoreTag, load as parseYaml, type ScalarTagDefinition,
} from "js-yaml";

const FRONTMATTER_OPEN_RE = /^(?:\uFEFF)?---[ \t]*(?:\r\n|\n|\r)/;

export interface FrontmatterResult {
  data: Record<string, unknown> | null;
  rest: string;
}

interface FrontmatterBlock {
  yaml: string;
  rest: string;
}

function extractFrontmatter(markdown: string): FrontmatterBlock | null {
  const opening = FRONTMATTER_OPEN_RE.exec(markdown);
  if (!opening) return null;

  const closingPattern = /^---[ \t]*(?:(?:\r\n|\n|\r)|$)/gm;
  closingPattern.lastIndex = opening[0].length;
  const closing = closingPattern.exec(markdown);
  if (!closing) return null;

  const yaml = markdown
    .slice(opening[0].length, closing.index)
    .replace(/(?:\r\n|\n|\r)$/, "");

  return {
    yaml,
    rest: markdown.slice(closing.index + closing[0].length),
  };
}

export function parseFrontmatter(markdown: string): FrontmatterResult {
  const block = extractFrontmatter(markdown);
  if (!block) return { data: null, rest: markdown };

  return { data: parseMapping(block.yaml), rest: block.rest };
}

function parseMapping(yaml: string, schema = CORE_SCHEMA): FrontmatterResult["data"] {
  try {
    const parsed = parseYaml(yaml, { schema });
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

// Only the preview cares about spelling (1.10, 0042, long IDs), not just the value.
function numberAsWritten(tag: ScalarTagDefinition<number>) {
  return defineScalarTag<number | string>(tag.tagName, {
    ...tag,
    resolve(source, explicit, name) {
      const value = tag.resolve(source, explicit, name);
      return value === NOT_RESOLVED || String(value) === source ? value : source;
    },
  });
}

const DISPLAY_SCHEMA = CORE_SCHEMA.withTags(numberAsWritten(intCoreTag), numberAsWritten(floatCoreTag));

export interface MarkdownMetadataSplit {
  data: Record<string, unknown> | null;
  /** The Markdown to render: the file less its metadata block, if it has one. */
  body: string;
}

/**
 * A Markdown file's leading `---` block is metadata only when it holds a YAML
 * mapping (or nothing at all). Any other block is the document's own text and
 * renders as written instead of vanishing (#2011).
 */
export function splitMarkdownMetadata(markdown: string): MarkdownMetadataSplit {
  const block = extractFrontmatter(markdown);
  if (!block) return { data: null, body: markdown };
  if (block.yaml.trim() === "") return { data: null, body: block.rest };
  const data = parseMapping(block.yaml, DISPLAY_SCHEMA);
  return data ? { data, body: block.rest } : { data: null, body: markdown };
}

export function formatFrontmatterValue(value: unknown): string {
  return formatValue(value, new WeakSet<object>());
}

function formatValue(value: unknown, ancestors: WeakSet<object>): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);

  if (Array.isArray(value)) {
    if (ancestors.has(value)) return "[Circular]";
    ancestors.add(value);
    try {
      return value
        .map((item) => formatValue(item, ancestors))
        .filter(Boolean)
        .join(", ");
    } finally {
      ancestors.delete(value);
    }
  }

  if (typeof value === "object") {
    try {
      return JSON.stringify(value) ?? Object.prototype.toString.call(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }

  return String(value);
}

export function getFrontmatterTitle(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

const sameTitle = (text: string) => text.trim().toLowerCase().replace(/[\s_-]+/g, " ");

/** Markdown under the frontmatter, minus a first heading that only repeats `title` (shown above it already). */
export function bodyWithoutRepeatedTitle(markdown: string, title: string): string {
  const body = parseFrontmatter(markdown).rest.trim();
  const heading = /^#{1,6}[ \t]+(.*?)[ \t#]*(?:\r\n|\n|\r|$)/.exec(body);
  if (!heading || sameTitle(heading[1]) !== sameTitle(title)) return body;
  return body.slice(heading[0].length).trim();
}
