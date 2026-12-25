import MarkdownIt from 'markdown-it';
import { decodeHTMLStrict } from 'entities';
import { extractFrontmatter } from './frontmatter.js';
import { findNamedElements, stripTags, throughLastTag } from './html-scan.js';
import { render } from './index.js';
import { stripHidden } from './plaintext.js';

/**
 * Static quality checks for an email document. Unlike render warnings (which
 * report things emailmd had to repair or drop), lint findings flag content
 * that renders fine but is likely to hurt deliverability, accessibility, or
 * how the email reads in the inbox.
 */

/** A single issue reported by {@link lint}. */
export interface LintFinding {
  /** Machine-readable rule id, e.g. `image-alt` or `gmail-clip`. */
  rule: string;
  /** `warning` = likely a real problem; `suggestion` = advisory. */
  severity: 'warning' | 'suggestion';
  /** Human-readable message. */
  message: string;
  /** 1-based line in the source markdown, when the finding maps to one. */
  line?: number;
}

/** Options for {@link lint}. */
export interface LintOptions {
  /** Partials map, so included content is measured and rendered like in {@link render}. */
  partials?: Record<string, string>;
}

/** Gmail clips messages whose HTML exceeds ~102KB. */
const GMAIL_CLIP_BYTES = 102 * 1024;

/** Inbox preview text is typically truncated around 90–100 characters. */
const PREHEADER_MAX = 100;

const GENERIC_LINK_TEXT = new Set(['click here', 'here', 'this', 'link']);

const SPAM_PHRASES = [
  'act now',
  'buy now',
  'order now',
  'limited time offer',
  'risk-free',
  '100% free',
  'earn extra cash',
  'no obligation',
  'this is not spam',
  'dear friend',
  'double your',
  'get paid',
];

/**
 * Characters of visible text expected per full-width image. Spam filters treat
 * a message that is mostly images as a classic spam shape, and the HTML-length
 * checks they use for it never fire on table-heavy email markup, so the lint
 * measures the text a reader would actually see.
 */
const TEXT_PER_FULL_IMAGE = 400;

/** Below this many full-width images' worth (a logo, a couple of thumbnails), images can't dominate. */
const MIN_IMAGE_WEIGHT = 0.5;

/** Below this much visible text, an email with images is essentially image-only. */
const IMAGE_ONLY_MAX_TEXT = 100;

/** An image this wide or wider counts as one full image; narrower ones count in proportion. */
const FULL_IMAGE_PX = 480;

/** At or under this many pixels on either side, an image is an icon or a pixel, not content. */
const ICON_MAX_PX = 48;

/**
 * The text a reader sees in rendered HTML, and its images weighted by width.
 *
 * Head, comments (including Outlook-only conditional blocks) and elements
 * hidden with `display: none` (the preheader, alternate phone layouts) are
 * left out, so each piece of content counts once. Alt text is not visible
 * text, and icons and tracking pixels are not content images.
 */
function measureVisible(html: string): { text: string; imageWeight: number } {
  const visible = html.replace(/<head[\s\S]*?<\/head>/i, '');
  // Only a comment that is closed is one, so search no further than the last `-->`.
  const commentsEnd = visible.lastIndexOf('-->') + 3;
  const markup = commentsEnd === 2
    ? visible
    : visible.slice(0, commentsEnd).replace(/<!--[\s\S]*?-->/g, '') + visible.slice(commentsEnd);
  let content = '';
  let copied = 0;
  for (const { index, end } of findNamedElements(markup, ['style', 'script'], 'i')) {
    content += markup.slice(copied, index);
    copied = end;
  }
  const body = stripHidden(content + markup.slice(copied));

  // An image can be no wider than its column, which MJML names by its share
  // of the width (`mj-column-per-33-…`), so an image with no width of its own
  // in a three-column row counts as a third.
  const columns = [...body.matchAll(/\bmj-column-per-(\d+(?:[.-]\d+)?)/g)].map((m) => ({
    at: m.index!,
    share: Math.min(1, parseFloat(m[1].replace('-', '.')) / 100),
  }));

  let imageWeight = 0;
  for (const match of throughLastTag(body).matchAll(/<img\b([^>]*)>/gi)) {
    const attrs = match[1];
    const width = Number(/\bwidth="(\d+)"/i.exec(attrs)?.[1] ?? NaN);
    const height = Number(/\bheight="(\d+)"/i.exec(attrs)?.[1] ?? NaN);
    if (width <= ICON_MAX_PX || height <= ICON_MAX_PX) continue;
    const column = columns.filter((c) => c.at < match.index!).pop();
    const byWidth = Number.isNaN(width) ? 1 : width / FULL_IMAGE_PX;
    imageWeight += Math.min(1, byWidth, column?.share ?? 1);
  }

  const text = decodeHTMLStrict(stripTags(body, ' ')).replace(/\s+/g, ' ').trim();
  return { text, imageWeight };
}

/** Opening delimiters of pass-through template tokens — URLs containing them are the app's responsibility. */
const TEMPLATE_DELIMITERS = ['{{', '{%', '${', '%%', '[[', '*|'];

/** Hosts that serve draft placeholder images (see the Placeholder Images docs). */
const PLACEHOLDER_HOSTS = [
  'picsum.photos',
  'placehold.co',
  'via.placeholder.com',
  'placekitten.com',
  'dummyimage.com',
  'wsrv.nl',
];

function placeholderHost(url: string): string | undefined {
  try {
    const host = new URL(url).hostname;
    return PLACEHOLDER_HOSTS.find((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return undefined;
  }
}

/** Image formats that email clients can't reliably display. */
function imageFormatIssue(url: string): Pick<LintFinding, 'severity' | 'message'> | undefined {
  if (hasTemplateToken(url)) return undefined;
  if (url.startsWith('data:')) {
    return {
      severity: 'warning',
      message: 'Image uses a data: URI — Gmail and other proxying clients strip embedded images; host it at a URL instead.',
    };
  }
  const path = url.split(/[?#]/)[0].toLowerCase();
  if (path.endsWith('.svg')) {
    return {
      severity: 'warning',
      message: 'Image is an SVG — most email clients (Gmail, Outlook, …) won\'t render it; use PNG or JPEG.',
    };
  }
  if (path.endsWith('.webp') || path.endsWith('.avif')) {
    const fmt = path.endsWith('.webp') ? 'WebP' : 'AVIF';
    return {
      severity: 'suggestion',
      message: `Image is ${fmt} — Outlook desktop and some older clients show a broken image; PNG or JPEG is safer.`,
    };
  }
  return undefined;
}

// Bare instance (no directive/attr plugins): lint only needs links, images,
// and line maps, and must not share state with the render parser.
const md = new MarkdownIt({ html: true, linkify: true });

function hasTemplateToken(url: string): boolean {
  return TEMPLATE_DELIMITERS.some((d) => url.includes(d));
}

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length;
}

/**
 * Lint a markdown email for deliverability, accessibility, and readability
 * problems. Rendering still succeeds regardless of findings — this is advice,
 * not validation. Render warnings are folded in under the `render` rule so a
 * single call surfaces everything.
 */
export async function lint(markdown: string, options?: LintOptions): Promise<LintFinding[]> {
  const findings: LintFinding[] = [];

  const { meta, content } = extractFrontmatter(markdown);
  // Token line numbers are relative to the frontmatter-stripped content.
  const contentStart = markdown.indexOf(content);
  const lineOffset = contentStart > 0 ? markdown.slice(0, contentStart).split('\n').length - 1 : 0;

  // --- Token-based checks (accurate source lines) ---
  const tokens = md.parse(content, {});
  for (const token of tokens) {
    if (token.type !== 'inline' || !token.children) continue;
    const line = (token.map?.[0] ?? 0) + 1 + lineOffset;

    for (let i = 0; i < token.children.length; i++) {
      const child = token.children[i];

      if (child.type === 'image') {
        const src = child.attrGet('src') ?? '';
        if (!child.content.trim()) {
          findings.push({
            rule: 'image-alt',
            severity: 'warning',
            message: 'Image is missing alt text — screen readers and blocked-image clients show nothing.',
            line,
          });
        }
        if (src.startsWith('http://') && !hasTemplateToken(src)) {
          findings.push({
            rule: 'insecure-link',
            severity: 'warning',
            message: `Image loads over http:// — many clients block or warn on mixed content (${src}).`,
            line,
          });
        }
        const ph = placeholderHost(src);
        if (ph) {
          findings.push({
            rule: 'placeholder-image',
            severity: 'suggestion',
            message: `Image is a ${ph} placeholder — replace it with a real asset before sending.`,
            line,
          });
        }
        const fmt = imageFormatIssue(src);
        if (fmt) {
          findings.push({ rule: 'image-format', ...fmt, line });
        }
      }

      if (child.type === 'link_open') {
        const href = child.attrGet('href') ?? '';
        if (href.startsWith('http://') && !hasTemplateToken(href)) {
          findings.push({
            rule: 'insecure-link',
            severity: 'warning',
            message: `Link uses http:// — use https:// (${href}).`,
            line,
          });
        }
        let text = '';
        for (let j = i + 1; j < token.children.length && token.children[j].type !== 'link_close'; j++) {
          if (token.children[j].type === 'text') text += token.children[j].content;
        }
        if (GENERIC_LINK_TEXT.has(text.trim().toLowerCase())) {
          findings.push({
            rule: 'link-text',
            severity: 'suggestion',
            message: `Link text "${text.trim()}" says nothing out of context — describe the destination instead.`,
            line,
          });
        }
      }
    }
  }

  // --- Hero background placeholders (directive lines are opaque to the bare parser) ---
  const contentLines = content.split('\n');
  let inFence = false;
  for (let i = 0; i < contentLines.length; i++) {
    if (/^ {0,3}(`{3,}|~{3,})/.test(contentLines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const hero = contentLines[i].match(/^ {0,3}:{3,}\s*hero\s+(.*)$/);
    if (!hero) continue;
    // Mirrors the hero directive's token split: key=value tokens are params, the rest is the URL.
    const url = hero[1].split(/\s+/).find((t) => t && !/^[\w-]+=/.test(t));
    const ph = url ? placeholderHost(url) : undefined;
    if (ph) {
      findings.push({
        rule: 'placeholder-image',
        severity: 'suggestion',
        message: `Hero background is a ${ph} placeholder — replace it with a real asset before sending.`,
        line: i + 1 + lineOffset,
      });
    }
    const fmt = url ? imageFormatIssue(url) : undefined;
    if (fmt) {
      findings.push({ rule: 'image-format', ...fmt, line: i + 1 + lineOffset });
    }
  }

  // --- Frontmatter checks ---
  if (typeof meta.preheader === 'string' && meta.preheader.length > PREHEADER_MAX) {
    findings.push({
      rule: 'preheader-length',
      severity: 'suggestion',
      message: `Preheader is ${meta.preheader.length} characters — inbox previews truncate around ${PREHEADER_MAX}.`,
    });
  } else if (meta.preheader === undefined) {
    findings.push({
      rule: 'preheader-missing',
      severity: 'suggestion',
      message: 'No preheader set — without one, inboxes preview the first body text.',
    });
  }

  // --- Spam-phrase heuristics ---
  const lowered = content.toLowerCase();
  for (const phrase of SPAM_PHRASES) {
    const idx = lowered.indexOf(phrase);
    if (idx !== -1) {
      findings.push({
        rule: 'spam-words',
        severity: 'suggestion',
        message: `"${phrase}" is a common spam-filter trigger.`,
        line: lineOf(content, idx) + lineOffset,
      });
    }
  }

  // --- Render-based checks (size, unsubscribe, folded render warnings) ---
  const result = await render(markdown, { minify: true, partials: options?.partials });
  for (const w of result.warnings ?? []) {
    findings.push({ rule: 'render', severity: 'warning', message: w.message });
  }
  const bytes = new TextEncoder().encode(result.html).length;
  if (bytes > GMAIL_CLIP_BYTES) {
    findings.push({
      rule: 'gmail-clip',
      severity: 'warning',
      message: `Minified HTML is ${Math.round(bytes / 1024)}KB — Gmail clips messages over 102KB.`,
    });
  }
  const { text: visibleText, imageWeight } = measureVisible(result.html);
  if (imageWeight >= MIN_IMAGE_WEIGHT) {
    const needed = Math.round(TEXT_PER_FULL_IMAGE * imageWeight);
    if (visibleText.length < needed) {
      const images = imageWeight < 1.5 ? 'one full-width image' : `the equivalent of ${Math.round(imageWeight)} full-width images`;
      findings.push({
        rule: 'image-heavy',
        severity: visibleText.length < IMAGE_ONLY_MAX_TEXT ? 'warning' : 'suggestion',
        message:
          `Email is mostly images: ${visibleText.length} characters of visible text against ${images}. ` +
          'Spam filters score image-heavy mail, the plain-text part (mostly alt text) reads nothing like the HTML, ' +
          `and the message is lost when images are blocked — aim for at least ${needed} characters of real text.`,
      });
    }
  }

  if (!/unsub/i.test(result.html)) {
    findings.push({
      rule: 'unsubscribe',
      severity: 'suggestion',
      message: 'No unsubscribe link found — marketing email should always include one.',
    });
  }

  return findings.sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity));
}
