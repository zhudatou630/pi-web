"use client";

import { useMemo } from "react";
import { AnsiUp } from "ansi_up";
import { resolveTuiCursorMarkers, splitReverseVideo, wrapTerminalCells } from "@/lib/ansi";

/**
 * Renders ANSI SGR escape sequences as colored/styled HTML.
 *
 * Uses the battle-tested `ansi_up` library, which supports the full SGR
 * set (16/256/24-bit colors, bold/italic/underline/strikethrough, links,
 * reset codes). `ansi_up` escapes HTML entities by default, so ANSI text
 * cannot inject markup.
 *
 * `ansi_up` ignores reverse video (SGR 7), how a terminal input draws its cursor:
 * `splitReverseVideo()` swaps a run's own colors, `.ansi-reverse` the default ones.
 *
 * `cells` is for text laid out in terminal columns: wide characters and symbols
 * then take exactly their columns.
 */

export function AnsiText({ text, cells = false }: { text: string; cells?: boolean }) {
  const html = useMemo(() => {
    const ansi = new AnsiUp();
    // Palette indices follow the app theme; explicit 256/truecolor values stay exact.
    ansi.use_classes = true;
    // One AnsiUp for every run: it carries colors and styles from one run to the next.
    const html = splitReverseVideo(resolveTuiCursorMarkers(text)).map((run) => {
      const part = ansi.ansi_to_html(run.text);
      return run.reverse && part ? `<span class="ansi-reverse">${part}</span>` : part;
    }).join("").replaceAll("<a ", '<a target="_blank" rel="noopener noreferrer" ');
    return cells ? wrapTerminalCells(html) : html;
  }, [text, cells]);
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
}
