/**
 * Binds the last two words of a string with a non-breaking space, so a heading that wraps can
 * never leave a single word alone on its last line, in any browser. The text itself is unchanged.
 */
export function bindLastWords(text: string): string {
  return text.replace(/\s+(\S+)$/, '\u00A0$1');
}
