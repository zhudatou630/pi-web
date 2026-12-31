import { COLLECTION_STYLE, EVENT_ID, SCALAR_STYLE, dump, getScalarValue, parseEvents } from "js-yaml";
import { isDeepStrictEqual } from "node:util";
import { parseFrontmatter } from "./frontmatter";

type Frontmatter = Record<string, unknown>;

interface Entry {
  key: string;
  start: number;
  inlineEnd?: number;
}

/** Only the parser knows which keys are at the root (including after multiline values). */
function rootEntries(yaml: string): Entry[] | undefined {
  const [, root, ...events] = parseEvents(yaml, {});
  if (root?.type !== EVENT_ID.MAPPING || root.style !== COLLECTION_STYLE.BLOCK) return;
  const entries: Entry[] = [];
  let depth = 0;
  let key = true;
  for (const event of events) {
    if (event.type === EVENT_ID.POP) {
      if (depth === 0) break;
      depth--;
      continue;
    }
    if (depth === 0) {
      if (key) {
        if (event.type !== EVENT_ID.SCALAR || event.valueStart < 0) return;
        const before = event.valueStart - 1;
        const start = Math.max(yaml.lastIndexOf("\n", before), yaml.lastIndexOf("\r", before)) + 1;
        entries.push({ key: getScalarValue(yaml, event), start });
      } else if (event.type === EVENT_ID.SCALAR && event.valueEnd >= 0) {
        // Quoted scalar ranges exclude the closing quote. Leave any inline comment in place.
        const entry = entries[entries.length - 1];
        if (event.style === SCALAR_STYLE.PLAIN) entry.inlineEnd = event.valueEnd;
        if (event.style === SCALAR_STYLE.SINGLE_QUOTED || event.style === SCALAR_STYLE.DOUBLE_QUOTED) {
          entry.inlineEnd = event.valueEnd + 1;
        }
      }
      key = !key;
    }
    if (event.type === EVENT_ID.MAPPING || event.type === EVENT_ID.SEQUENCE) depth++;
  }
  return entries;
}

function serialize(data: Frontmatter): string {
  return dump(data, { noRefs: true, lineWidth: 1000 }).trimEnd();
}

function patchYaml(yaml: string, newline: string, stored: Frontmatter, data: Frontmatter): string | undefined {
  const entries = rootEntries(yaml);
  if (!entries?.length) return;
  const indent = /^[ \t]*/.exec(yaml.slice(entries[0].start))![0];
  const write = (key: string) => indent + serialize({ [key]: data[key] }).replaceAll("\n", newline + indent);
  // Keep the blank lines and root comments between entries, even when deleting a field.
  const trailing = new RegExp(`(?:[\\r\\n](?:[ \\t]{0,${indent.length}}#[^\\r\\n]*|[ \\t]*))*$`);
  let result = yaml.slice(0, entries[0].start);
  for (const [index, { key, start, inlineEnd }] of entries.entries()) {
    const end = entries[index + 1]?.start ?? yaml.length;
    const original = yaml.slice(start, end);
    if (!Object.hasOwn(data, key)) {
      result += trailing.exec(original)![0].replace(/^(?:\r\n|\n|\r)/, "");
    } else if (isDeepStrictEqual(stored[key], data[key])) {
      result += original;
    } else {
      const replacement = write(key);
      result += replacement + (inlineEnd && !replacement.includes(newline)
        ? yaml.slice(inlineEnd, end) : trailing.exec(original)![0]);
    }
  }
  for (const key of Object.keys(data)) {
    if (!Object.hasOwn(stored, key)) result += write(key) + newline;
  }
  return result;
}

export function profileFileText(
  source: string, stored: Frontmatter, managed: Frontmatter, preserved: Frontmatter, prompt: string,
): string {
  const data = { ...managed, ...preserved };
  const block = /^(\uFEFF?---[ \t]*(\r\n|\n|\r))([\s\S]*?[\r\n])(---[ \t]*(?:\r\n|\n|\r|$))/.exec(source);
  const newline = block?.[2] ?? "\n";
  const rest = source.slice(block?.[0].length ?? 0);
  const body = block && rest.trim() === prompt ? rest : `${newline}${prompt.replace(/\r\n|\n|\r/g, newline)}${newline}`;
  if (block) {
    const edited = patchYaml(block[3], newline, stored, data);
    if (edited !== undefined) {
      const text = block[1] + edited + block[4] + body;
      // A rewritten field may have provided an anchor used elsewhere in the mapping.
      if (isDeepStrictEqual(parseFrontmatter(text).data, data)) return text;
    }
  }
  if (Object.keys(preserved).length) {
    throw new Error("Cannot save agent profile: cannot safely preserve unmanaged frontmatter. Use a block mapping without dependent aliases.");
  }
  return `---${newline}${serialize(data).replaceAll("\n", newline)}${newline}---${newline}${body}`;
}
