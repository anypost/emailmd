/**
 * Linear-time searches over HTML that may be malformed.
 *
 * Raw HTML passes through by default, so the text these run on can hold any
 * number of tags that are never closed. A regular expression such as
 * `<h1[^>]*>([\s\S]*?)<\/h1>` rereads the rest of the text for each of them,
 * which takes quadratic time. These helpers find the same matches, but remember
 * where the next delimiter is, or that there is none, instead of looking again.
 */

/** Finds the first match at or after a position. Cheap when positions only move forward. */
export function forwardFinder(text: string, pattern: RegExp): (from: number) => RegExpExecArray | null {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  let searchedFrom = -1;
  let found: RegExpExecArray | null = null;
  return (from) => {
    const reusable = searchedFrom !== -1 && from >= searchedFrom && (found === null || found.index >= from);
    if (!reusable) {
      re.lastIndex = from;
      found = re.exec(text);
      searchedFrom = from;
    }
    return found;
  };
}

/** The part of the text that can hold a complete tag: everything through the last `>`. */
export function throughLastTag(html: string): string {
  return html.slice(0, html.lastIndexOf('>') + 1);
}

/** `String.prototype.replace` for a pattern whose every match ends in `>`. */
export function replaceTags(html: string, pattern: RegExp, replacer: string | ((...args: string[]) => string)): string {
  const head = throughLastTag(html);
  return head.replace(pattern, replacer as (...args: string[]) => string) + html.slice(head.length);
}

/** Remove every tag, or put `replacement` in its place. */
export function stripTags(html: string, replacement = ''): string {
  return replaceTags(html, /<[^>]*>/g, replacement);
}

export interface ElementMatch {
  index: number;
  end: number;
  /** What follows the matched opener, up to its `>`. */
  attrs: string;
  /** Everything up to the first closing tag. */
  inner: string;
}

export interface ElementPattern {
  /** The start of the opening tag, without its `>`: `/<h[1-6]/i`. */
  open: RegExp;
  close: RegExp;
  /** Skip an element whose content spans lines, as `.` does. */
  singleLine?: boolean;
}

/**
 * Each element from its opening tag to the first closing tag after it, in
 * order: the matches of `OPEN([^>]*)>([\s\S]*?)CLOSE`.
 */
export function* findElements(html: string, { open, close, singleLine }: ElementPattern): Generator<ElementMatch> {
  const nextOpen = forwardFinder(html, open);
  const nextClose = forwardFinder(html, close);
  const nextTagEnd = forwardFinder(html, />/);
  const nextBreak = forwardFinder(html, /[\n\r\u2028\u2029]/);
  let from = 0;
  for (;;) {
    const opener = nextOpen(from);
    if (!opener) return;
    const attrsStart = opener.index + opener[0].length;
    const tagEnd = nextTagEnd(attrsStart);
    const closer = tagEnd && nextClose(tagEnd.index + 1);
    // Nothing ends this element, so nothing ends a later one either.
    if (!tagEnd || !closer) return;
    const innerStart = tagEnd.index + 1;
    if (singleLine && (nextBreak(innerStart)?.index ?? Infinity) < closer.index) {
      from = opener.index + 1;
      continue;
    }
    from = closer.index + closer[0].length;
    yield {
      index: opener.index,
      end: from,
      attrs: html.slice(attrsStart, tagEnd.index),
      inner: html.slice(innerStart, closer.index),
    };
  }
}

/** Replace each element {@link findElements} finds. */
export function replaceElements(
  html: string,
  pattern: ElementPattern,
  replacer: (inner: string, element: ElementMatch) => string,
): string {
  let out = '';
  let copied = 0;
  for (const element of findElements(html, pattern)) {
    out += html.slice(copied, element.index) + replacer(element.inner, element);
    copied = element.end;
  }
  return out + html.slice(copied);
}

/** The first element, or `null`. */
export function firstElement(html: string, pattern: ElementPattern): ElementMatch | null {
  for (const element of findElements(html, pattern)) return element;
  return null;
}

/**
 * Each element with one of the given names, in order, from its opening tag to
 * the first closing tag of the same name: the matches of
 * `<(name|name)([^>]*)>([\s\S]*?)<\/\1>`.
 */
export function* findNamedElements(
  html: string,
  names: string[],
  flags = '',
): Generator<ElementMatch & { name: string }> {
  const nextTagEnd = forwardFinder(html, />/);
  let searches = names.map((name) => ({
    name,
    nextOpen: forwardFinder(html, new RegExp(`<${name}`, flags)),
    nextClose: forwardFinder(html, new RegExp(`</${name}>`, flags)),
  }));
  let from = 0;
  for (;;) {
    let first: { search: (typeof searches)[number]; open: RegExpExecArray } | null = null;
    for (const search of searches) {
      const open = search.nextOpen(from);
      if (open && (!first || open.index < first.open.index)) first = { search, open };
    }
    if (!first) return;
    const { search, open } = first;
    const attrsStart = open.index + open[0].length;
    const tagEnd = nextTagEnd(attrsStart);
    if (!tagEnd) return;
    const closer = search.nextClose(tagEnd.index + 1);
    if (!closer) {
      // Nothing closes this name from here on. The others may still be closed.
      searches = searches.filter((s) => s !== search);
      continue;
    }
    from = closer.index + closer[0].length;
    yield {
      name: search.name,
      index: open.index,
      end: from,
      attrs: html.slice(attrsStart, tagEnd.index),
      inner: html.slice(tagEnd.index + 1, closer.index),
    };
  }
}

/** The first list in the content, `<ul>` or `<ol>`. */
export function firstList(html: string): (ElementMatch & { name: string }) | null {
  for (const list of findNamedElements(html, ['ul', 'ol'])) return list;
  return null;
}

/** Each `<li>` of a list's content, to the first `</li>`. */
export function listItems(html: string): Generator<ElementMatch> {
  return findElements(html, { open: /<li/, close: /<\/li>/ });
}

/**
 * Finds the closing tag that balances an opening one, counting nested elements
 * of the same name. The text is read once, however many elements are looked up.
 */
export class TagPairs {
  private readonly html: string;
  private readonly tagsByName = new Map<string, Array<{ index: number; closing: boolean }>>();
  private readonly pairsByName = new Map<string, { at: number[]; closeOf: number[] }>();

  constructor(html: string) {
    this.html = html;
    for (const match of html.matchAll(/<(?:\/([a-z][a-z0-9]*)>|([a-z][a-z0-9]*)\b)/gi)) {
      const name = (match[1] ?? match[2]).toLowerCase();
      const tag = { index: match.index!, closing: match[1] !== undefined };
      const tags = this.tagsByName.get(name);
      if (tags) tags.push(tag);
      else this.tagsByName.set(name, [tag]);
    }
  }

  /** Where the element whose content starts at `contentStart` is closed, or -1. */
  closeOf(name: string, contentStart: number): number {
    const { at, closeOf } = this.pairs(name.toLowerCase());
    let low = 0;
    let high = at.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (at[mid] < contentStart) low = mid + 1;
      else high = mid;
    }
    const close = low < at.length ? closeOf[low] : -1;
    return close === -1 ? -1 : at[close];
  }

  private pairs(name: string): { at: number[]; closeOf: number[] } {
    const known = this.pairsByName.get(name);
    if (known) return known;

    // A tag inside another tag's attributes is not a tag, so skip to each one's end.
    const at: number[] = [];
    const closing: boolean[] = [];
    let from = 0;
    for (const tag of this.tagsByName.get(name) ?? []) {
      if (tag.index < from) continue;
      if (!tag.closing) {
        const end = this.html.indexOf('>', tag.index);
        if (end === -1) break;
        from = end + 1;
      }
      at.push(tag.index);
      closing.push(tag.closing);
    }

    // closeOf[i]: the tag that closes an element whose content starts at tag i.
    // If tag i opens a nested element, look again from after that one's close.
    const closeOf: number[] = new Array(at.length);
    for (let i = at.length - 1; i >= 0; i--) {
      if (closing[i]) {
        closeOf[i] = i;
        continue;
      }
      const nested = i + 1 < at.length ? closeOf[i + 1] : -1;
      closeOf[i] = nested === -1 || nested + 1 >= at.length ? -1 : closeOf[nested + 1];
    }
    const pairs = { at, closeOf };
    this.pairsByName.set(name, pairs);
    return pairs;
  }
}
