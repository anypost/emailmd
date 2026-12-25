/**
 * Finds template tags (`{{ x }}`, `{% x %}`, `*|X|*`, …) in text.
 *
 * This is a scanner rather than a regular expression because a lazy
 * `\{\{[\s\S]*?\}\}` searches to the end of the text for every opener that is
 * never closed, so a long run of `{{` takes quadratic time. The scanner
 * remembers where each closing delimiter was last found, so the text is read
 * once however many openers it holds.
 */

/** An opening delimiter and the closing one that ends it. */
export type TagSyntax = readonly [open: string, close: string];

// Mailchimp's `*|TAG|*` is always recognized. It starts with an uppercase letter
// or underscore and holds no pipe or newline, so it can't be a plain pair above.
const MAILCHIMP_TAG_RE = /\*\|[A-Z_][^|\n]*\|\*/y;

export interface TagScanner {
  /** Replace every tag, and optionally the text between tags. */
  replace(text: string, onTag: (tag: string) => string, onText?: (text: string) => string): string;
}

/**
 * Build a scanner for the given syntaxes plus Mailchimp's. A tag ends at the
 * first closing delimiter after its opener. Where several openers match at one
 * position the first listed that closes wins, so list `{{{` before `{{`.
 */
export function createTagScanner(syntaxes: readonly TagSyntax[]): TagScanner {
  const openers = [...syntaxes.map(([open]) => open), '*|']
    .map((open) => open.replace(/[{}$|*[\]]/g, '\\$&'))
    .join('|');

  return {
    replace(text, onTag, onText = (between) => between) {
      const openRe = new RegExp(openers, 'g');
      // Per closing delimiter: its first position at or after the last place we
      // looked from, or Infinity when there are none left. Scanning only moves
      // forward, so a remembered position still ahead is still the first.
      const nextClose = new Map<string, number>();
      const findClose = (close: string, from: number): number => {
        const known = nextClose.get(close);
        if (known !== undefined && known >= from) return known;
        const found = text.indexOf(close, from);
        const position = found === -1 ? Infinity : found;
        nextClose.set(close, position);
        return position;
      };
      const tagEnd = (start: number): number => {
        for (const [open, close] of syntaxes) {
          if (!text.startsWith(open, start)) continue;
          const position = findClose(close, start + open.length);
          if (position !== Infinity) return position + close.length;
        }
        MAILCHIMP_TAG_RE.lastIndex = start;
        return MAILCHIMP_TAG_RE.test(text) ? MAILCHIMP_TAG_RE.lastIndex : -1;
      };

      let out = '';
      let copied = 0;
      let opener: RegExpExecArray | null;
      while ((opener = openRe.exec(text)) !== null) {
        const end = tagEnd(opener.index);
        if (end === -1) {
          openRe.lastIndex = opener.index + 1;
          continue;
        }
        out += onText(text.slice(copied, opener.index)) + onTag(text.slice(opener.index, end));
        copied = end;
        openRe.lastIndex = end;
      }
      return out + onText(text.slice(copied));
    },
  };
}
