export const quoteIdent = (name: string): string =>
  `"${name.replaceAll('"', '""')}"`;

/**
 * Lowercases only ASCII letters, matching how SQLite compares identifiers.
 * `toLowerCase()` also folds non-ASCII letters, merging names SQLite keeps distinct ("Ä" vs "ä").
 */
export const asciiLower = (name: string): string =>
  name.replaceAll(/[A-Z]/gu, (ch) => ch.toLowerCase());
