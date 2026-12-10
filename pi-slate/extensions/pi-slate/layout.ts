import { readFileSync } from "node:fs";

/** Header mark variants: the classic monochrome Pi or the stock brand mark. */
export type LogoStyle = "original" | "minimal";

/** Logo mark stays white in every theme. */
export function paintLogo(text: string, truecolor = true): string {
  if (!text) return text;
  return truecolor ? `\x1b[38;2;255;255;255m${text}\x1b[39m` : `\x1b[97m${text}\x1b[39m`;
}

export function compactPath(cwd: string | undefined, home?: string): string {
  if (!cwd) return "";
  if (home && (cwd === home || cwd.startsWith(`${home}/`))) {
    return `~${cwd.slice(home.length)}`;
  }
  return cwd;
}

export function compactDisplayText(text: string, cwd?: string, home?: string): string {
  let out = text;
  if (cwd && cwd.length > 1) {
    out = out.replaceAll(`${cwd}/`, "").replaceAll(cwd, compactPath(cwd, home));
  }
  if (home && home.length > 1) out = out.replaceAll(home, "~");
  return out;
}

export type ModelDisplay = {
  /** Literal prefixes stripped from displayed model ids, applied repeatedly. */
  stripPrefixes?: string[];
  /** Provider id -> display name. */
  providerAliases?: Record<string, string>;
  /** When true, render "model-id (provider)" instead of "provider/model-id". */
  providerSuffix?: boolean;
};

export function modelLabel(
  model: { id?: string; name?: string; provider?: string } | undefined,
  display?: ModelDisplay,
): string {
  if (!model) return "no model";
  let base = model.id || model.name || "unknown model";
  const prefixes = display?.stripPrefixes ?? [];
  let stripping = true;
  while (stripping) {
    stripping = false;
    for (const prefix of prefixes) {
      if (prefix && base.startsWith(prefix) && base.length > prefix.length) {
        base = base.slice(prefix.length);
        stripping = true;
      }
    }
  }
  return base;
}

export function providerLabel(provider: string | undefined, display?: ModelDisplay): string | undefined {
  if (!provider) return undefined;
  return display?.providerAliases?.[provider] ?? provider;
}

export function modelStatusLabel(
  model: { id?: string; name?: string; provider?: string } | undefined,
  display?: ModelDisplay,
): string {
  const base = modelLabel(model, display);
  const provider = providerLabel(model?.provider, display);
  if (display?.providerSuffix && provider) return `${base} (${provider})`;
  return base;
}

export function formatPercent(percent: number | null | undefined): string {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return "—%";
  return `${Math.round(percent)}%`;
}

/** Compact thousands: 845 -> "845", 16005 -> "16k", 47349 -> "47.3k", 1000000 -> "1M". */
export function formatCompactTokenCount(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return "—";
  const n = Math.max(0, Math.round(tokens));
  if (n < 1000) return `${n}`;
  if (Math.round(n / 1000) < 1000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}k`;
  }
  if (n >= 1e15) return n.toExponential(1);
  const unit = n >= 1e12 ? 1e12 : n >= 1e9 ? 1e9 : 1e6;
  const value = n / unit;
  const suffix = unit === 1e12 ? "T" : unit === 1e9 ? "B" : "M";
  return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10}${suffix}`;
}

/** Pi-style context label: `2%/250k tokens · ↑↓42`. */
export function formatFocusedContextTokens(
  percent: number | null | undefined,
  rate: number | null | undefined,
  contextWindow: number | null | undefined,
): string {
  return `${formatPercent(percent)}/${formatCompactTokenCount(contextWindow)} tokens · ↑↓${formatCompactTokenCount(rate)}`;
}

export function formatFocusedContextResources(
  percent: number | null | undefined,
  estimated: boolean,
  mcpCount: number | null,
): string {
  const serverCount = mcpCount === null ? 0 : Math.max(0, Math.round(mcpCount));

  const parts = [`ctx ${estimated && percent !== null ? "~" : ""}${formatPercent(percent)}`];
  if (serverCount > 0) parts.push(`${serverCount} mcp`);
  return parts.join(" · ");
}

export function footerVisibility(width: number): {
  showBranch: boolean;
  showModel: boolean;
  showThinking: boolean;
  showTokens: boolean;
} {
  return {
    showBranch: width >= 42,
    showModel: width >= 66,
    showThinking: width >= 80,
    showTokens: width >= 110,
  };
}

export function centerOffset(viewportWidth: number, contentWidth: number): number {
  return Math.max(0, Math.floor((viewportWidth - contentWidth) / 2));
}

export const SIDEBAR_MIN_TERMINAL_WIDTH = 60;
export const SIDEBAR_MIN_WIDTH = 28;
export const SIDEBAR_EDITOR_RESERVE = 5;
export const SIDEBAR_DEFAULT_RATIO = 0.2;
/** The default rail stops growing on very wide terminals; an explicit width is not capped. */
export const SIDEBAR_DEFAULT_MAX_WIDTH = 40;
export const SIDEBAR_PERCENT_DEFAULT = Math.round(SIDEBAR_DEFAULT_RATIO * 100);
export const SIDEBAR_MAIN_MIN_WIDTH = SIDEBAR_MIN_TERMINAL_WIDTH - SIDEBAR_MIN_WIDTH;
export const SIDEBAR_HANDLE_MAX_X = 1;

export function maxSidebarWidth(totalWidth: number): number {
  return Math.max(0, totalWidth - SIDEBAR_MAIN_MIN_WIDTH);
}

export const SIDEBAR_PERCENT_MAX = 80;
export const SIDEBAR_PERCENT_NARROW = 0;
export const SIDEBAR_PERCENT_MEDIUM = 30;
export const SIDEBAR_PERCENT_WIDE = 40;
export const SIDEBAR_HIDDEN = -1;

export function parseSidebarPercent(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const percent = Math.round(value);
  if (percent < 0 || percent > SIDEBAR_PERCENT_MAX) return undefined;
  return percent;
}

export function parseSidebarWidthArg(raw: string): { ok: true; percent?: number } | { ok: false } {
  const value = raw.trim().toLowerCase().replace(/%$/, "");
  if (value === "default") return { ok: true };
  if (value === "narrow") return { ok: true, percent: SIDEBAR_PERCENT_NARROW };
  if (value === "medium") return { ok: true, percent: SIDEBAR_PERCENT_MEDIUM };
  if (value === "wide") return { ok: true, percent: SIDEBAR_PERCENT_WIDE };
  if (!/^\d+$/.test(value)) return { ok: false };
  return parseSidebarPercent(Number(value)) === undefined
    ? { ok: false }
    : { ok: true, percent: Number(value) };
}

export const MESSAGE_LENGTH_DEFAULT = 100;
export const MESSAGE_LENGTH_MIN = 1;
export const MESSAGE_LENGTH_MAX = 2000;

export function parseMessageLength(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const length = Math.round(value);
  if (length < MESSAGE_LENGTH_MIN || length > MESSAGE_LENGTH_MAX) return undefined;
  return length;
}

export function parseMessageLengthArg(raw: string): { ok: true; value?: number | "all" } | { ok: false } {
  const value = raw.trim().toLowerCase();
  if (value === "default") return { ok: true };
  if (value === "all" || value === "unlimited") return { ok: true, value: "all" };
  if (!/^\d+$/.test(value)) return { ok: false };
  const parsed = parseMessageLength(Number(value));
  return parsed === undefined ? { ok: false } : { ok: true, value: parsed };
}

export function resolveMessageLength(value: number | "all" | undefined): number {
  if (value === "all") return Number.POSITIVE_INFINITY;
  return value ?? MESSAGE_LENGTH_DEFAULT;
}

export function messageLengthMessage(value: number | "all" | undefined): string {
  if (value === "all") return "Message length set to all";
  if (value === undefined) return "Message length reset to default";
  return `Message length set to ${value}`;
}

export const SLATE_ISSUES_URL = "https://github.com/GaganSD/coding-agent-toolkit/issues";
export const SLATE_VERSION = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
).version as string;

export function clampSidebarColumns(totalWidth: number, columns: number): number {
  if (totalWidth < SIDEBAR_MIN_TERMINAL_WIDTH) return 0;
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(maxSidebarWidth(totalWidth), columns));
}

export function workspaceColumnWidth(totalWidth: number, preferredPercent?: number): number {
  if (preferredPercent === SIDEBAR_HIDDEN) return 0;
  if (preferredPercent === SIDEBAR_PERCENT_NARROW) return clampSidebarColumns(totalWidth, SIDEBAR_MIN_WIDTH);
  if (preferredPercent === undefined) {
    return clampSidebarColumns(totalWidth, Math.min(SIDEBAR_DEFAULT_MAX_WIDTH, Math.floor(totalWidth * SIDEBAR_DEFAULT_RATIO)));
  }
  return clampSidebarColumns(totalWidth, Math.floor(totalWidth * preferredPercent / 100));
}

/** Quiet workbench: short/narrow viewports keep the composer, not a cramped rail. */
export function dashboardColumnWidth(totalWidth: number, rows: number, preferred?: number): number {
  return totalWidth < 100 || rows < 30 ? 0 : workspaceColumnWidth(totalWidth, preferred);
}

export function percentFromColumns(totalWidth: number, columns: number): number {
  if (totalWidth < 1) return Math.round(SIDEBAR_DEFAULT_RATIO * 100);
  return Math.max(1, Math.min(SIDEBAR_PERCENT_MAX, Math.round((columns / totalWidth) * 100)));
}

/** Persist a drag as the same value the Sidebar width setting understands. */
export function sidebarPercentFromColumns(totalWidth: number, columns: number): number | undefined {
  const fallback = workspaceColumnWidth(totalWidth);
  if (columns <= SIDEBAR_MIN_WIDTH && fallback > SIDEBAR_MIN_WIDTH) return SIDEBAR_PERCENT_NARROW;
  const percent = percentFromColumns(totalWidth, columns);
  // The default is capped, so compare columns rather than percents.
  if (clampSidebarColumns(totalWidth, columns) === fallback) return undefined;
  if (percent === SIDEBAR_PERCENT_MEDIUM || percent === SIDEBAR_PERCENT_WIDE) return percent;
  return percent;
}

export function mainColumnWidth(totalWidth: number, preferred?: number): number {
  return Math.max(1, totalWidth - workspaceColumnWidth(totalWidth, preferred));
}

export function sidebarWidthFromScreenX(totalWidth: number, screenX: number): number {
  return clampSidebarColumns(totalWidth, totalWidth - screenX);
}

export function sidebarHandleColumn(totalWidth: number, sidebarWidth: number): number {
  return Math.max(0, totalWidth - sidebarWidth);
}

export function isSidebarResizeHandle(event: { button: string; x: number }): boolean {
  return event.button === "left" && event.x <= SIDEBAR_HANDLE_MAX_X;
}
