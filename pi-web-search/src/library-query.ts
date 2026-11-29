import { scanQueryTokens, withoutTokens, type QueryToken } from "./code-query.ts";

/** Match a whole, unquoted qualifier, leaving code literals intact. */
export function parseLibraryQuery(query: string): { query: string; library?: string } {
	const removed: QueryToken[] = [];
	let library: string | undefined;
	for (const token of scanQueryTokens(query)) {
		if (token.unterminated) continue;
		const match = /^library:(\/[\w.-]+\/[\w.-]+(?:@[\w.+-]+)?)$/iu.exec(token.text);
		if (match) {
			library ??= match[1];
			removed.push(token);
		}
	}
	return library ? { query: withoutTokens(query, removed), library } : { query };
}
