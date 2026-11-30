import { plain } from "./ui.ts";

/** Bounded, terminal-safe summary; original content remains in the SDK transcript. */
export function formatMessage(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
  const row = message as { role?: string; content?: unknown };
  const labels: Record<string, string> = { user: "you", assistant: "sub-agent", toolResult: "out" };
  const label = typeof row.role === "string" ? labels[row.role] : undefined;
  if (!label) return undefined;
  const blocks = Array.isArray(row.content) ? row.content : [{ type: "text", text: row.content }];
  const parts: string[] = [];
  let length = 0;
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const item = block as { type?: string; text?: string; name?: string };
    let value = "";
    if (item.type === "text" && typeof item.text === "string") value = item.text;
    else if (item.type === "toolCall" && typeof item.name === "string") value = `tool ${item.name}`;
    if (!value) continue;
    const text = plain(value.slice(0, 4096), 512).replace(/\s+/g, " ").trim();
    if (text) { parts.push(text); length += text.length; }
    if (length >= 512) break;
  }
  return parts.length ? plain(`${label.padEnd(5)} ${parts.join(" · ")}`, 512) : undefined;
}
