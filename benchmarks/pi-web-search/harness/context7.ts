import { existsSync, readFileSync } from "node:fs";
import { approvedInput, type Provenance } from "./provenance.ts";

export interface Context7Label {
	phrasing: string;
	context7_id: string | null;
	alias_ids: string[];
}

interface Context7Output {
	warnings?: unknown[];
}

const LIBRARY_ID = /\/[\w.-]+\/[\w.-]+(?:@[\w.+-]+)?/gu;

export function readContext7Labels(path: string, provenance: Provenance): Context7Label[] {
	if (!existsSync(path)) throw new Error("Owner input missing: " + path);
	let value: unknown;
	try { value = JSON.parse(readFileSync(approvedInput(path, provenance), "utf8")); }
	catch { throw new Error("Malformed Context7 label JSON"); }
	if (!Array.isArray(value) || value.length === 0) throw new Error("Context7 labels must be a non-empty JSON array");
	const seen = new Set<string>();
	return value.map((item, index) => {
		const row = item as Partial<Context7Label> | null;
		if (!row || typeof row !== "object" || typeof row.phrasing !== "string" || !row.phrasing.trim() ||
			(row.context7_id !== null && (typeof row.context7_id !== "string" || !row.context7_id.trim()))) {
			throw new Error("Invalid Context7 label on row " + (index + 1));
		}
		if (row.alias_ids !== undefined && (!Array.isArray(row.alias_ids) ||
			row.alias_ids.some((id) => typeof id !== "string" || !id.trim()))) {
			throw new Error("Invalid Context7 aliases on row " + (index + 1));
		}
		if (seen.has(row.phrasing)) throw new Error("Duplicate Context7 phrasing: " + row.phrasing);
		seen.add(row.phrasing);
		return { phrasing: row.phrasing, context7_id: row.context7_id, alias_ids: row.alias_ids ?? [] };
	});
}

export function normalizeLibraryId(value: string): string | undefined {
	let text = value.trim();
	if (/^https?:\/\//iu.test(text)) {
		try {
			const url = new URL(text);
			if (!/(?:^|\.)context7\.com$/iu.test(url.hostname)) return undefined;
			text = url.pathname;
		} catch { return undefined; }
	}
	text = text.replace(/[?#].*$/u, "").replace(/^\/+|\/+$/gu, "").replace(/[.,;:]+$/u, "");
	return text ? "/" + text.toLowerCase() : undefined;
}

/** Context7 names the library it used, then up to two alternatives: "Context7 used /a. Other matches: /b, /c." */
export function context7Libraries(result: unknown): string[] {
	const output = result as { details?: Context7Output; structuredContent?: Context7Output } | undefined;
	const warnings = [...output?.details?.warnings ?? [], ...output?.structuredContent?.warnings ?? []];
	const warning = warnings.find((item): item is string => typeof item === "string" && item.startsWith("Context7 used "));
	const seen = new Set<string>();
	for (const value of warning?.match(LIBRARY_ID) ?? []) {
		const id = normalizeLibraryId(value);
		if (id) seen.add(id);
	}
	return [...seen];
}

export function scoreContext7(libraries: string[], label: Context7Label) {
	const expected = new Set([label.context7_id, ...label.alias_ids].flatMap((id) => {
		if (typeof id !== "string") return [];
		const normalized = normalizeLibraryId(id);
		return normalized ? [normalized] : [];
	}));
	return {
		rank1: libraries.length > 0 && expected.has(libraries[0]),
		top3: libraries.slice(0, 3).some((id) => expected.has(id)),
	};
}
