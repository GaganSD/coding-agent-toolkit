import { wrapTextWithAnsi } from "@earendil-works/pi-tui";

export type SlateFeature =
  | "tool-style" | "tool-ownership" | "tool-groups" | "sidebar" | "sidebar-view" | "transcript"
  | "surface-host" | "session-notices" | "command-catalog" | "mcp-catalog" | "resource-refresh" | "dashboard" | "paste-preview" | "configuration" | "theme-fallback";
export type SlateDiagnostic = { feature: SlateFeature; state: "active" | "fallback"; detail: string };

/** Presentation diagnostics are not application/server health. Never notify or retain thrown errors here. */
export class SlateDiagnostics {
  private readonly entries = new Map<SlateFeature, SlateDiagnostic>();
  private readonly failed = new Set<SlateFeature>();

  active(feature: SlateFeature, detail: string): void {
    if (!this.failed.has(feature)) this.entries.set(feature, { feature, state: "active", detail });
  }
  fallback(feature: SlateFeature, detail: string): void {
    if (!this.failed.has(feature)) this.entries.set(feature, { feature, state: "fallback", detail });
  }
  fault(feature: SlateFeature, detail: string): void {
    this.failed.add(feature);
    this.entries.set(feature, { feature, state: "fallback", detail });
  }
  /** Synchronous optional adapters only. Quarantine failures by default; background refreshes can opt into retry. */
  attempt<T>(feature: SlateFeature, detail: string, operation: () => T, fallback: () => T, options?: { retry?: boolean }): T {
    if (this.failed.has(feature)) return fallback();
    try { return operation(); }
    catch {
      if (options?.retry) this.fallback(feature, detail);
      else this.fault(feature, detail);
      return fallback();
    }
  }
  reset(): void { this.entries.clear(); this.failed.clear(); }
  snapshot(): SlateDiagnostic[] {
    return [...this.entries.values()].map(entry => ({ ...entry })).sort((a, b) => a.feature.localeCompare(b.feature));
  }
  report(slateVersion: string, piVersion: string, surfaces: readonly string[], columns = Infinity,
    tone = (glyph: string, _active: boolean) => glyph): string {
    const entries = this.snapshot();
    const nameWidth = Math.max(0, ...entries.map(entry => entry.feature.length));
    const noteStart = nameWidth + 5; // Two spaces on either side of the glyph.
    const stacked = columns - noteStart < 12;
    const indent = " ".repeat(stacked ? Math.min(2, Math.max(0, columns - 1)) : noteStart);
    const wrap = (text: string, width = columns) => width === Infinity ? [text] : wrapTextWithAnsi(text, Math.max(1, width));
    return [
      ...wrap(`Slate ${slateVersion} · Pi ${piVersion}`),
      "Surfaces",
      ...wrap(surfaces.join(", ") || "none"),
      "",
      "Features",
      ...entries.flatMap(({ feature, state, detail }) => {
        const active = state === "active";
        const glyph = tone(active ? "●" : "○", active);
        const note = active ? detail : "fallback in use";
        const [first, ...rest] = wrap(note, columns - indent.length);
        const row = stacked ? [...wrap(feature), ...(columns > 2 ? [`${glyph} ${first}`] : [glyph, indent + first])]
          : [`${feature.padEnd(nameWidth)}  ${glyph}  ${first}`];
        if (!active) rest.push(...wrap(detail, columns - indent.length));
        return [...row, ...rest.map(line => indent + line)];
      }),
      ...(entries.length ? [] : ["None recorded"]),
    ].join("\n");
  }
}
