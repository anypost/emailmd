import { describe, it, expect } from 'vitest';
import { findElements, findNamedElements, stripTags, TagPairs } from '../src/html-scan.js';

/** The helpers must find exactly what the regular expressions they replaced did. */
let seed = 1;
const next = (n: number) => {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
  return (seed >>> 8) % n;
};
const soup = (parts: string[]) => Array.from({ length: 1 + next(16) }, () => parts[next(parts.length)]).join('');
const RUNS = 20_000;

describe('html scanning', () => {
  it('finds elements as the lazy expression does', () => {
    const parts = ['<h1>', '<h2 a="b">', '<h1', '</h1>', '</h2>', '>', '<', 'a', '\n', ' '];
    for (let i = 0; i < RUNS; i++) {
      const html = soup(parts);
      const pattern = { open: /<h[1-6]/, close: /<\/h[1-6]>/ };
      expect([...findElements(html, pattern)].map((m) => [m.index, m.attrs, m.inner]))
        .toEqual([...html.matchAll(/<h[1-6]([^>]*)>([\s\S]*?)<\/h[1-6]>/g)].map((m) => [m.index, m[1], m[2]]));
      expect([...findElements(html, { ...pattern, singleLine: true })].map((m) => [m.index, m.attrs, m.inner]))
        .toEqual([...html.matchAll(/<h[1-6]([^>]*)>(.*?)<\/h[1-6]>/g)].map((m) => [m.index, m[1], m[2]]));
      expect(stripTags(html)).toBe(html.replace(/<[^>]*>/g, ''));
    }
  });

  it('pairs each name with its own closing tag', () => {
    const parts = ['<ul>', '<ol a>', '<ul', '</ul>', '</ol>', '>', 'a', '\n'];
    for (let i = 0; i < RUNS; i++) {
      const html = soup(parts);
      expect([...findNamedElements(html, ['ul', 'ol'])].map((m) => [m.index, m.name, m.attrs, m.inner]))
        .toEqual([...html.matchAll(/<(ul|ol)([^>]*)>([\s\S]*?)<\/\1>/g)].map((m) => [m.index, m[1], m[2], m[3]]));
    }
  });

  it('finds the closing tag that balances an opening one', () => {
    const html = '<div>a<div>b</div>c<p></div>d</div>';
    const pairs = new TagPairs(html);
    expect(pairs.closeOf('div', 5)).toBe(html.indexOf('</div>d'));
    expect(pairs.closeOf('div', 11)).toBe(html.indexOf('</div>c'));
    expect(pairs.closeOf('p', html.indexOf('<p>') + 3)).toBe(-1);
    expect(pairs.closeOf('span', 0)).toBe(-1);
  });
});
