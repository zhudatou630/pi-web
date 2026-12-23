// Renders a chat answer to PNG in the browser (html-to-image snapshots the live DOM).
import { downloadBlob, prefersShareSheet, shareProducedFile } from "./save-file";
import { createBooleanPreference } from "./boolean-preference";
import { loadKatex } from "./markdown";

export type MessageImageResult = "copied" | "shared" | "downloaded" | "canceled" | "retry";
export type MessageImageLayout = "mobile" | "desktop";

export interface ExportMessageImageOptions {
  layout?: MessageImageLayout;
}

// Fixed content widths keep exported images consistent across phones and browser window sizes.
const EXPORT_IMAGE_WIDTHS: Record<MessageImageLayout, number> = {
  mobile: 390,
  desktop: 820,
};

const PADDING = 24;
const IMAGE_DECODE_TIMEOUT_MS = 3_000;
// Canvas limits: Chrome stops rendering past ~16k px per side, iOS Safari past
// 16.7M px in total. Scale down just enough to stay under both.
const MAX_CANVAS_SIDE = 16000;
const MAX_CANVAS_AREA = 16_000_000;
// Interactive chrome that means nothing in a picture.
const EXCLUDE = ".markdown-code-actions, .markdown-table-actions, .message-action-button, [data-export-exclude]";
// html-to-image freezes every element's computed size. A sub-pixel overflow in the clone
// then paints a classic scrollbar inside a table/code wrapper's fixed height, covering
// its last row. A picture cannot scroll, so hide scrollbars and edge masks only in
// the clone; !important beats the inline copies (including an active scroll animation).
const EXPORT_CSS_BASE = "*{scrollbar-width:none!important;mask-image:none!important;-webkit-mask-image:none!important;animation:none!important}*::-webkit-scrollbar{display:none!important}"
  // flow-root keeps the block formatting context overflow:hidden gave, so margins and height stay put.
  + ".markdown-body{overflow:visible!important;display:flow-root!important}"
  // A diagram preview scrolls vertically past min(600px, 60dvh); the picture shows all of it.
  + ".mermaid-preview-button{max-height:none!important;overflow:visible!important}";
// Wide tables and code blocks scroll on screen; a picture cannot, so desktop/raw exports unfold
// both to full width (the bordered box grows with them) while prose keeps its line length.
const EXPORT_CSS_DESKTOP = EXPORT_CSS_BASE
  + ".markdown-table-frame,.markdown-table-wrap,.markdown-code-block{width:max-content!important;min-width:100%!important;max-width:none!important;overflow:visible!important}"
  + ".markdown-code-block>*{width:auto!important}.markdown-code-block .markdown-code-line{width:auto!important}.markdown-code-block pre{overflow:visible!important}";
// Mobile exports wrap code blocks to preserve the phone portrait proportion while still
// letting wide tables expand so columns do not collapse into unreadable slivers.
const EXPORT_CSS_MOBILE = EXPORT_CSS_BASE
  + ".markdown-table-frame,.markdown-table-wrap{width:max-content!important;min-width:100%!important;max-width:none!important;overflow:visible!important}"
  + ".markdown-code-block,.markdown-code-block pre{overflow:visible!important}";
const DESKTOP_SCROLLERS = ".markdown-table-wrap, .markdown-code-block pre";
const MOBILE_SCROLLERS = ".markdown-table-wrap";
const V_SCROLLERS = ".mermaid-preview-button";
const footerPreference = createBooleanPreference("pi-export-image-footer", false);
// Printable ASCII plus the list bullet, so markers and digits drawn outside the text still resolve.
const BASE_CHARS = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("") + "•";

export function isExportImageFooterEnabled(): boolean {
  return footerPreference.get();
}

export function setExportImageFooterEnabled(enabled: boolean): void {
  footerPreference.set(enabled);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// html-to-image would inline every matching face whole (46-74 MB for our CJK fonts),
// which mobile browsers silently drop, falling back to system fonts. Bundled /fonts/
// faces are subset server-side to the message's characters; others (KaTeX, next/font) are small.
async function buildFontEmbedCSS(el: HTMLElement): Promise<string> {
  const families = new Set<string>();
  for (const node of [el, ...el.querySelectorAll("*")]) {
    for (const family of getComputedStyle(node).fontFamily.split(",")) families.add(family.trim().replace(/["']/g, ""));
  }
  const text = [...new Set((el.textContent ?? "") + BASE_CHARS)].join("");
  const rules = [...document.styleSheets]
    .flatMap((sheet) => { try { return [...sheet.cssRules]; } catch { return []; } })
    .filter((rule): rule is CSSFontFaceRule => rule instanceof CSSFontFaceRule
      && families.has(rule.style.getPropertyValue("font-family").trim().replace(/["']/g, "")));
  const css = await Promise.all(rules.map(async (rule) => {
    const src = rule.style.getPropertyValue("src").match(/url\(["']?([^"')]+)/)?.[1];
    if (!src) return "";
    const url = new URL(src, rule.parentStyleSheet?.href ?? location.href);
    const response = url.origin === location.origin && url.pathname.startsWith("/fonts/")
      ? await fetch("/api/font-subset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file: url.pathname.slice("/fonts/".length), text }),
      })
      : await fetch(url);
    if (!response.ok) throw new Error(`Failed to load font ${url.pathname}`);
    return rule.cssText.replace(/src:[^;]+;/, `src: url("${await blobToDataUrl(await response.blob())}");`);
  }));
  return css.join("\n");
}

export function exportPixelRatio(width: number, height: number): number {
  return Math.min(2, MAX_CANVAS_SIDE / Math.max(width, height), Math.sqrt(MAX_CANVAS_AREA / (width * height)));
}

// The filter drops nodes from the clone, which reflows without them, but the canvas
// size is fixed up front: subtract the dropped rows. Never hide them in the live DOM
// to measure: the shorter layout clamps the chat's scrollTop and the view jumps.
// Only in-flow direct children take up rows; nested excluded nodes (code actions, footer
// buttons) and positioned ones (table actions) are overlays or sit inside a row that stays.
function exportedHeight(el: HTMLElement, footer: HTMLElement | null): number {
  let height = el.offsetHeight;
  const rows: HTMLElement[] = [];
  for (const child of el.children) {
    if (!(child instanceof HTMLElement)) continue;
    const style = getComputedStyle(child);
    if (style.position === "absolute" || style.position === "fixed") continue;
    if (child !== footer && !child.matches(EXCLUDE)) rows.push(child);
    else height -= child.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
  }
  // Where the edge rows' margins (a table's) collapse through el on screen, the clone's padding keeps them.
  // Measured, not inferred from el's padding: a block formatting context (flow-root) also stops the collapse.
  const box = el.getBoundingClientRect();
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (first && first.getBoundingClientRect().top - box.top < 0.5) height += parseFloat(getComputedStyle(first).marginTop);
  if (last && box.bottom - last.getBoundingClientRect().bottom < 0.5) height += parseFloat(getComputedStyle(last).marginBottom);
  return height;
}

// Extra canvas width the unfolded scrollers need beyond the message's own width.
function overflowWidth(el: HTMLElement, layout?: MessageImageLayout): number {
  const selector = layout === "mobile" ? MOBILE_SCROLLERS : DESKTOP_SCROLLERS;
  return Math.max(0, ...[...el.querySelectorAll(selector)].map((node) => node.scrollWidth - node.clientWidth));
}

function exportCssForLayout(layout?: MessageImageLayout): string {
  return layout === "mobile" ? EXPORT_CSS_MOBILE : EXPORT_CSS_DESKTOP;
}

// Extra canvas height the unfolded diagram previews add; they stack, so their overflows sum.
// The exported element may itself be one (a diagram's own PNG button).
function overflowHeight(el: HTMLElement): number {
  return [el, ...el.querySelectorAll(V_SCROLLERS)]
    .filter((node) => node.matches(V_SCROLLERS))
    .reduce((sum, node) => sum + node.scrollHeight - node.clientHeight, 0);
}

// Reflow an off-screen clone at a fixed target width so mobile/desktop exports look identical
// regardless of the current viewport, without mutating or jumping the visible chat DOM.
async function withStagedElement<T>(
  el: HTMLElement,
  layout: MessageImageLayout | undefined,
  run: (target: HTMLElement) => Promise<T>,
): Promise<T> {
  if (!layout) return run(el);
  const targetWidth = EXPORT_IMAGE_WIDTHS[layout];
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.setAttribute("data-export-stage", layout);
  host.inert = true;
  host.style.cssText = [
    "position: fixed",
    "left: -99999px",
    "top: 0",
    `width: ${targetWidth}px`,
    `min-width: ${targetWidth}px`,
    `max-width: ${targetWidth}px`,
    "margin: 0",
    "padding: 0",
    "border: 0",
    "pointer-events: none",
    "z-index: -1",
  ].join(";");

  const clone = el.cloneNode(true) as HTMLElement;
  clone.style.width = "100%";
  clone.style.maxWidth = "none";
  clone.style.minWidth = "0";
  clone.style.margin = "0";
  clone.style.boxSizing = "border-box";
  // Off-screen clones never enter the viewport, so eager-load any lazy images before decoding.
  for (const img of clone.querySelectorAll("img")) img.loading = "eager";
  // Unfold before html-to-image freezes heights, or a tall diagram paints over the text below it.
  for (const node of clone.querySelectorAll<HTMLElement>(V_SCROLLERS)) node.style.maxHeight = "none";
  host.appendChild(clone);

  const mountParent = el.closest<HTMLElement>(".chat-content") ?? document.body;
  mountParent.appendChild(host);
  try {
    const pendingImages = [...clone.querySelectorAll("img")].filter((img) => !img.complete);
    if (pendingImages.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(pendingImages.map((img) => img.decode?.().catch(() => {}) ?? Promise.resolve())),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, IMAGE_DECODE_TIMEOUT_MS);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    return await run(clone);
  } finally {
    host.remove();
  }
}

/** A formula still showing its LaTeX is typeset first; if KaTeX cannot load, the picture keeps the LaTeX. */
export async function typesetPendingMath(el: HTMLElement): Promise<void> {
  if (!el.querySelector("[data-math-pending]")) return;
  await loadKatex().catch(() => {});
  // Let React commit the typeset formulas.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function renderPng(el: HTMLElement, layout?: MessageImageLayout): Promise<Blob> {
  const { toBlob } = await import("html-to-image");
  await typesetPendingMath(el);
  return withStagedElement(el, layout, async (target) => {
    const footer = isExportImageFooterEnabled() ? null : target.querySelector<HTMLElement>("[data-answer-footer]");
    // The export padding replaces the element's own (a diagram's), so only its content box is kept.
    const own = getComputedStyle(target);
    const width = target.offsetWidth - parseFloat(own.paddingLeft) - parseFloat(own.paddingRight) + overflowWidth(target, layout) + PADDING * 2;
    const height = exportedHeight(target, footer) + overflowHeight(target) - parseFloat(own.paddingTop) - parseFloat(own.paddingBottom) + PADDING * 2;
    const pixelRatio = exportPixelRatio(width, height);
    const blob = await toBlob(target, {
      width,
      height,
      pixelRatio,
      // Remote diagram images suppress the referrer when the exporter re-fetches them too.
      fetchRequestInit: { referrerPolicy: "no-referrer" },
      // A diagram keeps its own panel color (its edge labels are painted to match); a message has none, so the page's.
      backgroundColor: own.backgroundColor !== "rgba(0, 0, 0, 0)" ? own.backgroundColor : getComputedStyle(document.body).backgroundColor,
      // fontEmbedCSS is injected as a <style> inside the clone, so it carries the export CSS too.
      fontEmbedCSS: exportCssForLayout(layout) + await buildFontEmbedCSS(target),
      style: { margin: "0", padding: `${PADDING}px`, boxSizing: "border-box" },
      filter: (node) => !(node instanceof Element && (node.matches(EXCLUDE) || node === footer)),
    });
    if (!blob) throw new Error("Failed to render message image");
    return blob;
  });
}

// Touch devices get the share sheet; desktops get the clipboard; download is the fallback.
export async function exportMessageImage(
  el: HTMLElement,
  fileName: string,
  options?: ExportMessageImageOptions,
): Promise<MessageImageResult> {
  const layout = options?.layout;
  if (prefersShareSheet()) {
    const root = document.documentElement;
    // Everything that changes the rendered image, so a retry never shares an outdated one.
    const renderKey = [
      fileName,
      layout ?? "auto",
      isExportImageFooterEnabled(),
      el.offsetWidth,
      overflowWidth(el, layout),
      el.offsetHeight,
      overflowHeight(el),
      getComputedStyle(el).fontSize,
      root.className,
      JSON.stringify(root.dataset),
    ].join("|");
    const { result, file } = await shareProducedFile(
      renderKey,
      async () => new File([await renderPng(el, layout)], fileName, { type: "image/png" }),
    );
    if (result !== "unavailable") return result;
    downloadBlob(file, fileName);
    return "downloaded";
  }
  const png = renderPng(el, layout);
  if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
    try {
      // Pass the pending blob so Safari still sees the write inside the click gesture.
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      return "copied";
    } catch {
      // Clipboard denied or unsupported (insecure context); download instead.
    }
  }
  downloadBlob(await png, fileName);
  return "downloaded";
}
