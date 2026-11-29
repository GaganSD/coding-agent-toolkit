export interface ParsedCodeQuery {
	/** The literal code pattern, with supported qualifiers removed. */
	literal: string;
	repo?: string;
	languages: string[];
}

const QUALIFIER = /^(repo|language):(.*)$/i;

export interface QueryToken { text: string; start: number; end: number; unterminated: boolean }

/** Quote-aware tokenizer shared by code and library qualifiers. */
export function scanQueryTokens(query: string): QueryToken[] {
	const tokens: QueryToken[] = [];
	let start = 0;
	while (start < query.length) {
		while (start < query.length && /\s/u.test(query[start])) start++;
		if (start >= query.length) break;
		let end = start;
		let quote: string | undefined;
		while (end < query.length) {
			const char = query[end];
			if (quote) {
				if (char === quote) quote = undefined;
				end++;
				continue;
			}
			if ((char === '"' || char === "'" || char === "`") && (end === start || query[end - 1] === ":")) {
				quote = char;
				end++;
				continue;
			}
			if (/\s/u.test(char)) break;
			end++;
		}
		tokens.push({ text: query.slice(start, end), start, end, unterminated: quote !== undefined });
		start = end;
	}
	return tokens;
}

/** Remove matched tokens without normalizing the text around them. */
export function withoutTokens(query: string, tokens: readonly QueryToken[]): string {
	let result = "";
	let cursor = 0;
	for (const token of tokens) {
		let start = token.start;
		let end = token.end;
		while (end < query.length && /\s/u.test(query[end])) end++;
		if (end === token.end) {
			while (start > cursor && /\s/u.test(query[start - 1])) start--;
		}
		result += query.slice(cursor, start);
		cursor = end;
	}
	return (result + query.slice(cursor)).trim();
}

/**
 * Splits GitHub-style `repo:`/`language:` qualifiers out of a code query.
 *
 * grep.app treats `query` as a literal code pattern, so a qualifier left in it
 * becomes part of the searched text. Tokenization respects quotes, so a code
 * literal such as `"repo:x"` is never mistaken for a filter.
 */
export function parseCodeQuery(query: string): ParsedCodeQuery {
	let repo: string | undefined;
	const languages: string[] = [];
	const removed: QueryToken[] = [];
	for (const token of scanQueryTokens(query)) {
		if (token.unterminated) continue;
		const match = QUALIFIER.exec(token.text);
		if (!match) continue;
		const value = unquote(match[2]);
		if (value.length === 0) continue;
		removed.push(token);
		if (match[1].toLowerCase() === "repo") repo ??= value;
		else if (!languages.includes(value)) languages.push(value);
	}
	// A query made only of qualifiers has no literal pattern; keep the original
	// text so an empty required `query` is never sent upstream.
	const literal = removed.length > 0 ? withoutTokens(query, removed) : query.trim();
	return { literal: literal || query.trim(), repo, languages };
}

/** Strips one matching pair of surrounding quotes, if present. */
function unquote(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length >= 2) {
		const first = trimmed[0];
		if (
			(first === '"' || first === "'" || first === "`") &&
			trimmed.endsWith(first)
		) {
			return trimmed.slice(1, -1);
		}
	}
	return trimmed;
}
