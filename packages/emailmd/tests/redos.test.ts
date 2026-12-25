import { describe, it, expect } from 'vitest';
import { render, type RenderOptions } from '../src/index.js';

/**
 * Inputs that made a regular expression backtrack for seconds or longer. Each
 * now renders in milliseconds, so the limit leaves room for a slow machine
 * while still failing if the backtracking comes back.
 */
const LIMIT_MS = 1000;
const untrusted: RenderOptions = { allowHtml: false };

const button = (attr: string, value: string) => `[a](https://x.example){button ${attr}="${value}"}\n`;
const manyParagraphs = (directive: string) =>
  `::: ${directive}\n1. a\n\n${'   a\n\n'.repeat(27)}   \`\`\`\n   x\n   \`\`\`\n:::\n`;
const frontmatterColor = (value: string) => `---\nbrand_color: "${value}"\n---\n\n# Hi\n`;

const cases: [name: string, markdown: string, options?: RenderOptions][] = [
  ['steps item of many paragraphs before a code block', manyParagraphs('steps'), untrusted],
  ['timeline item of many paragraphs before a code block', manyParagraphs('timeline'), untrusted],
  ['button color with a long run of spaces', button('color', `rgb(${' '.repeat(3000)}x`), untrusted],
  ['border-radius with a long run of digits', button('border-radius', `${'1'.repeat(60_000)}x`), untrusted],
  ['hsl() with a long run of digits', frontmatterColor(`hsl(${'1'.repeat(100_000)}`), untrusted],
  ['hsl() with a long run of spaces', frontmatterColor(`hsl(1${' '.repeat(100_000)}x`), untrusted],
  ['stats value with a long run of spaces', `::: stats\n- a: 1${' '.repeat(60_000)}b\n:::\n`, untrusted],
  ['breakdown row with a long run of spaces', `::: breakdown\n- a${' '.repeat(60_000)}b: 1\n:::\n`, untrusted],
  ['breakdown row with a long run of =', `::: breakdown\n- a: 1 {${'='.repeat(60_000)}\n:::\n`, untrusted],
  ['stats value with a long run of <', `::: stats\n- a: 1${'<'.repeat(120_000)}\n:::\n`, untrusted],
  ['long run of unclosed {{', '{{'.repeat(125_000), untrusted],
  ['long run of unclosed {{ in a heading', `# ${'{{'.repeat(60_000)}\n`, untrusted],
  ['link URL with a long run of unclosed {{', `[a](https://x.example/${'{{'.repeat(60_000)})\n`, untrusted],
  ['long run of the template placeholder', `EMAILMDTPL${'X'.repeat(250_000)}`, untrusted],
  ['unclosed <img> with a long run of tabs', `<p><a ><img${'\t'.repeat(3000)}x`],
  ['paragraph of links with extra whitespace in the tag', `<p>${'<a  href="x">a</a>'.repeat(24)}z</p>`],
];

describe('regular expressions do not backtrack on hostile input', () => {
  it.each(cases)('%s', async (_, markdown, options) => {
    await render('# warm up');
    const start = performance.now();
    await render(markdown, options);
    expect(performance.now() - start).toBeLessThan(LIMIT_MS);
  }, 60_000);
});

describe('the rewritten expressions still match what they did', () => {
  it('joins the paragraphs of a step', async () => {
    const { html } = await render('::: steps\n1. Title\n\n   One\n\n   Two\n:::\n');
    expect(html).toContain('One<br /><br />Two');
  });

  it('reads a change and row attributes set off by extra spaces', async () => {
    const { html, warnings } = await render('::: breakdown bars=true\n- Errors: 12   (+3%)   {good=down color=#123456}\n  This week\n:::\n');
    expect(warnings ?? []).toEqual([]);
    expect(html).toContain('#123456');
    expect(html).toContain('3%');
    expect(html).not.toContain('good=');
  });

  it('accepts fractional and bare lengths', async () => {
    const { html } = await render(button('border-radius', '.5em') + '\n' + button('border-radius', '7'));
    expect(html).toContain('border-radius:.5em');
    expect(html).toContain('border-radius:7px');
  });

  it('finds buttons written as HTML with extra whitespace in the tag', async () => {
    const { text } = await render('<p><a  href="https://x.example" button="">Go</a></p>\n');
    expect(text).toContain('Go: https://x.example');
  });

  it('keeps a < that opens no tag', async () => {
    const { html } = await render('::: stats\n- Load: **5** < 10\n:::\n');
    expect(html).toContain('5 &lt; 10');
  });
});
