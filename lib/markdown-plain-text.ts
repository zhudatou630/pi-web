import type {
  Blockquote,
  Code,
  Definition,
  FootnoteDefinition,
  Heading,
  List,
  ListItem,
  Paragraph,
  PhrasingContent,
  Root,
  RootContent,
} from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { VFile } from "vfile";
import { latexToPlainText } from "./latex-plain-text";
import {
  markdownRemarkPlugins,
  normalizeDisplayMath,
  normalizeLocalFileLinks,
} from "./markdown";

interface MathNode {
  type: "math" | "inlineMath";
  value: string;
}

type AnyNode = RootContent | PhrasingContent | MathNode;

const plainTextProcessor = unified()
  .use(remarkParse)
  .use(markdownRemarkPlugins ?? [])
  .freeze();

function collectDefinitions(node: Root | AnyNode, defs: Map<string, string>): void {
  if (node.type === "definition") {
    const def = node as Definition;
    defs.set(def.identifier.toLowerCase(), def.url);
    return;
  }
  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) collectDefinitions(child as AnyNode, defs);
  }
}

function stripHtmlToText(raw: string): string {
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, "");
  const withBreaks = withoutComments.replace(/<br\s*\/?>/gi, "\n");
  return withBreaks.replace(/<\/?[a-z][^>]*>/gi, "");
}

function isExternalLink(url: string): boolean {
  return /^(?:https?|mailto):/i.test(url.trim());
}

function formatLink(label: string, url: string | undefined): string {
  const cleanLabel = label.trim();
  const cleanUrl = (url ?? "").trim();
  if (!cleanUrl || !isExternalLink(cleanUrl)) return cleanLabel;
  if (!cleanLabel) return cleanUrl;
  const comparableUrl = cleanUrl.replace(/^(?:https?:\/\/|mailto:)/i, "");
  const comparableLabel = cleanLabel.replace(/^(?:https?:\/\/|mailto:)/i, "");
  if (comparableLabel === comparableUrl) return cleanLabel;
  return `${cleanLabel} (${cleanUrl})`;
}

function renderInline(nodes: AnyNode[], defs: Map<string, string>): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        out += node.value;
        break;
      case "break":
        out += "\n";
        break;
      case "inlineCode":
        out += node.value;
        break;
      case "inlineMath":
        out += latexToPlainText((node as MathNode).value);
        break;
      case "strong":
      case "emphasis":
      case "delete":
        out += renderInline(node.children as AnyNode[], defs);
        break;
      case "link":
        out += formatLink(renderInline(node.children as AnyNode[], defs), node.url);
        break;
      case "linkReference":
        out += formatLink(
          renderInline(node.children as AnyNode[], defs),
          defs.get(node.identifier.toLowerCase()),
        );
        break;
      case "image":
      case "imageReference":
        if (node.alt?.trim()) out += node.alt.trim();
        break;
      case "footnoteReference":
        out += `[${node.identifier}]`;
        break;
      case "html":
        out += stripHtmlToText(node.value);
        break;
      default:
        if ("children" in node && Array.isArray(node.children)) {
          out += renderInline(node.children as AnyNode[], defs);
        } else if ("value" in node && typeof node.value === "string") {
          out += node.value;
        }
        break;
    }
  }
  return out;
}

function cleanInlineLines(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .trim();
}

function indentLines(text: string, indent: string, skipFirstLine = false): string {
  return text
    .split("\n")
    .map((line, idx) => {
      if (idx === 0 && skipFirstLine) return line;
      return line.length > 0 ? `${indent}${line}` : "";
    })
    .join("\n");
}

function renderListItem(
  item: ListItem,
  marker: string,
  depth: number,
  defs: Map<string, string>,
): string {
  const parts: Array<{ text: string; isList: boolean }> = [];
  for (const child of item.children) {
    const rendered = renderBlock(child as AnyNode, defs, depth + 1);
    if (!rendered) continue;
    parts.push({ text: rendered, isList: child.type === "list" });
  }
  if (parts.length === 0) return "";

  const indent = "  ".repeat(depth);
  const continuationIndent = `${indent}  `;
  const checkbox = item.checked === true ? "[x] " : item.checked === false ? "[ ] " : "";
  const prefix = `${indent}${checkbox || marker}`;

  let result = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i === 0) {
      if (part.isList) {
        result = part.text;
      } else {
        result = `${prefix}${indentLines(part.text, continuationIndent, true)}`;
      }
    } else if (part.isList) {
      // Nested list already carries its own indentation from depth + 1.
      result += `\n${part.text}`;
    } else {
      result += `\n\n${indentLines(part.text, continuationIndent)}`;
    }
  }
  return result;
}

function renderList(list: List, defs: Map<string, string>, depth: number): string {
  const start = list.start ?? 1;
  const bullet = depth === 0 ? "• " : "- ";
  const items: string[] = [];
  let visibleIndex = 0;
  for (const item of list.children) {
    const marker = list.ordered ? `${start + visibleIndex}. ` : bullet;
    const rendered = renderListItem(item, marker, depth, defs);
    if (!rendered) continue;
    items.push(rendered);
    visibleIndex += 1;
  }
  return items.join("\n");
}

function renderBlock(node: AnyNode, defs: Map<string, string>, listDepth: number): string {
  switch (node.type) {
    case "yaml":
    case "definition":
    case "thematicBreak":
    case "table":
      return "";
    case "heading":
      return cleanInlineLines(renderInline((node as Heading).children as AnyNode[], defs));
    case "paragraph":
      return cleanInlineLines(renderInline((node as Paragraph).children as AnyNode[], defs));
    case "list":
      return renderList(node as List, defs, listDepth);
    case "blockquote":
      return renderBlocks((node as Blockquote).children as AnyNode[], defs, listDepth);
    case "code": {
      const code = node as Code;
      if (code.lang?.toLowerCase() === "math") return latexToPlainText(code.value, { display: true });
      return code.value.replace(/^\n+|\n+$/g, "");
    }
    case "math":
      return latexToPlainText((node as MathNode).value, { display: true });
    case "html":
      return cleanInlineLines(stripHtmlToText(node.value));
    case "footnoteDefinition": {
      const fn = node as FootnoteDefinition;
      const body = renderBlocks(fn.children as AnyNode[], defs, listDepth);
      return body ? `[${fn.identifier}] ${body}` : "";
    }
    default:
      return "";
  }
}

function renderBlocks(nodes: AnyNode[], defs: Map<string, string>, listDepth = 0): string {
  const blocks: string[] = [];
  for (const node of nodes) {
    const rendered = renderBlock(node, defs, listDepth);
    if (rendered) blocks.push(rendered);
  }
  return blocks.join("\n\n");
}

/**
 * Convert assistant Markdown into clean plain text suitable for pasting into
 * chat apps (WeChat, Feishu, Slack, email): preserves reading hierarchy and
 * list numbering, converts LaTeX math into readable Unicode, removes Markdown
 * syntax noise, and drops tables completely.
 */
export function markdownToPlainText(markdown: string): string {
  if (!markdown.trim()) return "";
  const normalized = normalizeDisplayMath(normalizeLocalFileLinks(markdown));
  const file = new VFile(normalized);
  const tree = plainTextProcessor.runSync(plainTextProcessor.parse(file), file) as Root;
  const defs = new Map<string, string>();
  collectDefinitions(tree, defs);
  return renderBlocks(tree.children as AnyNode[], defs)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
