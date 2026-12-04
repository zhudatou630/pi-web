export interface NoticeTextPart {
  kind: "text" | "art" | "mono";
  text: string;
}

// Block elements (█ ▀ ▄ ▌ ░ …): what terminal QR codes and bars are drawn with.
const BLOCK_ELEMENT_RE = /[▀-▟]/;
// A line made only of block characters and spaces (e.g. qrcode-terminal rows that must touch vertically).
const PURE_BLOCK_LINE_RE = /^[\s▀-▟]*[▀-▟][\s▀-▟]*$/;

/**
 * Splits an extension notice into:
 * - `art`: pure block-character lines (such as `qrcode-terminal` QR codes, #755), rendered on a
 *   tight monospace grid (`line-height: 1`) so rows touch vertically.
 * - `mono`: contiguous non-blank paragraphs containing text+bar lines (such as `/agy usage`),
 *   rendered in one monospace font with spaces preserved and normal line spacing so labels,
 *   bars, and adjacent detail lines stay aligned in the same face.
 * - `text`: ordinary prose rendered in the toast's UI font.
 * Joining every part's `text` reproduces the original message verbatim.
 */
export function splitNoticeText(message: string): NoticeTextPart[] {
  const parts: NoticeTextPart[] = [];
  const push = (kind: NoticeTextPart["kind"], text: string) => {
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last?.kind === kind) last.text += text;
    else parts.push({ kind, text });
  };

  const lines = message.split("\n");
  const kinds: NoticeTextPart["kind"][] = new Array(lines.length).fill("text");
  for (let i = 0; i < lines.length; ) {
    if (!lines[i].trim()) {
      i++;
      continue;
    }
    let j = i;
    let hasMixedBlock = false;
    while (j < lines.length && lines[j].trim()) {
      if (BLOCK_ELEMENT_RE.test(lines[j]) && !PURE_BLOCK_LINE_RE.test(lines[j])) hasMixedBlock = true;
      j++;
    }
    for (let k = i; k < j; k++) {
      if (PURE_BLOCK_LINE_RE.test(lines[k])) kinds[k] = "art";
      else if (hasMixedBlock) kinds[k] = "mono";
    }
    i = j;
  }

  lines.forEach((line, index) => {
    const kind = kinds[index];
    if (index > 0) push(kind !== "text" && kinds[index - 1] === kind ? kind : "text", "\n");
    push(kind, line);
  });
  return parts;
}

/** HTTP links in prose; punctuation is kept in the surrounding text, not the href. */
export function splitNoticeLinks(text: string): { kind: "text" | "link"; text: string }[] {
  const parts: { kind: "text" | "link"; text: string }[] = [];
  let end = 0;
  for (const match of text.matchAll(/https?:\/\/(?:\[[0-9a-f:.]+\])?[^\s<>"'`\]}。，、；：！？（）「」『』【】]*/gi)) {
    let url = match[0];
    let balance = 0;
    for (const char of url) {
      if (char === "(") balance++;
      if (char === ")") balance--;
    }
    let length = url.length;
    while (length > 0) {
      const char = url[length - 1];
      if (/[.,;:!?]/.test(char)) length--;
      else if (char === ")" && balance < 0) { length--; balance++; }
      else break;
    }
    url = url.slice(0, length);
    try { if (!new URL(url).host) continue; } catch { continue; }
    if (match.index > end) parts.push({ kind: "text", text: text.slice(end, match.index) });
    parts.push({ kind: "link", text: url });
    end = match.index + url.length;
  }
  if (end < text.length) parts.push({ kind: "text", text: text.slice(end) });
  return parts;
}
