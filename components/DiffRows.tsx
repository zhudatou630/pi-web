"use client";

import { memo, useState, type ReactNode } from "react";
import SyntaxHighlighter from "react-syntax-highlighter/dist/esm/prism-light";
import { useI18n } from "@/hooks/useI18n";
import { darkCodeTheme, lightCodeTheme } from "@/lib/code-theme";
import { unifiedDiffRows, type SplitDiffCell, type SplitDiffRow, type UnifiedDiffRow } from "@/lib/patch";

// The one look of a diff (docs/design.md, Diffs): the file panel and the chat's steps both draw these rows.

/** The box's own width, not the window's: a desktop panel can be as narrow as a phone. */
export const DIFF_SPLIT_MIN_WIDTH = 720;

interface CodeProps { language: string; highlight: boolean; isDark: boolean }

// shortcut: per-line tokens lose multiline comment/JSX state; tokenize both file versions if needed.
const DiffCode = memo(function DiffCode({ text, language, isDark }: { text: string; language: string; isDark: boolean }) {
  return (
    <SyntaxHighlighter
      language={language}
      style={isDark ? darkCodeTheme : lightCodeTheme}
      PreTag="span"
      CodeTag="span"
      wrapLongLines
      customStyle={{
        margin: 0, padding: 0, border: 0, backgroundColor: "transparent",
        display: "inline", overflow: "visible", fontFamily: "inherit",
        fontSize: "inherit", lineHeight: "inherit", whiteSpace: "inherit", overflowWrap: "inherit",
      }}
      codeTagProps={{ style: { fontFamily: "inherit", fontSize: "inherit", lineHeight: "inherit", whiteSpace: "inherit" } }}
    >
      {text}
    </SyntaxHighlighter>
  );
});

export function DiffLine({ kind, text, numbers, language, highlight, isDark }: CodeProps & {
  kind: SplitDiffCell["type"]; text: string; numbers: (number | null)[];
}) {
  return (
    <div className="diff-line" data-kind={kind}>
      {numbers.map((number, index) => <span key={index} className="diff-number">{number}</span>)}
      <span className="diff-sign">{kind === "added" ? "+" : kind === "removed" ? "-" : " "}</span>
      <span className="diff-code">
        {highlight && text ? <DiffCode text={text} language={language} isDark={isDark} /> : text || "\u00a0"}
      </span>
    </div>
  );
}

/** What was left out above a hunk, and the function it is in when git names one. */
export function DiffGap({ children, context }: { children?: ReactNode; context?: string }) {
  return <div className="diff-gap">{children}{context && <code>{context}</code>}</div>;
}

/** Rows to draw, in patch order: a unified diff keeps whole change blocks together. */
export function layoutDiffRows(rows: SplitDiffRow[], split: boolean): (SplitDiffRow | UnifiedDiffRow)[] {
  return (split ? rows : unifiedDiffRows(rows))
    .filter((row) => row.type !== "hunk" || row.skippedLines !== undefined || row.noteSide !== undefined || row.context !== undefined);
}

export function DiffRows({ rows, split, showNumbers = true, ...code }: CodeProps & {
  rows: (SplitDiffRow | UnifiedDiffRow)[]; split: boolean; showNumbers?: boolean;
}) {
  const { t } = useI18n();
  return rows.map((row, index) => {
    if (row.type === "hunk") {
      if (row.noteSide) {
        const note = <div className="diff-note">{row.text}</div>;
        const empty = <div className="diff-note" data-empty />;
        return (
          <div key={index} data-diff-note-side={row.noteSide} className={split && row.noteSide !== "both" ? "diff-pair" : undefined}>
            {!split || row.noteSide === "both" ? note : row.noteSide === "old" ? <>{note}{empty}</> : <>{empty}{note}</>}
          </div>
        );
      }
      return (
        <DiffGap key={index} context={row.context}>
          {row.skippedLines !== undefined && <span>⋯ {row.skippedLines === null ? t("diff.unchangedUnknown") : t("diff.unchangedLines", { count: row.skippedLines })}</span>}
        </DiffGap>
      );
    }
    if ("cell" in row) {
      return <DiffLine key={index} kind={row.cell.type} text={row.cell.text} numbers={showNumbers ? [row.oldLineNo, row.newLineNo] : []} {...code} />;
    }
    return (
      <div key={index} className="diff-pair">
        {[row.left, row.right].map((cell, side) => (
          <DiffLine key={side} kind={cell.type} text={cell.text} numbers={showNumbers ? [cell.lineNo] : []} {...code} />
        ))}
      </div>
    );
  });
}

export function useDiffPage(content: unknown, total: number) {
  const { t } = useI18n();
  const [page, setPage] = useState({ content, limit: 400 });
  if (page.content !== content) setPage({ content, limit: 400 });
  const shown = total > 800 ? Math.min(page.content === content ? page.limit : 400, total) : total;
  const setLimit = (limit: number) => setPage({ content, limit });
  const controls = shown < total && (
    <div style={{ fontFamily: "var(--font-ui)", padding: "4px 8px" }}>
      <span>{t("diff.linesShown", { shown, total })}</span>{" "}
      <button type="button" className="file-viewer-mode-button" onClick={() => setLimit(shown + 400)}>{t("diff.showMore")}</button>
      <button type="button" className="file-viewer-mode-button" onClick={() => setLimit(total)}>{t("diff.showAll")}</button>
    </div>
  );
  return { shown, controls };
}
