"use client";

import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
// Direct theme imports: the styles/prism barrel pulls in all ~44 themes.
import vscDarkPlus from "react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus";
import { lightCodeTheme } from "@/lib/code-theme";
import { useFontScheme } from "@/hooks/useFontScheme";
import { useTheme } from "@/hooks/useTheme";
import { useI18n } from "@/hooks/useI18n";
import type { SyntaxHighlighterProps } from "react-syntax-highlighter";
import renderSyntaxNode from "react-syntax-highlighter/dist/esm/create-element";
import SyntaxHighlighter from "react-syntax-highlighter/dist/esm/prism-light";
import { usePrismLanguage } from "@/hooks/usePrismLanguages";
import { takeHighlightBudget, waitForHighlight } from "@/lib/highlight-queue";
import { streamingCodePieces, type StreamingCodePieces } from "@/lib/markdown-blocks";
import { prismLanguageReady } from "@/lib/prism-languages";
import { MarkdownCopyButton } from "./MarkdownCopyButton";
import { WrapGlyph } from "./WrapGlyph";
import { iconStroke } from "./iconStroke";
import { useMarkdownLayout } from "@/hooks/useMarkdownLayout";
import { ExportImageIcon, useExportImage } from "./ExportImage";

interface MermaidBlockProps {
  code: string;
  isStreaming?: boolean;
  defaultPreview?: boolean;
}

const ZOOM_STEP = 0.25;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3;

function parseMermaidSvg(svg: string): SVGSVGElement | null {
  const wrap = document.createElement("div");
  wrap.innerHTML = svg;
  return wrap.querySelector("svg");
}

export function downloadMermaidSvg(svg: SVGSVGElement | string): void {
  // Mermaid's HTML serialization can leave void tags such as <br> unclosed.
  const el = typeof svg === "string" ? parseMermaidSvg(svg) : svg;
  if (!el) return;
  const xml = new XMLSerializer().serializeToString(el);
  downloadSvgFile(xml, "mermaid-diagram.svg");
}

export function downloadSvgFile(source: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([source], { type: "image/svg+xml;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function mermaidFontFamily(): string {
  const probe = document.createElement("span");
  probe.style.cssText = "position:fixed;left:-99px;font-family:var(--font-chat)";
  document.documentElement.appendChild(probe);
  const family = getComputedStyle(probe).fontFamily;
  probe.remove();
  return family || '"Sarasa UI SC Web", sans-serif';
}

type RenderState =
  | { key: string; status: "loading" }
  | { key: string; status: "error" }
  | { key: string; status: "ready"; svg: string };

export function MermaidBlock({ code, isStreaming, defaultPreview = false }: MermaidBlockProps) {
  const { isDark } = useTheme();
  const { scheme } = useFontScheme();
  const { t } = useI18n();
  const [showPreview, setShowPreview] = useState(defaultPreview);
  const [renderState, setRenderState] = useState<RenderState | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const pointerStart = useRef<{ x: number; y: number } | null>(null);
  const image = useExportImage();
  const currentKey = `${isDark ? "dark" : "light"}-${scheme}\n${code}`;
  const previewVisible = showPreview && !isStreaming;

  useEffect(() => {
    if (!previewVisible) return;

    let cancelled = false;
    setRenderState({ key: currentKey, status: "loading" });

    const render = async () => {
      if (document.fonts?.ready) await document.fonts.ready;
      if (cancelled) return;
      const fontFamily = mermaidFontFamily();
      const { default: mermaid } = await import("mermaid");
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        fontFamily,
        theme: isDark ? "dark" : "default",
        themeVariables: { fontFamily },
      });

      const parsed = await mermaid.parse(code, { suppressErrors: true });
      if (!parsed) throw new Error("Invalid Mermaid diagram");

      const id =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? `mermaid-${crypto.randomUUID()}`
          : `mermaid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const result = await mermaid.render(id, code);
      if (!cancelled) {
        setRenderState({ key: currentKey, status: "ready", svg: result.svg });
      }
    };

    render().catch(() => {
      if (!cancelled) setRenderState({ key: currentKey, status: "error" });
    });

    return () => {
      cancelled = true;
    };
  }, [code, currentKey, isDark, previewVisible]);

  const previewButton = useMemo(() => (
    <PreviewToggleButton
      isStreaming={isStreaming}
      previewVisible={previewVisible}
      onToggle={() => setShowPreview((v) => !v)}
      title={previewVisible ? t("i18n.showMermaidSource") : t("i18n.previewMermaid")}
    />
  ), [isStreaming, previewVisible, t]);

  if (!previewVisible) {
    return <CodeBlock code={code} lang="mermaid" headerAction={previewButton} isStreaming={isStreaming} />;
  }

  const body = renderState?.key === currentKey && renderState.status === "error" ? (
      <div className="mermaid-block mermaid-block-error">{t("i18n.invalidMermaid")}</div>
    ) : renderState?.key !== currentKey || renderState.status !== "ready" ? (
      <div className="mermaid-block mermaid-block-loading" aria-label={t("i18n.renderingMermaid")} />
    ) : (
      <>
        {!zoomOpen && (
          <div
            role="button"
            tabIndex={0}
            className="mermaid-block mermaid-preview-button"
            title={t("i18n.openMermaidViewer")}
            aria-label={t("i18n.openMermaidViewer")}
            onPointerDown={(event) => {
              pointerStart.current = { x: event.clientX, y: event.clientY };
            }}
            onClick={(event) => {
              const start = pointerStart.current;
              pointerStart.current = null;
              if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) return;
              setZoomOpen(true);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              setZoomOpen(true);
            }}
            dangerouslySetInnerHTML={{ __html: renderState.svg }}
          />
        )}
        {zoomOpen && <MermaidZoomDialog svg={renderState.svg} onClose={() => setZoomOpen(false)} />}
      </>
    );

  const actions = (
    <>
      {renderState?.key === currentKey && renderState.status === "ready" && (
        <button
          type="button"
          className="markdown-code-action"
          title={`${t("i18n.downloadFile")} (SVG)`}
          aria-label={`${t("i18n.downloadFile")} (SVG)`}
          onClick={() => downloadMermaidSvg(renderState.svg)}
        >
          SVG
        </button>
      )}
      {renderState?.key === currentKey && renderState.status === "ready" && !zoomOpen && (
        <button
          type="button"
          className="markdown-code-action"
          disabled={image.busy}
          title={image.title}
          aria-label={image.title}
          onClick={(event) => image.run(event.currentTarget.closest(".markdown-code-block")?.querySelector<HTMLElement>(".mermaid-block") ?? null, "pi-mermaid.png")}
        >
          <ExportImageIcon done={image.done} />
          PNG
        </button>
      )}
      {previewButton}
    </>
  );
  return (
    <CodeBlockFrame lang="mermaid" actions={actions}>
      {body}
    </CodeBlockFrame>
  );
}

function MermaidZoomDialog({ svg, onClose }: { svg: string; onClose: () => void }) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pressedViewportRef = useRef(false);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();

    return () => {
      document.body.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="mermaid-zoom-dialog"
      aria-label={t("i18n.mermaidViewer")}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="mermaid-zoom-layout">
        <div className="mermaid-zoom-toolbar">
          <span className="mermaid-zoom-title">{t("i18n.mermaidDiagram")}</span>
          <div className="mermaid-zoom-actions">
            <div className="mermaid-zoom-stepper">
              <button
                type="button"
                onClick={() => setZoom((value) => Math.max(ZOOM_MIN, value - ZOOM_STEP))}
                disabled={zoom <= ZOOM_MIN}
                title={t("i18n.zoomOut")}
                aria-label={t("i18n.zoomOut")}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M5 12h14" />
                </svg>
              </button>
              <span className="mermaid-zoom-value">{Math.round(zoom * 100)}%</span>
              <button
                type="button"
                onClick={() => setZoom((value) => Math.min(ZOOM_MAX, value + ZOOM_STEP))}
                disabled={zoom >= ZOOM_MAX}
                title={t("i18n.zoomIn")}
                aria-label={t("i18n.zoomIn")}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
            </div>
            <button
              type="button"
              className="mermaid-zoom-icon-button"
              onClick={() => setZoom(1)}
              title={t("i18n.fitToWidth")}
              aria-label={t("i18n.fitToWidth")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />
              </svg>
            </button>
            <button
              type="button"
              className="mermaid-zoom-icon-button"
              onClick={onClose}
              title={t("i18n.close")}
              aria-label={t("i18n.close")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </div>
        <div
          className="mermaid-zoom-viewport"
          // A drag from the diagram that ends in the margin clicks the viewport: only a press there closes.
          onPointerDown={(event) => { pressedViewportRef.current = event.target === event.currentTarget; }}
          onClick={(event) => {
            const pressedViewport = pressedViewportRef.current;
            pressedViewportRef.current = false;
            if (pressedViewport && event.target === event.currentTarget) onClose();
          }}
        >
          <div
            className="mermaid-zoom-canvas"
            style={{ width: `${zoom * 100}%` }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      </div>
    </dialog>
  );
}

export function PreviewToggleButton({ isStreaming, previewVisible, onToggle, title, previewLabel }: {
  isStreaming?: boolean;
  previewVisible: boolean;
  onToggle: () => void;
  title: string;
  previewLabel?: string;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={isStreaming}
      title={isStreaming ? t("i18n.previewAfterStreaming") : title}
      className={["markdown-code-action", previewVisible ? "is-active" : ""].filter(Boolean).join(" ")}
    >
      {previewVisible ? t("i18n.source") : previewLabel ?? t("i18n.preview")}
    </button>
  );
}

export function CodeBlockFrame({ lang, actions, children }: { lang: string; actions: ReactNode; children: ReactNode }) {
  return (
    <div className="markdown-code-block">
      <div className="markdown-code-header">
        <span className="markdown-code-lang">{lang || "text"}</span>
        <div className="markdown-code-actions">{actions}</div>
      </div>
      {children}
    </div>
  );
}

export function MarkdownWrapToggle({ table = false }: { table?: boolean }) {
  const { t } = useI18n();
  const [wrap, toggle] = useMarkdownLayout(table ? "tableFit" : "codeWrap");
  const title = table ? t(wrap ? "chat.tableScrollWidth" : "chat.tableFitWidth") : t(wrap ? "i18n.disableWrap" : "i18n.enableWrap");
  return (
    <button type="button" className={table ? "markdown-table-copy" : "markdown-code-action"}
      aria-pressed={wrap} title={title} aria-label={t(table ? "chat.tableFitWidth" : "chat.wordWrap")} onClick={toggle}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(12)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><WrapGlyph /></svg>
    </button>
  );
}

interface CodeBlockProps {
  code: string;
  lang: string;
  headerAction?: ReactNode;
  isStreaming?: boolean;
}

type CodeLinesProps = Parameters<NonNullable<SyntaxHighlighterProps["renderer"]>>[0];

// Like the file viewer: the number gutter and the text are separate flex items.
function renderCodeLines({ rows, stylesheet, useInlineStyles }: CodeLinesProps) {
  return rows.map((row, index) => {
    const children = row.children ?? [];
    const classes = children[0]?.properties?.className;
    const number = Array.isArray(classes) && classes.includes("react-syntax-highlighter-line-number") ? children[0] : null;
    const text = {
      ...row,
      properties: { ...row.properties, className: [...(row.properties?.className ?? []), "markdown-code-line-text"] },
      children: number ? children.slice(1) : children,
    };
    return (
      <span key={index} className="markdown-code-line">
        {number && <span className="markdown-code-line-number" data-line-number={index + 1} aria-hidden="true" style={number.properties?.style} />}
        {renderSyntaxNode({ node: text, stylesheet, useInlineStyles, key: "text" })}
      </span>
    );
  });
}

const FrozenCodePiece = memo(function FrozenCodePiece({ text }: { text: string }) {
  return <span className="markdown-code-stream-piece is-frozen">{text}</span>;
});

function StreamingCode({ code }: { code: string }) {
  const previous = useRef<StreamingCodePieces | undefined>(undefined);
  const pieces = streamingCodePieces(code, previous.current);
  previous.current = pieces;
  return <>
    {pieces.frozen.map((text, index) => <FrozenCodePiece key={index} text={text} />)}
    <span className="markdown-code-stream-piece">{code.slice(pieces.offset)}</span>
  </>;
}

/**
 * Syntax-highlighted code block with copy button.
 * Used as the "source" view for mermaid blocks and for all non-mermaid code fences.
 *
 * Memoized: parent markdown re-renders (e.g. streaming updates elsewhere in
 * the message list) must not re-run Prism tokenization on unchanged code.
 * While the owning message is still streaming, the block renders as plain
 * monospace text — highlighting a growing block re-tokenizes all of it on
 * every chunk, which is the single most expensive part of streamed rendering.
 * A finished block past this task's highlight budget (lib/highlight-queue.ts),
 * or mounted before its Prism language has loaded (lib/prism-languages.ts),
 * renders through the same highlighter as `text` (same lines, numbers and box,
 * no tokens) until an idle slice lets it take its language.
 */
export const CodeBlock = memo(function CodeBlock({ code, lang, headerAction, isStreaming }: CodeBlockProps) {
  const { isDark } = useTheme();
  // Load during streaming so the grammar can be ready when the reply ends.
  const language = lang.toLowerCase();
  const plain = !language || language === "text" || language === "plaintext" || language === "txt" || language === "plain";
  const languageReady = usePrismLanguage(language, !plain);
  const [highlighted, setHighlighted] = useState(
    () => !plain && !isStreaming && prismLanguageReady(language) && takeHighlightBudget(code.length),
  );

  useEffect(() => {
    if (plain || isStreaming || highlighted || !languageReady) return;
    return waitForHighlight(() => setHighlighted(true));
  }, [plain, isStreaming, highlighted, languageReady]);

  return (
    <CodeBlockFrame lang={lang} actions={<>{headerAction}<MarkdownWrapToggle /><MarkdownCopyButton text={code} /></>}>
      {isStreaming ? (
        <pre
          style={{
            margin: 0,
            padding: "6px 10px",
            fontSize: "calc(13px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.54,
            whiteSpace: "pre",
            overflowX: "auto",
            border: "none",
            borderRadius: 0,
            background: "transparent",
            backgroundColor: "transparent",
          }}
        >
          <code style={{ fontFamily: "var(--font-mono)" }}><StreamingCode code={code} /></code>
        </pre>
      ) : (
        <SyntaxHighlighter
          language={highlighted && languageReady && !plain ? language : "text"}
          style={isDark ? vscDarkPlus : lightCodeTheme}
          showLineNumbers
          lineNumberStyle={{ color: "var(--text-dim)", fontStyle: "normal", paddingRight: "0.8em", userSelect: "none", flexShrink: 0 }}
          renderer={renderCodeLines}
          customStyle={{
            margin: 0,
            padding: "6px 10px",
            fontSize: "calc(13px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.54,
            borderRadius: 0,
            border: "none",
            boxShadow: "none",
            background: "transparent",
            backgroundColor: "transparent",
            fontFamily: "var(--font-mono)",
            whiteSpace: "pre",
            overflowX: "auto",
          }}
          codeTagProps={{ style: { fontFamily: "var(--font-mono)" } }}
        >
          {code}
        </SyntaxHighlighter>
      )}
    </CodeBlockFrame>
  );
});
