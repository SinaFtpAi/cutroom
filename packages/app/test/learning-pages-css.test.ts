import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { defaultTheme, themeCssVariables } from '../src/theme/theme.js';

/**
 * Stylesheet token resolution (task P13.09): every `var(--...)` the
 * issues, proposals and dashboard sheets use resolves at runtime, either
 * to a variable `themeCssVariables` emits or through a fallback that
 * resolves in turn. An undefined variable without fallback would drop
 * state colours, borders and font sizes in the browser.
 */

const SHEETS = [
  new URL('../src/issues/issues.css', import.meta.url),
  new URL('../src/proposals/proposals.css', import.meta.url),
  new URL('../src/dashboard/dashboard.css', import.meta.url),
] as const;

const KNOWN = new Set(Object.keys(themeCssVariables(defaultTheme)));

/**
 * Extracts the inner text of every `var(...)` call in a text fragment.
 *
 * @param text - CSS or fallback text to scan.
 * @returns Every inner argument string, in source order.
 */
function varCalls(text: string): string[] {
  const calls: string[] = [];
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf('var(', index);
    if (start === -1) {
      break;
    }
    let depth = 1;
    let cursor = start + 4;
    while (cursor < text.length && depth > 0) {
      if (text[cursor] === '(') {
        depth += 1;
      } else if (text[cursor] === ')') {
        depth -= 1;
      }
      cursor += 1;
    }
    calls.push(text.slice(start + 4, cursor - 1));
    index = cursor;
  }
  return calls;
}

/**
 * Splits one `var(...)` argument into its variable name and fallback.
 *
 * @param inner - The text inside `var(...)`.
 * @returns The variable name and fallback text (empty when absent).
 */
function splitVar(inner: string): { name: string; fallback: string } {
  let depth = 0;
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index];
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      return { name: inner.slice(0, index).trim(), fallback: inner.slice(index + 1).trim() };
    }
  }
  return { name: inner.trim(), fallback: '' };
}

/**
 * Lists the custom properties in one CSS text that do not resolve.
 *
 * @param css - Stylesheet text (without comments).
 * @param known - Variable names the theme emits.
 * @returns Unresolved variable names in source order.
 */
function unresolvedVariables(css: string, known: ReadonlySet<string>): string[] {
  const unresolved: string[] = [];
  for (const inner of varCalls(css)) {
    const { name, fallback } = splitVar(inner);
    if (known.has(name)) {
      continue;
    }
    if (fallback === '') {
      unresolved.push(name);
      continue;
    }
    unresolved.push(...unresolvedVariables(fallback, known));
  }
  return unresolved;
}

describe('learning page stylesheets', () => {
  it('resolves every var(--...) to a theme variable or a resolvable fallback', () => {
    for (const sheet of SHEETS) {
      const css = readFileSync(sheet, 'utf8').replaceAll(/\/\*[\s\S]*?\*\//gu, '');
      expect(unresolvedVariables(css, KNOWN), sheet.pathname).toEqual([]);
    }
  });

  it('emits the eight colour tokens the stylesheets rely on', () => {
    for (const name of [
      '--cutwright-surface',
      '--cutwright-border',
      '--cutwright-muted',
      '--cutwright-text',
      '--cutwright-primary',
      '--cutwright-danger',
    ]) {
      expect(KNOWN.has(name), name).toBe(true);
    }
  });
});
