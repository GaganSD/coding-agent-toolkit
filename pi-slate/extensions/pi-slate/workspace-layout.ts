export function workspacePaneSlots(height: number): number {
  const paneHeight = Math.max(0, Math.floor(height));
  return paneHeight <= 1 ? paneHeight : paneHeight - 1;
}

export function fitImageCells(
  imageWidthPx: number,
  imageHeightPx: number,
  maxCols: number,
  maxRows: number,
  cellWidthPx = 9,
  cellHeightPx = 18,
): { columns: number; rows: number } {
  const maxWidth = Math.max(0, Math.floor(maxCols));
  const maxHeight = Math.max(0, Math.floor(maxRows));
  if (maxWidth < 1 || maxHeight < 1) return { columns: 0, rows: 0 };
  const widthPx = Math.max(1, imageWidthPx);
  const heightPx = Math.max(1, imageHeightPx);
  const cellW = Math.max(1, cellWidthPx);
  const cellH = Math.max(1, cellHeightPx);
  const scale = Math.min(1, (maxWidth * cellW) / widthPx, (maxHeight * cellH) / heightPx);
  return {
    columns: Math.max(1, Math.min(maxWidth, Math.ceil((widthPx * scale) / cellW))),
    rows: Math.max(1, Math.min(maxHeight, Math.ceil((heightPx * scale) / cellH))),
  };
}

export function placeWorkspaceImage(
  paneHeight: number,
  imageRows: number,
  captionLines: string[],
): { lines: string[]; imageStart: number; imageRows: number; captionStart: number } {
  const pane = Math.max(0, Math.floor(paneHeight));
  const captions = captionLines.slice(0, pane);
  const topPad = pane > 1 ? 1 : 0;
  const usedImageRows = Math.min(Math.max(0, imageRows), Math.max(0, pane - topPad - captions.length));
  const imageStart = topPad;
  const captionStart = imageStart + usedImageRows;
  const lines = Array.from({ length: pane }, () => "");
  for (let i = 0; i < captions.length; i++) {
    lines[captionStart + i] = captions[i] ?? "";
  }
  return { lines, imageStart, imageRows: usedImageRows, captionStart };
}
