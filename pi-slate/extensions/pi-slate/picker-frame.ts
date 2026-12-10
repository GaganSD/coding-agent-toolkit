import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

export const PICKER_OVERLAY = { overlay: true, overlayOptions: { anchor: "center", width: 88, maxHeight: "100%", margin: 1 } } as const;

export const fit = (text: string, columns: number) => truncateToWidth(text, Math.max(0, columns), "…", true);

export function pickerGeometry(width: number, rows: number) {
  const height = Math.min(22, Math.max(1, rows - 2));
  return { height, tiny: height < 13 || width < 24, inner: width - 4, bodyHeight: height - 7 };
}

export function compactPicker(lines: string[], width: number, height: number): string[] {
  return Array.from({ length: height }, (_, i) => fit(lines[i] ?? "", width));
}

/** Pin `bottom` to the last rows so it stays put while `top` changes; drop it when there is no gap left. */
export function bottomAligned(top: string[], bottom: string[], width: number, height: number): string[] {
  const gap = height - top.length - bottom.length;
  return compactPicker(gap >= 1 ? [...top, ...Array<string>(gap).fill(""), ...bottom] : top, width, height);
}

export const sectionRow = (th: Theme, label: string) => th.fg("muted", `── ${label}`);
export const pickerRule = (th: Theme, columns: number) => th.fg("border", "─".repeat(columns));

export function selectedRow(th: Theme, text: string, selected: boolean, columns: number): string {
  // Accent on selectedBg drops below 3:1 on light flavors.
  const row = fit(`${selected ? "›" : " "} ${text}`, columns);
  return selected ? th.style(row, { fg: "text", bg: "selectedBg", bold: true }) : row;
}

export function viewport(th: Theme, title: string, position: number | undefined, total: number, selectedRowIndex: number,
  rowCount: number, columns: number, rows: number, row: (index: number) => string, overflowAtBottom = false): string[] {
  const slots = Math.max(1, rows - 1);
  const start = Math.max(0, Math.min(selectedRowIndex - Math.floor(slots / 2), rowCount - slots));
  const end = Math.min(rowCount, start + slots);
  const overflow = `${start ? ` ↑${start}` : ""}${end < rowCount ? ` ↓${rowCount - end}` : ""}`;
  const lines = Array.from({ length: rows - 1 }, (_, i) => start + i < end ? fit(row(start + i), columns) : fit("", columns));
  if (overflowAtBottom) {
    const more = [start ? `↑ ${start} more` : "", end < rowCount ? `↓ ${rowCount - end} more` : ""].filter(Boolean).join(" · ");
    return [...lines, th.fg("dim", fit(more ? `  ${more}` : "", columns))];
  }
  const count = position === undefined ? "" : ` ${total ? position + 1 : 0}/${total}`;
  return [th.fg("muted", fit(`${title}${count}${overflow}`, columns)), ...lines];
}

type Pane = (columns: number, rows: number) => string[];

export function pickerBody(th: Theme, width: number, inner: number, rows: number, first: Pane, second: Pane, ratio = 0.48): string[] {
  if (width >= 68) {
    const total = inner - 3;
    // Room for the cursor and a 21-column template name; never let either pane collapse.
    const left = Math.min(total - 1, Math.max(Math.min(24, total - 1), Math.floor(total * ratio)));
    const right = total - left;
    const a = first(left, rows), b = second(right, rows);
    return a.map((line, i) => line + th.fg("border", " │ ") + b[i]!);
  }
  // The divider row comes out of the first pane so the second keeps its rows.
  const bottom = Math.floor(rows / 2), divider = rows >= 7;
  const top = rows - bottom - (divider ? 1 : 0);
  return [...first(inner, top), ...(divider ? [th.fg("border", "─".repeat(inner))] : []), ...second(inner, bottom)];
}

export function framedPicker(th: Theme, width: number, title: string, body: string[], footer: string[],
  borderToken: "border" | "borderAccent" = "border"): string[] {
  const border = (text: string) => th.fg(borderToken, text);
  const content = [th.bold(title), "", ...body, ...footer];
  return [border(`╭${"─".repeat(width - 2)}╮`),
    ...content.map(line => border("│ ") + fit(line, width - 4) + border(" │")),
    border(`╰${"─".repeat(width - 2)}╯`)];
}
