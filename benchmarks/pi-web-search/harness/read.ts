const challenge = /(?:\bjust a moment\b|\bchecking your browser\b|\benable javascript and cookies\b|\bverify (?:that )?you are (?:a )?human\b|\battention required!?\s*\|\s*cloudflare\b|\baccess denied\b|\brequest (?:blocked|unsuccessful)\b|\bunusual traffic\b|\bcaptcha\b|\bcf-chl\b|\bchallenge-platform\b|\bddos protection\b|\bpardon our interruption\b)/iu;

export function readablePage(text: string): boolean {
	const value = text.trim();
	// Challenge pages are short; long pages can mention these words legitimately.
	return value.length >= 500 && !(value.length < 3_000 && challenge.test(value));
}
