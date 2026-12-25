import { describe, it, expect } from 'vitest';
import { createTagScanner, type TagSyntax } from '../src/template-tags.js';

/** The scanner must find exactly the tags a lazy regular expression would. */
const syntaxes: TagSyntax[] = [
  ['{{{', '}}}'], ['{{', '}}'], ['{%', '%}'], ['&lt;%', '%&gt;'], ['<%', '%>'], ['${', '}'], ['%%', '%%'], ['[[', ']]'],
];
const reference = /\{\{\{[\s\S]*?\}\}\}|\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|&lt;%[\s\S]*?%&gt;|<%[\s\S]*?%>|\$\{[\s\S]*?\}|%%[\s\S]*?%%|\[\[[\s\S]*?\]\]|\*\|[A-Z_][^|\n]*?\|\*/g;
const scanner = createTagScanner(syntaxes);
const mark = (tag: string) => `«${tag}»`;

describe('template tag scanner', () => {
  it.each([
    ['{{{x}}} {{y}}', '«{{{x}}}» «{{y}}»'],
    ['{{{x}} y', '«{{{x}}» y'],
    ['{{ a {{ b }} c }}', '«{{ a {{ b }}» c }}'],
    ['%%a%% %%b', '«%%a%%» %%b'],
    ['*|FNAME|* *|if|* *|A\nB|*', '«*|FNAME|*» *|if|* *|A\nB|*'],
    ['{%%}', '«{%%}»'],
  ])('%j', (input, expected) => {
    expect(scanner.replace(input, mark)).toBe(expected);
    expect(input.replace(reference, mark)).toBe(expected);
  });

  it('hands over the text between tags', () => {
    expect(scanner.replace('hi {{name}} bye', (t) => t, (t) => t.toUpperCase())).toBe('HI {{name}} BYE');
  });

  it('agrees with the regular expression on random delimiter soup', () => {
    const parts = ['{', '}', '{{', '}}', '%', '%%', '$', '<', '>', '&lt;', '&gt;', '[', ']', '*', '|', '*|', '|*', 'A', 'a', '\n'];
    let seed = 1;
    const next = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >>> 8) % n;
    };
    for (let i = 0; i < 20_000; i++) {
      const input = Array.from({ length: 1 + next(16) }, () => parts[next(parts.length)]).join('');
      expect(scanner.replace(input, mark)).toBe(input.replace(reference, mark));
    }
  });
});
