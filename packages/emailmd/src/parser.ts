import MarkdownIt from 'markdown-it';
import attrs from 'markdown-it-attrs';
import taskLists from 'markdown-it-task-lists';
import { full as emoji } from 'markdown-it-emoji';
import deflist from 'markdown-it-deflist';
import mark from 'markdown-it-mark';
import sub from 'markdown-it-sub';
import sup from 'markdown-it-sup';
import { registerDirectives } from './directives/index.js';
import { highlightCode } from './highlight.js';
import { escapeHtml, isSafeUrl } from './sanitize.js';
import { createTagScanner } from './template-tags.js';

const md = new MarkdownIt({
  html: true,
  linkify: true,
  highlight: highlightCode,
});
md.use(attrs);
md.use(taskLists);
md.use(emoji);
md.use(deflist);
md.use(mark);
md.use(sub);
md.use(sup);
registerDirectives(md);

// User-authored HTML comments that mimic internal segmentation markers
// (<!--EMAILMD:...-->) could confuse the segmenter, since `html: true`
// passes comments through verbatim. EMAILMD: is our reserved namespace, so
// drop such comments — including any attacker-controlled payload inside.
// Code spans and fences are untouched — markdown-it entity-escapes those.
md.core.ruler.push('neutralize_internal_markers', (state) => {
  const neutralize = (s: string) => s.replace(/<!--EMAILMD:[\s\S]*?(?:-->|$)/g, '');
  for (const token of state.tokens) {
    if (token.type === 'html_block' || token.type === 'raw_block') {
      token.content = neutralize(token.content);
    } else if (token.type === 'inline' && token.children) {
      for (const child of token.children) {
        if (child.type === 'html_inline') {
          child.content = neutralize(child.content);
        }
      }
    }
  }
  return true;
});

// When rendering untrusted input (`allowHtml: false`, surfaced here as
// `state.env.escapeRawHtml`), markdown-it's raw-HTML lexer is off — but the
// `{key=value}` attribute syntax (markdown-it-attrs) still attaches arbitrary
// attributes to the *generated* elements, which is a second way to inject live
// markup: `# Hi {onclick=…}` → `<h1 onclick="…">`. This rule runs after
// curly_attributes and drops the attributes that are actually HTML sinks —
// event handlers (`on*`), inline `style`, and `href`/`src` carrying an unsafe
// scheme — while leaving emailmd's own attrs (button, caption, width, class,
// id, …) and everything the author writes in trusted mode untouched.
//
// markdown-it-attrs replaces an existing attribute (`attrSet`), so dropping an
// unsafe `{href=…}` override would also lose the link's own Markdown URL. The
// `snapshot_url_attrs` rule records each token's URL attributes before
// curly_attributes runs, and an unsafe override falls back to that value.
interface AttrToken {
  attrs: [string, string][] | null;
  children: AttrToken[] | null;
}
type UrlAttrSnapshot = WeakMap<AttrToken, Map<string, string>>;
const URL_ATTRS = new Set(['href', 'src', 'xlink:href']);

function snapshotUrlAttrs(tokens: AttrToken[], snapshot: UrlAttrSnapshot): void {
  for (const token of tokens) {
    const urls = token.attrs?.filter(([name]) => URL_ATTRS.has(name.toLowerCase()));
    if (urls?.length) snapshot.set(token, new Map(urls.map(([name, value]) => [name.toLowerCase(), value])));
    if (token.children) snapshotUrlAttrs(token.children, snapshot);
  }
}

function sanitizeAttrs(tokens: AttrToken[], isSafe: (url: string) => boolean, snapshot?: UrlAttrSnapshot): void {
  for (const token of tokens) {
    if (token.attrs) {
      const original = snapshot?.get(token);
      token.attrs = token.attrs.flatMap(([name, value]): [string, string][] => {
        const n = name.toLowerCase();
        if (n.startsWith('on') || n === 'style') return [];
        if (URL_ATTRS.has(n) && !isSafe(value)) {
          const fallback = original?.get(n);
          return fallback !== undefined && isSafe(fallback) ? [[name, fallback]] : [];
        }
        return [[name, value]];
      });
    }
    if (token.children) sanitizeAttrs(token.children, isSafe, snapshot);
  }
}
md.core.ruler.before('curly_attributes', 'snapshot_url_attrs', (state) => {
  if (state.env?.escapeRawHtml) {
    state.env.urlAttrSnapshot = new WeakMap();
    snapshotUrlAttrs(state.tokens, state.env.urlAttrSnapshot);
  }
  return true;
});
md.core.ruler.push('sanitize_attrs', (state) => {
  if (!state.env?.escapeRawHtml) return true;
  // Template tags are shielded as `<prefix><n>ENDTPL` placeholders at this
  // point. isSafeUrl drops template tags before reading the scheme, so drop the
  // placeholders too, or `{{x}}javascript:` would read as the made-up scheme
  // `emailmdtpl0endtpljavascript:`.
  const prefix: string | undefined = state.env.templatePrefix;
  const placeholder = prefix ? new RegExp(`${prefix}\\d+ENDTPL`, 'g') : null;
  const isSafe = (url: string) => isSafeUrl(placeholder ? url.replace(placeholder, '') : url);
  sanitizeAttrs(state.tokens, isSafe, state.env.urlAttrSnapshot);
  return true;
});

// Matches template tags that should pass through markdown-it untouched: tags
// that could break link/URL parsing, and Mailchimp's `*|TAG|*`, whose
// asterisks would otherwise read as emphasis and whose pipes get
// percent-encoded in URLs. A Mailchimp tag starts with an uppercase letter or
// underscore (`*|FNAME|*`, `*|IF:FNAME|*`, `*|DATE:d/m/y|*`), so a pipe-table
// cell like `*a*|*b*` is left alone. Handlebars' triple braces are tried
// before double, so `{{{x}}}` isn't cut short at its first `}}`. Excludes
// ERB/EJS (<% %>) since markdown-it HTML-encodes those safely.
//
// Note: this shielding protects tags from *markdown-it's* linkify/URL parsing,
// which runs before MJML ever sees the document. MJML 5's `templateSyntax`
// option (set in mjml.ts) protects `{{ }}` from MJML's PostCSS pass. The two
// layers are complementary — both are needed to preserve `[text]({{ url }})`
// end-to-end through the pipeline.
const templateTags = createTagScanner([
  ['{{{', '}}}'],
  ['{{', '}}'],
  ['{%', '%}'],
  ['${', '}'],
  ['%%', '%%'],
]);

function shieldTemplateTags(input: string): { text: string; tags: string[]; prefix: string } {
  // Pick a placeholder prefix that does not occur in the source, so a literal
  // "EMAILMDTPL0ENDTPL" typed by the user can never be mistaken for (or
  // cross-substituted with) a shielded template tag.
  const taken = input.match(/EMAILMDTPLX*/g) ?? [];
  const longest = taken.reduce((max, s) => Math.max(max, s.length), 0);
  const prefix = 'EMAILMDTPL'.padEnd(longest + 1, 'X');

  const tags: string[] = [];
  const text = templateTags.replace(input, (match) => {
    const idx = tags.length;
    tags.push(match);
    return `${prefix}${idx}ENDTPL`;
  });
  return { text, tags, prefix };
}

function restoreTemplateTags(
  html: string,
  tags: string[],
  prefix: string,
  escape: boolean,
): string {
  if (tags.length === 0) return html;
  const re = new RegExp(`${prefix}(\\d+)ENDTPL`, 'g');
  return html.replace(re, (_, idx) => {
    const tag = tags[parseInt(idx, 10)] ?? _;
    // Template tags are pulled out before markdown-it runs and spliced back
    // verbatim, so raw HTML inside them (`{{<script>…}}`) would otherwise dodge
    // `allowHtml: false`. In untrusted mode, escape the restored tag to visible
    // text. Legitimate tags (`{{ name }}`) have no HTML-significant characters,
    // so escaping is a no-op for them.
    return escape ? escapeHtml(tag) : tag;
  });
}

export interface ParseOptions {
  /** Render single newlines as `<br>` (markdown-it `breaks` mode). Default: `false`. */
  breaks?: boolean;
  /**
   * Allow raw HTML in the Markdown source (markdown-it `html` mode). Default: `true`.
   * When `false`, raw tags are escaped to text instead of passed through — see the note
   * on {@link RenderOptions.allowHtml}.
   */
  html?: boolean;
}

export function parseMarkdown(markdown: string, options?: ParseOptions): string {
  // The instance is a module-level singleton, so set the options every call
  // rather than only when enabled.
  const allowHtml = options?.html ?? true;
  md.set({ breaks: options?.breaks ?? false, html: allowHtml });
  const { text: shielded, tags, prefix } = shieldTemplateTags(markdown);
  // In untrusted mode, `escapeRawHtml` drives the attribute-sanitizing core
  // rule and the template-tag escaping below.
  let html = md.render(shielded, { escapeRawHtml: !allowHtml, templatePrefix: prefix });
  html = restoreTemplateTags(html, tags, prefix, !allowHtml);

  // Replace <input> checkboxes with Unicode characters for email safety
  // (email clients strip <input> elements)
  html = html.replace(
    /<input class="task-list-item-checkbox" checked="" disabled="" type="checkbox">/g,
    '\u2611 ',
  );
  html = html.replace(
    /<input class="task-list-item-checkbox" disabled="" type="checkbox">/g,
    '\u2610 ',
  );

  return html;
}
