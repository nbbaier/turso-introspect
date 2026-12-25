export function quoteIdent(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Lowercases only ASCII letters, matching how SQLite compares identifiers.
 * `toLowerCase()` also folds non-ASCII letters, merging names SQLite keeps distinct ("Ä" vs "ä").
 */
export function asciiLower(name: string): string {
	return name.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}
