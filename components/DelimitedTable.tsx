"use client";

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { columnOffsets, measureColumnWidths, parseDelimitedTable, visibleColumnRange, visibleRowRange } from "@/lib/delimited-table";

const ROW_HEIGHT = 26;
const OVERSCAN_ROWS = 20;
const INSET = 9; // The wrap's 8px margin and 1px border.

function tableRange(offsets: number[], rowCount: number, gutterWidth: number, element?: HTMLElement, em = 13) {
  const viewportWidth = element?.clientWidth ?? 0;
  // The header precedes the body; the sticky gutter covers the same width it occupies.
  const rows = visibleRowRange(rowCount, ROW_HEIGHT, (element?.scrollTop ?? 0) - ROW_HEIGHT,
    element?.clientHeight ?? 0, OVERSCAN_ROWS);
  const columns = visibleColumnRange(offsets, ((element?.scrollLeft ?? 0) - INSET) / em,
    Math.max(1, (viewportWidth || 800) / em - gutterWidth));
  return { offsets, viewportWidth, rows, columns };
}

/**
 * A `.csv` / `.tsv` file as a table in the file viewer's Preview. The first
 * record is the header and the gutter shows the file line each record starts
 * on. Spacer rows and columns keep the full scroll dimensions in the viewer's
 * content box. `complete: false` means `content` is a loaded prefix of the file.
 */
export function DelimitedTable({
  content,
  filePath,
  complete,
  scrollRef,
}: {
  content: string;
  filePath: string;
  complete: boolean;
  scrollRef: RefObject<HTMLElement | null>;
}) {
  // ponytail: re-parses the whole loaded text on each chunk or live update; parse incrementally if big files lag.
  const table = useMemo(() => parseDelimitedTable(content, filePath, complete), [complete, content, filePath]);
  const widths = useMemo(() => measureColumnWidths(table.columns, table.rows), [table]);
  const offsets = useMemo(() => columnOffsets(widths), [widths]);
  const rowCount = table.rows.length;
  const lastLine = table.rowLines[rowCount - 1] ?? table.headerLine;
  // Widths are in em of the table font, so they follow the chat font size; the 11px gutter
  // digits are about 0.45em of it, and four of them fit the minimum (the source view's 48px).
  const gutterWidth = Math.max(3.7, String(lastLine).length * 0.45 + 1.5);
  const totalWidth = gutterWidth + offsets[widths.length];
  const tableRef = useRef<HTMLTableElement>(null);
  const [range, setRange] = useState(() => tableRange(offsets, rowCount, gutterWidth));

  // A passive effect: the scroll box's ref is attached only after this
  // component's layout effects have run.
  useEffect(() => {
    const element = scrollRef.current;
    const grid = tableRef.current;
    if (!element || !grid) return;
    let frame = 0;
    let em: number;
    let previous: ReturnType<typeof tableRange> | undefined;
    const sync = () => {
      frame = 0;
      const next = tableRange(offsets, rowCount, gutterWidth, element, em);
      if (previous && previous.viewportWidth === next.viewportWidth &&
          previous.rows.start === next.rows.start && previous.rows.end === next.rows.end &&
          previous.columns.start === next.columns.start && previous.columns.end === next.columns.end) return;
      previous = next;
      setRange(next);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(sync);
    };
    const measure = () => {
      em = parseFloat(getComputedStyle(grid).fontSize);
      cancelAnimationFrame(frame);
      sync();
    };
    measure();
    element.addEventListener("scroll", onScroll, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(grid);
    return () => {
      element.removeEventListener("scroll", onScroll);
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [scrollRef, offsets, rowCount, gutterWidth]);

  if (widths.length === 0) return null;

  // A live update can shrink the file before the scroll box is measured again.
  const { rows: { start, end }, columns, viewportWidth } = range.offsets === offsets
    ? range : tableRange(offsets, rowCount, gutterWidth);
  const visible = widths.slice(columns.start, columns.end);
  const colSpan = 1 + visible.length + Number(columns.left > 0) + Number(columns.right > 0);
  const cells = (values: string[], Cell: "th" | "td") => (
    <>
      {columns.left > 0 && <Cell aria-hidden="true" />}
      {visible.map((_, index) => {
        const column = columns.start + index;
        const value = values[column] ?? "";
        return <Cell key={column} scope={Cell === "th" ? "col" : undefined} aria-colindex={column + 2} title={value || undefined}>{value}</Cell>;
      })}
      {columns.right > 0 && <Cell aria-hidden="true" />}
    </>
  );
  const body = [];
  for (let index = start; index < end; index += 1) {
    body.push(
      <tr key={index} className={index % 2 === 1 ? "file-table-row is-striped" : "file-table-row"}>
        <td className="file-table-gutter" aria-colindex={1}>{table.rowLines[index]}</td>
        {cells(table.rows[index], "td")}
      </tr>,
    );
  }
  const spacer = (height: number) => (
    <tr aria-hidden="true" className="file-table-spacer" style={{ height }}>
      <td colSpan={colSpan} />
    </tr>
  );

  return (
    <div className="file-table-wrap">
      {/* A percentage would resolve against the max-content wrap and never settle. */}
      <table ref={tableRef} className="file-table" aria-colcount={widths.length + 1}
        style={{ width: `max(${totalWidth}em, ${Math.max(0, viewportWidth - 2 * INSET)}px)`, tableLayout: "fixed" }}>
        <colgroup>
          <col style={{ width: `${gutterWidth}em` }} />
          {columns.left > 0 && <col style={{ width: `${columns.left}em` }} />}
          {/* The last column takes what is left, so a wide panel never stretches the gutter. */}
          {visible.map((width, index) => {
            const column = columns.start + index;
            return <col key={column} style={column === widths.length - 1 ? undefined : { width: `${width}em` }} />;
          })}
          {columns.right > 0 && <col style={{ width: `${columns.right}em` }} />}
        </colgroup>
        <thead>
          <tr>
            <th className="file-table-gutter" scope="col" aria-colindex={1}>{table.headerLine}</th>
            {cells(table.columns, "th")}
          </tr>
        </thead>
        <tbody>
          {start > 0 && spacer(start * ROW_HEIGHT)}
          {body}
          {end < rowCount && spacer((rowCount - end) * ROW_HEIGHT)}
        </tbody>
      </table>
    </div>
  );
}
