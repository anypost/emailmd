import { decodeHTMLStrict } from 'entities';
import {
  MARKER_CALLOUT_CLOSE,
  MARKER_CENTERED_CLOSE,
  MARKER_HIGHLIGHT_CLOSE,
  MARKER_HEADER_CLOSE,
  MARKER_FOOTER_CLOSE,
  MARKER_HERO_CLOSE,
  EMPTY_TABLE_HEADER_RE,
} from './constants.js';
import { findElements, replaceElements, replaceTags, stripTags, TagPairs, throughLastTag } from './html-scan.js';
import { createTagScanner } from './template-tags.js';
import { parseChart, resolveChartMax } from './chart.js';
import { barPercent, parseNumber, TREND_ARROWS } from './bar.js';
import { parseProgress, type ProgressData } from './progress.js';
import { parseSparkline } from './sparkline.js';
import { parseStats } from './stats.js';
import { parseBreakdown } from './breakdown.js';
import { parseSteps, type StepState } from './steps.js';
import { parseRating, ratingIcons, RATING_ICONS } from './rating.js';

/**
 * Convert rendered HTML (with directive markers) into a plain text email body.
 * Used for the text/plain MIME part.
 */
export function toPlainText(html: string): string {
  let text = stripHidden(html);

  // Strip directive markers (parameterized directives use regex to handle optional attrs)
  text = text.replace(/<!--EMAILMD:CALLOUT_OPEN(?:\s+[\w-]+="[^"]*")*-->/g, '');
  text = text.replace(new RegExp(escapeRegExp(MARKER_CALLOUT_CLOSE), 'g'), '');
  text = text.replace(/<!--EMAILMD:CENTERED_OPEN(?:\s+[\w-]+="[^"]*")*-->/g, '');
  text = text.replace(new RegExp(escapeRegExp(MARKER_CENTERED_CLOSE), 'g'), '');
  text = text.replace(/<!--EMAILMD:HIGHLIGHT_OPEN(?:\s+[\w-]+="[^"]*")*-->/g, '');
  text = text.replace(new RegExp(escapeRegExp(MARKER_HIGHLIGHT_CLOSE), 'g'), '');
  text = text.replace(/<!--EMAILMD:HEADER_OPEN(?:\s+[\w-]+="[^"]*")*-->/g, '');
  text = text.replace(new RegExp(escapeRegExp(MARKER_HEADER_CLOSE), 'g'), '');
  text = text.replace(/<!--EMAILMD:FOOTER_OPEN(?:\s+[\w-]+="[^"]*")*-->/g, '');
  text = text.replace(new RegExp(escapeRegExp(MARKER_FOOTER_CLOSE), 'g'), '');
  text = text.replace(/<!--EMAILMD:HERO_OPEN(?:\s+[\w-]+="[^"]*")*-->/g, '');
  text = text.replace(new RegExp(escapeRegExp(MARKER_HERO_CLOSE), 'g'), '');
  // Columns flatten to sequential content (covers COLUMNS_ and COLUMN_ markers)
  text = text.replace(/<!--EMAILMD:COLUMNS?_(?:OPEN|CLOSE)(?:\s+[\w-]+="[^"]*")*-->/g, '');
  // Spacers are purely visual
  text = text.replace(/<!--EMAILMD:SPACER(?:\s+[\w-]+="[^"]*")*-->/g, '');
  // Styled dividers read as a rule, same as ---
  text = text.replace(/<!--EMAILMD:DIVIDER(?:\s+[\w-]+="[^"]*")*-->/g, '\n---\n');
  // Social blocks flatten to their links
  text = text.replace(/<!--EMAILMD:SOCIAL_(?:OPEN|CLOSE)(?:\s+[\w-]+="[^"]*")*-->/g, '');

  // Raw HTML blocks are converted like any other HTML once their markers go.
  // Their source indentation is markup layout, not text, so it is dropped
  // rather than left to indent the lines it ends up on.
  text = text.replace(
    /<!--EMAILMD:RAW_OPEN(?:\s+[\w-]+="[^"]*")*-->([\s\S]*?)<!--EMAILMD:RAW_CLOSE-->/g,
    (_, inner: string) => inner.replace(/^[ \t]+/gm, ''),
  );

  // Accordions flatten to sequential headings + content
  text = text.replace(/<!--EMAILMD:ACCORDION_(?:OPEN|CLOSE)(?:\s+[\w-]+="[^"]*")*-->/g, '');

  // Charts become ASCII bars, before the generic list conversion claims them
  text = text.replace(
    /<!--EMAILMD:CHART_OPEN((?:\s+[\w-]+="[^"]*")*)-->([\s\S]*?)<!--EMAILMD:CHART_CLOSE-->/g,
    (_, attrString: string, inner: string) => chartToText(inner, attrString),
  );

  // Progress bars draw the same meter in ASCII
  text = text.replace(
    /<!--EMAILMD:PROGRESS_OPEN((?:\s+[\w-]+="[^"]*")*)-->([\s\S]*?)<!--EMAILMD:PROGRESS_CLOSE-->/g,
    (_, attrString: string, inner: string) => progressToText(inner, attrString),
  );

  // Sparklines keep their shape as block characters; `trend` blocks share the
  // marker and come through as their readout alone.
  text = text.replace(
    /<!--EMAILMD:SPARKLINE_OPEN((?:\s+[\w-]+="[^"]*")*)-->([\s\S]*?)<!--EMAILMD:SPARKLINE_CLOSE-->/g,
    (_, attrString: string, inner: string) => sparklineToText(inner, attrString),
  );

  // Stat tiles flatten to aligned columns, before the generic list conversion
  // claims their list
  text = text.replace(
    /<!--EMAILMD:STATS_OPEN((?:\s+[\w-]+="[^"]*")*)-->([\s\S]*?)<!--EMAILMD:STATS_CLOSE-->/g,
    (_, attrString: string, inner: string) => statsToText(inner, attrString),
  );

  // Breakdowns flatten to aligned columns, before the generic list conversion
  // claims their list
  text = text.replace(
    /<!--EMAILMD:BREAKDOWN_OPEN((?:\s+[\w-]+="[^"]*")*)-->([\s\S]*?)<!--EMAILMD:BREAKDOWN_CLOSE-->/g,
    (_, attrString: string, inner: string) => breakdownToText(inner, attrString),
  );

  // Steps become an indented outline, before the generic list conversion
  // claims their list
  text = text.replace(
    /<!--EMAILMD:STEPS_OPEN((?:\s+[\w-]+="[^"]*")*)-->([\s\S]*?)<!--EMAILMD:STEPS_CLOSE-->/g,
    (_, attrString: string, inner: string) => stepsToText(inner, attrString),
  );

  // Ratings keep their glyphs, which are the same characters the HTML draws
  text = text.replace(
    /<!--EMAILMD:RATING_OPEN((?:\s+[\w-]+="[^"]*")*)-->([\s\S]*?)<!--EMAILMD:RATING_CLOSE-->/g,
    (_, attrString: string, inner: string) => ratingToText(inner, attrString),
  );

  // Convert buttons: <p><a href="url" button="">Text</a></p> → Text: url
  // Handles both single and multiple buttons in one paragraph
  text = text.replace(/<p>\s*((?:<a\s+(?!\s)[^>]*>[^<]*<\/a>\s*)+)<\/p>/g, (match, inner) => {
    const linkRe = /<a\s+([^>]*?)>([^<]*)<\/a>/g;
    let linkMatch;
    const results: string[] = [];
    let allButtons = true;
    while ((linkMatch = linkRe.exec(inner)) !== null) {
      if (!/\bbutton\b/.test(linkMatch[1])) {
        allButtons = false;
        break;
      }
      const hrefMatch = linkMatch[1].match(/href="([^"]*)"/);
      const url = hrefMatch ? hrefMatch[1] : '';
      results.push(`${linkMatch[2]}: ${url}`);
    }
    if (!allButtons || results.length === 0) return match;
    return results.join('\n') + '\n';
  });

  // Convert headings to UPPERCASE (preserving template token case). Entities
  // are decoded first so their names are not uppercased out of recognition,
  // then the markup characters are escaped again for the final strip and decode.
  text = replaceElements(text, { open: /<h[1-6]/i, close: /<\/h[1-6]>/i, singleLine: true }, (content) => {
    const upper = toUpperCasePreserveTokens(decodeEntities(stripTags(content)));
    return `\n${escapeMarkup(upper)}\n`;
  });

  // Convert images to [Image: alt], with the caption (if any) on the next line.
  // A linked image can carry its caption on the link instead; it goes after
  // the link's URL, the same place it sits under the image in the HTML.
  text = replaceLinks(
    text,
    /<a\s+(?!\s)([^>]*)>\s*<img\s+(?!\s)([^>]*)>\s*<\/a>/iy,
    ([match, linkAttrs, imgAttrs]) => {
      const caption = /caption="([^"]*)"/i.exec(linkAttrs)?.[1];
      const href = /href="([^"]*)"/i.exec(linkAttrs)?.[1];
      if (!caption || /caption="/i.test(imgAttrs) || href === undefined) return match;
      const label = imageLabel(imgAttrs);
      return label ? `${linkToText(href, label)}\n${caption}` : `${caption} (${href})`;
    },
  );
  text = replaceTags(text, /<img\s+(?!\s)([^>]*)>/gi, (_, attrString: string) => {
    const label = imageLabel(attrString);
    const caption = /caption="([^"]*)"/i.exec(attrString)?.[1];
    if (!caption) return label;
    return label ? `${label}\n${caption}` : caption;
  });

  // Convert links: <a href="url">text</a> → text (url)
  text = linksToText(text);

  // Convert definition lists: <dl><dt>term</dt><dd>definition</dd></dl>
  text = replaceElements(text, { open: /<dl(?=>)/i, close: /<\/dl>/i }, (inner) => {
    let result = inner;
    result = replaceElements(result, { open: /<dt/i, close: /<\/dt>/i }, (term) => `\n${stripTags(term).trim()}\n`);
    result = replaceElements(result, { open: /<dd/i, close: /<\/dd>/i }, (def) => `  ${stripTags(def).trim()}\n`);
    return result;
  });

  // Convert lists (handles nesting, mixed types, indentation)
  text = processListsInText(text, 0);

  // Convert <br> and <hr>
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<hr\s*\/?>/gi, '\n---\n');

  // Convert blockquotes (inside-out to handle nesting)
  text = convertBlockquotes(text);

  // Convert code blocks: <pre><code>...</code></pre> → indented content
  text = replaceElements(text, { open: /<pre><code/i, close: /<\/code><\/pre>/i }, (content) => {
    const lines = content.split('\n');
    if (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    return '\n' + lines.map((l: string) => `    ${l}`).join('\n') + '\n';
  });

  // Convert inline code: <code>text</code> → `text`
  text = replaceElements(text, { open: /<code/i, close: /<\/code>/i, singleLine: true }, (content) => {
    return '`' + content + '`';
  });

  // Convert tables to aligned text
  text = convertTables(text);

  // Raw HTML layout tables and blocks: cells in a row read across with a
  // space, and each row or block ends its line, so stripping the tags does
  // not run one cell's text into the next.
  text = text.replace(/<\/t[dh]>\s*(?=<t[dh][\s>])/gi, ' ');
  text = text.replace(/<\/(?:tr|table|div)>/gi, '\n');

  // Convert paragraphs to double newlines
  text = text.replace(/<\/p>/gi, '\n\n');
  text = replaceTags(text, /<p[^>]*>/gi, '');

  // Strip all remaining HTML tags
  text = stripTags(text);

  // Convert task list checkboxes to text markers
  text = text.replace(/\u2610/g, '[ ]');
  text = text.replace(/\u2611/g, '[x]');

  // Decode common HTML entities
  text = decodeEntities(text);

  // Clean up whitespace: empty out whitespace-only lines, collapse multiple
  // blank lines, trim
  text = text.replace(/^[ \t]+$/gm, '');
  text = text.replace(/\n{3,}/g, '\n\n');
  text = text.trim();

  return text;
}

/**
 * Replace matches of a sticky pattern that starts with an `<a>` tag. Openers
 * that run into the same `>` are followed by the same text, so when one fails
 * the search resumes after that tag.
 */
function replaceLinks(html: string, pattern: RegExp, replacer: (match: RegExpExecArray) => string): string {
  const openRe = /<a\s/gi;
  let out = '';
  let copied = 0;
  let open: RegExpExecArray | null;
  while ((open = openRe.exec(html)) !== null) {
    const tagEnd = html.indexOf('>', open.index);
    if (tagEnd === -1) break;
    pattern.lastIndex = open.index;
    const match = pattern.exec(html);
    if (!match) {
      openRe.lastIndex = tagEnd + 1;
      continue;
    }
    out += html.slice(copied, match.index) + replacer(match);
    copied = match.index + match[0].length;
    openRe.lastIndex = copied;
  }
  return out + html.slice(copied);
}

/**
 * Spell out each `<a … href="url" …>label</a>` with a plain-text label: the
 * matches of `<a\s+[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>`.
 */
function linksToText(html: string): string {
  const openRe = /<a\s/gi;
  let out = '';
  let copied = 0;
  let open: RegExpExecArray | null;
  while ((open = openRe.exec(html)) !== null) {
    const start = open.index;
    const attrsStart = start + open[0].length;
    const tagEnd = html.indexOf('>', attrsStart);
    if (tagEnd === -1) break;
    openRe.lastIndex = tagEnd + 1;

    // The last href wins. Its value may hold a `>`, which moves the end of the
    // tag; every href before it is closed inside the tag, so one more is enough.
    const hrefs = [...html.slice(attrsStart, tagEnd).matchAll(/href="/gi)].slice(-2).reverse();
    for (const href of hrefs) {
      const urlStart = attrsStart + href.index! + href[0].length;
      const urlEnd = html.indexOf('"', urlStart);
      const end = urlEnd === -1 ? -1 : html.indexOf('>', urlEnd);
      if (end === -1) continue;
      const labelEnd = html.indexOf('<', end);
      if (labelEnd === -1 || html.slice(labelEnd, labelEnd + 4).toLowerCase() !== '</a>') continue;
      out += html.slice(copied, start) + linkToText(html.slice(urlStart, urlEnd), html.slice(end + 1, labelEnd));
      copied = labelEnd + 4;
      openRe.lastIndex = copied;
      break;
    }
  }
  return out + html.slice(copied);
}

/** Quotes and lists nested deeper than this are flattened, so the indentation can't outgrow the text. */
const MAX_NESTING = 100;

/**
 * Prefix each line of a blockquote with `>`, once per level of nesting. A quote
 * with no closing tag, or a closing tag with no quote, is left for the final
 * tag strip.
 */
function convertBlockquotes(html: string): string {
  // Each open quote's own tag, and its content so far.
  const quotes: Array<{ tag: string; content: string }> = [];
  let out = '';
  const append = (text: string) => {
    if (quotes.length > 0) quotes[quotes.length - 1].content += text;
    else out += text;
  };

  const head = throughLastTag(html);
  let copied = 0;
  for (const match of head.matchAll(/<blockquote[^>]*>|<\/blockquote>/gi)) {
    append(head.slice(copied, match.index));
    copied = match.index! + match[0].length;
    if (match[0][1] !== '/') {
      quotes.push({ tag: match[0], content: '' });
      continue;
    }
    const quote = quotes.pop();
    if (!quote) {
      append(match[0]);
    } else if (quotes.length >= MAX_NESTING) {
      append(quote.content);
    } else {
      const lines = stripTags(quote.content).trim().split('\n');
      append(lines.map((line) => `> ${line.trim()}`).join('\n') + '\n');
    }
  }
  append(html.slice(copied));
  return out + quotes.map(({ tag, content }) => tag + content).join('');
}

/** A link as text: its label, with the URL after it unless the two are the same. */
function linkToText(url: string, label: string): string {
  if (label.trim() === url.trim()) return url;
  if (url.startsWith('mailto:') && label.trim() === url.slice(7).trim()) return label.trim();
  return `${label} (${url})`;
}

/** `[Image: alt]` for an image's attributes, or nothing if it has no alt. */
function imageLabel(attrString: string): string {
  const alt = /alt="([^"]*)"/i.exec(attrString)?.[1] ?? '';
  return alt ? `[Image: ${alt}]` : '';
}

/**
 * Decode every HTML entity — named, decimal and hex — in one pass, so raw HTML
 * passed through from the markdown reads correctly and `&amp;lt;` stays `&lt;`.
 * Strict mode leaves a bare `&name` without its semicolon alone, as in a URL's
 * `?a=1&copy=2`.
 */
function decodeEntities(text: string): string {
  return decodeHTMLStrict(text).replace(/\u00a0/g, ' ');
}

/** Escape the characters the tag strip would misread, for the final decode to restore. */
function escapeMarkup(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Tags that have no closing tag, so a hidden one is removed on its own. */
const VOID_TAGS = new Set(['area', 'br', 'hr', 'img', 'input', 'source', 'wbr']);

/**
 * Drop elements hidden with an inline `display: none` — alternate layouts a
 * media query swaps in, or Outlook-only copies — so the text part carries each
 * piece of content once, as a reader of the default view would see it.
 */
export function stripHidden(html: string): string {
  // Where each hiding `style="…"` starts, and where the tag holding it ends.
  const hiding: Array<{ index: number; tagEnd: number }> = [];
  for (const match of html.matchAll(/\bstyle="/gi)) {
    const valueStart = match.index! + match[0].length;
    const valueEnd = html.indexOf('"', valueStart);
    if (valueEnd === -1) break;
    if (!/\bdisplay\s*:\s*none\b/i.test(html.slice(valueStart, valueEnd))) continue;
    const tagEnd = html.indexOf('>', valueEnd);
    if (tagEnd === -1) break;
    hiding.push({ index: match.index!, tagEnd });
  }
  if (hiding.length === 0) return html;

  const openRe = /<([a-z][a-z0-9]*)\b/gi;
  const pairs = new TagPairs(html);
  let result = '';
  let copied = 0;
  let next = 0;
  let open: RegExpExecArray | null;
  while (next < hiding.length && (open = openRe.exec(html)) !== null) {
    while (next < hiding.length && hiding[next].index < openRe.lastIndex) next++;
    const firstTagEnd = html.indexOf('>', openRe.lastIndex);
    if (firstTagEnd === -1) break;
    // The last hiding style in the tag, should it somehow have several.
    let style: { index: number; tagEnd: number } | undefined;
    for (let i = next; i < hiding.length && hiding[i].index < firstTagEnd; i++) style = hiding[i];
    if (!style) {
      // No style before this `>` for any opener that shares it.
      openRe.lastIndex = firstTagEnd + 1;
      continue;
    }

    result += html.slice(copied, open.index);
    copied = style.tagEnd + 1;
    const tagName = open[1].toLowerCase();
    if (!VOID_TAGS.has(tagName) && html[style.tagEnd - 1] !== '/') {
      // Unbalanced markup: drop the opening tag alone rather than guess at an end.
      const close = pairs.closeOf(tagName, copied);
      if (close !== -1) copied = close + `</${tagName}>`.length;
    }
    openRe.lastIndex = copied;
  }
  return result + html.slice(copied);
}

/** Attributes off a directive marker, e.g. ` max="10,000" steps="4"`. */
function markerAttrs(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of attrString.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[match[1]] = match[2];
  return attrs;
}

/** Widest ASCII bar, in characters. */
const TEXT_BAR_WIDTH = 24;

/**
 * Render a chart block as ASCII bars, so the text part carries the same
 * comparison the HTML bars draw rather than a bare list of numbers.
 *
 * Labels and values are entity-decoded here rather than in the final pass, so
 * the column padding is measured against the characters a reader actually sees.
 */
function chartToText(inner: string, attrString: string): string {
  const { intro, items } = parseChart(inner);
  if (items.length === 0) return inner;

  const parsedMax = parseNumber(markerAttrs(attrString).max);
  const max = resolveChartMax(items, parsedMax !== null && parsedMax > 0 ? parsedMax : undefined);

  const labels = items.map((i) => decodeEntities(i.label));
  const values = items.map((i) => decodeEntities(i.display));
  const labelWidth = Math.max(...labels.map((l) => l.length));

  const lines = items.map((item, i) => {
    const pct = barPercent(item.value, max);
    const filled = pct > 0 ? Math.max(1, Math.round((pct / 100) * TEXT_BAR_WIDTH)) : 0;
    const bar = '█'.repeat(filled).padEnd(TEXT_BAR_WIDTH);
    return `${labels[i].padEnd(labelWidth)}  ${bar}  ${values[i]}`;
  });

  return `${intro}\n${lines.join('\n')}\n`;
}

/**
 * Render a progress block as an ASCII meter.
 *
 * Unlike a chart, the empty part of the track is drawn too: a lone bar has no
 * sibling to be measured against, so without the groove a third of the way
 * through would just look like a short bar.
 */
function progressToText(inner: string, attrString: string): string {
  const data = parseProgress(inner, markerAttrs(attrString));
  if (!data) return inner;

  const bar = data.steps > 0 ? steppedTextBar(data) : continuousTextBar(data.pct);
  const line = data.readout ? `${bar}  ${decodeEntities(data.readout)}` : bar;

  // The label heads the meter and the readout closes it, the same shape the
  // HTML draws — printing the authored "Label: value" line as well would say
  // the number twice.
  const heading = data.label ? `${decodeEntities(data.label)}\n` : '';
  return `${heading}${line}\n${data.rest}`;
}

function continuousTextBar(pct: number): string {
  const filled = pct > 0 ? Math.max(1, Math.round((pct / 100) * TEXT_BAR_WIDTH)) : 0;
  return '█'.repeat(filled) + '░'.repeat(TEXT_BAR_WIDTH - filled);
}

function steppedTextBar(data: ProgressData): string {
  const width = Math.max(2, Math.floor(TEXT_BAR_WIDTH / data.steps));
  return Array.from({ length: data.steps }, (_, i) => (i < data.filled ? '█' : '░').repeat(width)).join(' ');
}

/** Eight column heights, from a baseline tick to a full column. */
const SPARK_LEVELS = '▁▂▃▄▅▆▇█';

/**
 * Render a sparkline as block characters, so the shape of the series survives
 * the text part instead of flattening to a row of numbers. A `trend` block has
 * no columns to draw, so it comes through as a single readout line.
 */
function sparklineToText(inner: string, attrString: string): string {
  const data = parseSparkline(inner, markerAttrs(attrString));
  if (!data) return inner;

  const label = decodeEntities(data.label);
  const readout = data.showValues
    ? `${decodeEntities(data.latest)}  ${TREND_ARROWS[data.direction]} ${data.delta}`
    : '';

  if (data.bare) {
    return `${[label, readout].filter(Boolean).join('  ')}\n${data.rest}`;
  }

  const spark = data.heights
    .map((pct) => SPARK_LEVELS[Math.max(0, Math.min(7, Math.round((pct / 100) * 7)))])
    .join('');
  const line = readout ? `${spark}  ${readout}` : spark;

  // Label above, readout closing the line — the same shape progress draws.
  return `${label ? `${label}\n` : ''}${line}\n${data.rest}`;
}

/**
 * Render a stats block as aligned columns.
 *
 * A grid of tiles has no meaning in a text part, so the tiles become one row
 * each — label, value, change — padded into columns so the numbers still line
 * up to be read down.
 */
function statsToText(inner: string, attrString: string): string {
  const { intro, items } = parseStats(inner, markerAttrs(attrString));
  if (items.length === 0) return inner;

  const labels = items.map((i) => decodeEntities(i.label));
  const values = items.map((i) => decodeEntities(i.value));
  const labelWidth = Math.max(...labels.map((l) => l.length));
  const valueWidth = Math.max(...values.map((v) => v.length));

  const lines = items.map((item, i) => {
    const delta = item.delta ? `  ${TREND_ARROWS[item.direction]} ${decodeEntities(item.delta)}` : '';
    // Only the value column is padded when nothing trails it, so a block with
    // no changes does not end every line in a run of spaces.
    const value = delta ? values[i].padEnd(valueWidth) : values[i];
    return `${labels[i].padEnd(labelWidth)}  ${value}${delta}`;
  });

  return `${intro}\n${lines.join('\n')}\n`;
}

/**
 * Render a breakdown block as aligned columns: rank, label, the bar when the block
 * draws them, the value lined up on its right edge, and the change. A
 * sub-label goes on the line under its label. Swatches are color alone, so
 * they have nothing to say in a text part and are left out.
 */
function breakdownToText(inner: string, attrString: string): string {
  const attrs = markerAttrs(attrString);
  const { intro, items } = parseBreakdown(inner, attrs);
  if (items.length === 0) return inner;

  const bars = attrs.bars === 'true';
  let max = 1;
  if (bars) {
    const parsedMax = parseNumber(attrs.max);
    const numeric = items.filter((i) => i.number !== null).map((i) => ({ label: i.label, display: i.value, value: i.number! }));
    max = resolveChartMax(numeric, parsedMax !== null && parsedMax > 0 ? parsedMax : undefined);
  }

  const ranks = items.map((i) => (i.rank !== undefined ? `${i.rank}.` : ''));
  const labels = items.map((i) => decodeEntities(i.label));
  const values = items.map((i) => decodeEntities(i.value));
  const rankWidth = Math.max(...ranks.map((r) => r.length));
  const labelWidth = Math.max(...labels.map((l) => l.length));
  const valueWidth = Math.max(...values.map((v) => v.length));

  const lines = items.map((item, i) => {
    const prefix = rankWidth > 0 ? `${ranks[i].padStart(rankWidth)}  ` : '';
    let bar = '';
    if (bars) {
      const pct = item.number !== null ? barPercent(item.number, max) : 0;
      const filled = pct > 0 ? Math.max(1, Math.round((pct / 100) * TEXT_BAR_WIDTH)) : 0;
      bar = `  ${'█'.repeat(filled).padEnd(TEXT_BAR_WIDTH)}`;
    }
    const delta = item.delta ? `  ${TREND_ARROWS[item.direction]} ${decodeEntities(item.delta)}` : '';
    const line = `${prefix}${labels[i].padEnd(labelWidth)}${bar}  ${values[i].padStart(valueWidth)}${delta}`;
    return item.sub ? `${line}\n${' '.repeat(prefix.length)}${decodeEntities(item.sub)}` : line;
  });

  return `${intro}\n${lines.join('\n')}\n`;
}

/**
 * Render a rating block as the same glyphs the HTML draws.
 *
 * The glyphs are plain characters either way, so the text part loses nothing
 * but the color — except at a half, which a character cannot express: the row
 * rounds down and the readout beside it carries the fraction, spelled `4.5 / 5`
 * so the scale is not left to be counted.
 */
function ratingToText(inner: string, attrString: string): string {
  const data = parseRating(inner, markerAttrs(attrString));
  if (data.items.length === 0) return inner;

  const attrs = markerAttrs(attrString);
  const [filled, hollow] = ratingIcons(attrs.icon) ?? RATING_ICONS.star;

  const labels = data.items.map((item) => decodeEntities(item.label));
  const labelWidth = Math.max(...labels.map((l) => l.length));

  const lines = data.items.map((item, i) => {
    const lit = Math.floor(item.lit);
    const glyphs = filled.repeat(lit) + hollow.repeat(data.max - lit);
    const readout = data.showValues ? `  ${decodeEntities(item.display)} / ${data.max}` : '';
    const label = labelWidth > 0 ? `${labels[i].padEnd(labelWidth)}  ` : '';
    return `${label}${glyphs}${readout}`;
  });

  return `${data.intro}\n${lines.join('\n')}\n${data.rest}`;
}

/** How a tracker's stops are marked in a text part. */
const STEP_TEXT_MARKERS: Record<StepState, string> = {
  plain: '',
  done: '[\u2713]',
  current: '[\u2192]',
  todo: '[ ]',
  failed: '[\u2715]',
};

/** Flatten one step's inline HTML into text lines, keeping its breaks. */
function stepLines(html: string): string[] {
  // Links are spelled out here rather than left to the generic pass below,
  // which runs after this block has already been flattened to text.
  return decodeEntities(stripTags(linksToText(html.replace(/<br\s*\/?>/gi, '\n'))))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Render a steps block as an indented outline.
 *
 * The markers carry over as the closest thing text has to them — a number, or
 * a ticked box — and detail is indented under its own step, so a reader
 * skimming the left edge still sees where the walk has got to.
 */
function stepsToText(inner: string, attrString: string): string {
  const { intro, items, tracker } = parseSteps(inner, markerAttrs(attrString));
  if (items.length === 0) return inner;

  const prefixes = items.map((item) => (tracker ? STEP_TEXT_MARKERS[item.state] : `${item.number}.`));
  const width = Math.max(...prefixes.map((p) => p.length));
  const indent = ' '.repeat(width + 1);

  const lines: string[] = [];
  items.forEach((item, i) => {
    lines.push(`${prefixes[i].padEnd(width)} ${stepLines(item.title).join(' ')}`);
    for (const line of stepLines(item.description)) lines.push(indent + line);
  });

  return `${intro}\n${lines.join('\n')}\n`;
}

function processListsInText(text: string, depth: number): string {
  if (depth >= MAX_NESTING) return text;

  const listOpenRe = /<(ul|ol)[^>]*>/gi;
  const searchable = throughLastTag(text);
  const pairs = new TagPairs(text);
  let result = '';
  let copied = 0;

  let match: RegExpExecArray | null;
  while ((match = listOpenRe.exec(searchable)) !== null) {
    const tagName = match[1].toLowerCase();
    const contentStart = listOpenRe.lastIndex;
    const close = pairs.closeOf(tagName, contentStart);
    result += text.slice(copied, match.index);
    copied = match.index;
    if (close === -1) break;

    result += processListItems(text.slice(contentStart, close), tagName, depth);
    copied = close + `</${tagName}>`.length;
    listOpenRe.lastIndex = copied;
  }

  return result + text.slice(copied);
}

function processListItems(html: string, listType: string, depth: number): string {
  const indent = '  '.repeat(depth);
  let result = '';
  let counter = 0;

  const liOpenRe = /<li[^>]*>/gi;
  const searchable = throughLastTag(html);
  const pairs = new TagPairs(html);
  let liMatch: RegExpExecArray | null;

  while ((liMatch = liOpenRe.exec(searchable)) !== null) {
    const start = liOpenRe.lastIndex;
    const close = pairs.closeOf('li', start);
    if (close === -1) continue;

    const liContent = html.slice(start, close);
    counter++;

    const marker = listType === 'ol' ? `${counter}.` : '-';

    // Separate text content from nested sublists
    const nestedMatch = /<(ul|ol)[^>]*>/i.exec(throughLastTag(liContent));

    if (nestedMatch) {
      const textPart = liContent.slice(0, nestedMatch.index);
      const cleanText = stripTags(textPart).trim();
      if (cleanText) {
        result += `${indent}${marker} ${cleanText}\n`;
      }
      const nestedPart = liContent.slice(nestedMatch.index);
      result += processListsInText(nestedPart, depth + 1);
    } else {
      const cleanText = stripTags(liContent).trim();
      if (cleanText) {
        result += `${indent}${marker} ${cleanText}\n`;
      }
    }

    liOpenRe.lastIndex = close + '</li>'.length;
  }

  return result;
}

function convertTables(html: string): string {
  return replaceElements(html, { open: /<table(?=>)/i, close: /<\/table>/i }, (_, { index, end }) => {
    let tableHtml = html.slice(index, end);
    // An all-empty header row means "headerless table" — drop the row.
    const headerless = EMPTY_TABLE_HEADER_RE.test(tableHtml);
    if (headerless) tableHtml = tableHtml.replace(EMPTY_TABLE_HEADER_RE, '');

    const rows: string[][] = [];
    for (const row of findElements(tableHtml, { open: /<tr(?=>)/i, close: /<\/tr>/i })) {
      const cells: string[] = [];
      for (const cell of findElements(row.inner, { open: /<(?:th|td)/i, close: /<\/(?:th|td)>/i })) {
        cells.push(stripTags(cell.inner).trim());
      }
      if (cells.length > 0) rows.push(cells);
    }

    if (rows.length === 0) return '';

    // Calculate column widths. Cells are still entity-encoded (decoding here
    // would let a literal `<` be taken for a tag by the final strip), so they
    // are measured by the characters a reader will see.
    const colCount = Math.max(...rows.map((r) => r.length));
    const colWidths: number[] = [];
    for (let c = 0; c < colCount; c++) {
      colWidths[c] = Math.max(...rows.map((r) => visibleLength(r[c] || '')));
    }

    // Format rows with padding
    const lines = rows.map((row) => {
      const cells = row.map((cell, c) => cell + ' '.repeat(colWidths[c] - visibleLength(cell)));
      return cells.join('   ');
    });

    // Insert separator after header row
    if (!headerless && lines.length > 1) {
      const separator = colWidths.map((w) => '-'.repeat(w)).join('   ');
      lines.splice(1, 0, separator);
    }

    return '\n' + lines.join('\n') + '\n';
  });
}

/** Length of a still-encoded string once its entities are decoded. */
function visibleLength(text: string): number {
  return decodeEntities(text).length;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Matches common template token delimiters: {{...}}, {%...%}, <%...%>, ${...}, %%...%%, *|...|* */
const templateTags = createTagScanner([
  ['{{{', '}}}'],
  ['{{', '}}'],
  ['{%', '%}'],
  ['&lt;%', '%&gt;'],
  ['<%', '%>'],
  ['${', '}'],
  ['%%', '%%'],
]);

function toUpperCasePreserveTokens(str: string): string {
  return templateTags.replace(str, (tag) => tag, (text) => text.toUpperCase());
}
