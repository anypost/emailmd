/**
 * Every CSS rule in the rendered head whose selector list names `selector`,
 * bare or behind an Outlook.com `[data-ogsb]`/`[data-ogsc]` prefix, as
 * `<matched selector> {<declarations>}`.
 */
export function rulesFor(html: string, selector: string): string[] {
  const out: string[] = [];
  // Stop at the last rule. Past it the pattern rescans the rest of the email from
  // every character, which took seconds on a slow machine.
  const css = html.slice(0, html.lastIndexOf('}') + 1);
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const sel of selectors.split(',').map((s) => s.trim())) {
      if (sel === selector || sel.replace(/^\[data-og[sbc]+\] /, '') === selector) out.push(`${sel} {${body}}`);
    }
  }
  return out;
}
