import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { BlockManifest } from '@cutwright/schema';

import {
  compositionDeclaredVariables,
  compositionExternalScripts,
  extractCompositionVariables,
  findNondeterministicCompositionUses,
  lintManifestSemantics,
  loadBlockManifest,
  parseBlockName,
  scaffoldBlockManifest,
  scaffoldCompositionHtml,
} from '../src/manifest.js';

import { withTempDir } from './support.js';

/**
 * Builds a valid block manifest object, applying any field overrides the
 * test needs to break exactly one rule at a time.
 *
 * @param overrides - Manifest fields to replace.
 * @returns A valid-or-deliberately-broken manifest object.
 */
function validManifest(overrides: Partial<BlockManifest> = {}): BlockManifest {
  return {
    version: 1,
    name: 'series/counter',
    description: 'Counts from one number to another on a spoken word.',
    layer: ['back', 'front'],
    duration: { min_s: 0.6, default: 'until_segment_end' },
    variables: [
      { id: 'from', type: 'number', default: 0, description: 'Start value' },
      { id: 'to', type: 'number', description: 'End value' },
      { id: 'tone', type: 'enum', values: ['bad', 'safe', 'blue'], default: 'blue' },
    ],
    composition: 'index.html',
    ...overrides,
  };
}

/** YAML text of a valid `series/counter` manifest. */
const VALID_MANIFEST_YAML = [
  'version: 1',
  'name: series/counter',
  'description: Counts from one number to another on a spoken word.',
  'layer:',
  '  - back',
  '  - front',
  'duration:',
  '  min_s: 0.6',
  '  default: until_segment_end',
  'variables:',
  '  - id: from',
  '    type: number',
  '    default: 0',
  '    description: Start value',
  '  - id: to',
  '    type: number',
  '    description: End value',
  '  - id: tone',
  '    type: enum',
  '    values: [bad, safe, blue]',
  '    default: blue',
  'composition: index.html',
  '',
].join('\n');

describe('parseBlockName', () => {
  it('accepts one- and two-segment slug names', () => {
    expect(parseBlockName('counter')).toEqual({ name: 'counter', segments: ['counter'] });
    expect(parseBlockName('series/counter')).toEqual({
      name: 'series/counter',
      segments: ['series', 'counter'],
    });
    expect(parseBlockName('captions/band-style')).toEqual({
      name: 'captions/band-style',
      segments: ['captions', 'band-style'],
    });
  });

  it('rejects names that could escape the blocks folder or are not slugs', () => {
    for (const badName of [
      '',
      '../escape',
      'series/../counter',
      '/absolute',
      'series/',
      'a/b/c',
      'Series/Counter',
      'has space',
      'under_score',
      '.hidden',
      'trailing-',
      '-leading',
      'double--dash',
    ]) {
      expect(parseBlockName(badName), badName).toBeUndefined();
    }
  });
});

describe('loadBlockManifest', () => {
  it('loads a valid manifest through the block schema', async () => {
    await withTempDir((directory) => {
      const manifestFile = join(directory, 'block.yaml');
      writeFileSync(manifestFile, VALID_MANIFEST_YAML, 'utf8');
      const loaded = loadBlockManifest(manifestFile, {});
      expect(loaded.ok).toBe(true);
      if (loaded.ok) {
        expect(loaded.manifest.name).toBe('series/counter');
        expect(loaded.manifest.variables.map((variable) => variable.id)).toEqual([
          'from',
          'to',
          'tone',
        ]);
      }
    });
  });

  it('reports a broken manifest with precise schema findings', async () => {
    await withTempDir((directory) => {
      const manifestFile = join(directory, 'block.yaml');
      writeFileSync(
        manifestFile,
        [
          'version: 1',
          'name: series/counter',
          'bogus_key: true',
          'layer: [front]',
          'duration: {min_s: 0.6, default: 2}',
          'variables: []',
          'composition: index.html',
          '',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadBlockManifest(manifestFile, {});
      expect(loaded.ok).toBe(false);
      if (!loaded.ok) {
        const codes = loaded.findings.map((item) => item.code);
        // Missing description (CR-E1103) and the unknown key (CR-E1101)
        // must both come back in one load, with file and key path.
        expect(codes).toContain('CR-E1101');
        expect(codes).toContain('CR-E1103');
        const unknownKey = loaded.findings.find((item) => item.code === 'CR-E1101');
        expect(unknownKey?.location?.file).toBe(manifestFile);
        expect(unknownKey?.location?.keyPath).toBe('bogus_key');
        expect(unknownKey?.hint).toContain('bogus_key');
      }
    });
  });

  it('reports a manifest file that cannot be read', async () => {
    await withTempDir((directory) => {
      const missingFile = join(directory, 'no-such-block.yaml');
      const loaded = loadBlockManifest(missingFile, {});
      expect(loaded.ok).toBe(false);
      if (!loaded.ok) {
        expect(loaded.findings.map((item) => item.code)).toEqual(['CR-E8004']);
        expect(loaded.findings[0]?.location?.file).toBe(missingFile);
      }
    });
  });
});

describe('lintManifestSemantics', () => {
  const manifestFile = '/ws/blocks/series/counter/block.yaml';

  it('passes a valid manifest whose name matches its folder', () => {
    expect(lintManifestSemantics(validManifest(), manifestFile, 'series/counter')).toEqual([]);
  });

  it('flags a manifest name that does not match its folder', () => {
    const findings = lintManifestSemantics(
      validManifest({ name: 'series/other' }),
      manifestFile,
      'series/counter',
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('CR-E1104');
    expect(findings[0]?.location?.keyPath).toBe('name');
    expect(findings[0]?.message).toContain('series/other');
    expect(findings[0]?.hint).toContain('series/counter');
  });

  it('flags a name parseBlockName rejects even when it matches its folder', () => {
    // lint must refuse exactly the names `blocks new` refuses, including a
    // three-segment folder name and uppercase names.
    for (const [name, folder] of [
      ['a/b/c', 'a/b/c'],
      ['Series/Counter', 'Series/Counter'],
    ] as const) {
      const findings = lintManifestSemantics(validManifest({ name }), manifestFile, folder);
      const unusable = findings.find((item) => item.message.includes('is not a usable block name'));
      expect(unusable?.code, name).toBe('CR-E1104');
      expect(unusable?.location?.keyPath, name).toBe('name');
      expect(unusable?.message, name).toContain(name);
    }
  });

  it('flags a manifest sitting directly in the blocks root', () => {
    // A block with no folder of its own cannot be found by name, so the
    // root-level layout is refused instead of silently unchecked.
    const findings = lintManifestSemantics(validManifest(), manifestFile, '');
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('CR-E1104');
    expect(findings[0]?.location?.keyPath).toBe('name');
    expect(findings[0]?.message).toContain('directly in the blocks folder');
    expect(findings[0]?.hint).toContain('series/counter');
  });

  it('flags duplicate variable ids, layers, and enum values', () => {
    const findings = lintManifestSemantics(
      validManifest({
        layer: ['front', 'front'],
        variables: [
          { id: 'tone', type: 'enum', values: ['bad', 'bad'], default: 'safe' },
          { id: 'tone', type: 'string' },
        ],
      }),
      manifestFile,
      'series/counter',
    );
    const messages = findings.map((item) => item.message).join('\n');
    expect(messages).toContain("Duplicate layer 'front'");
    expect(messages).toContain("Duplicate variable id 'tone'");
    expect(messages).toContain("Duplicate enum value 'bad'");
    // The enum default 'safe' is not among the declared values.
    expect(messages).toContain("'safe' is not one of the enum values");
    for (const item of findings) {
      expect(item.code).toBe('CR-E1104');
      expect(item.location?.file).toBe(manifestFile);
    }
  });

  it('flags an enum variable without values and values on a non-enum variable', () => {
    const findings = lintManifestSemantics(
      validManifest({
        variables: [
          { id: 'tone', type: 'enum', default: 'blue' },
          { id: 'label', type: 'string', values: ['a'] },
        ],
      }),
      manifestFile,
      'series/counter',
    );
    const messages = findings.map((item) => item.message).join('\n');
    expect(messages).toContain("Enum variable 'tone' declares no values");
    expect(messages).toContain("Variable 'label' lists values but is not an enum");
  });

  it('flags defaults whose type does not match the declared variable type', () => {
    const findings = lintManifestSemantics(
      validManifest({
        variables: [
          { id: 'from', type: 'number', default: 'zero' },
          { id: 'enabled', type: 'boolean', default: 'yes' },
          { id: 'tone', type: 'enum', values: ['bad'], default: 3 },
        ],
      }),
      manifestFile,
      'series/counter',
    );
    const messages = findings.map((item) => item.message).join('\n');
    expect(messages).toContain("Variable 'from' is a number but its default is a string");
    expect(messages).toContain("Variable 'enabled' is a boolean but its default is a string");
    expect(messages).toContain("Variable 'tone' is an enum but its default is a number");
    // A numeric enum default is both a wrong type and not a listed value;
    // either way it must be reported.
    expect(findings.length).toBeGreaterThanOrEqual(3);
  });

  it('flags a numeric default duration below the minimum duration', () => {
    const findings = lintManifestSemantics(
      validManifest({ duration: { min_s: 2, default: 0.5 } }),
      manifestFile,
      'series/counter',
    );
    expect(findings.map((item) => item.message).join('\n')).toContain(
      'Default duration 0.5s is below the minimum duration 2s',
    );
    expect(findings[0]?.location?.keyPath).toBe('duration.default');
  });

  it('flags an empty description and a composition path that escapes the block folder', () => {
    const findings = lintManifestSemantics(
      validManifest({ description: '  ', composition: '../outside.html' }),
      manifestFile,
      'series/counter',
    );
    const messages = findings.map((item) => item.message).join('\n');
    expect(messages).toContain('Description is empty');
    expect(messages).toContain('stay inside its block folder');
  });

  it('flags a composition that is not an HTML file', () => {
    const findings = lintManifestSemantics(
      validManifest({ composition: 'scene.txt' }),
      manifestFile,
      'series/counter',
    );
    expect(findings.map((item) => item.message).join('\n')).toContain('must be an .html file');
  });
});

describe('extractCompositionVariables', () => {
  it('finds data-var bindings, CSS variables, and __CUTWRIGHT__ reads with line numbers', () => {
    const compositionText = [
      '<template>', // line 1
      '  <style>#root{ color: var(--tone); }</style>', // line 2
      '  <h1 data-var-text="title">Hello</h1>', // line 3
      '  <script>', // line 4
      '    const from = window.__CUTWRIGHT__.vars.from;', // line 5
      '    const to = window.__CUTWRIGHT__?.vars?.["to"];', // line 6
      '  </script>', // line 7
      '</template>', // line 8
      '',
    ].join('\n');
    const extraction = extractCompositionVariables(compositionText);
    expect(extraction.uses).toEqual([
      { id: 'from', line: 5 },
      { id: 'title', line: 3 },
      { id: 'to', line: 6 },
      { id: 'tone', line: 2 },
    ]);
    expect(extraction.usesDynamicVariables).toBe(false);
  });

  it('does not count data-composition-variables declarations or data-variable-values keys as uses', () => {
    // Declarations are the composition's interface, not a read: a variable
    // declared there but never bound or read must still report as unused.
    // data-variable-values keys are per-instance values for an embedded
    // child composition, not reads by this block.
    const compositionText = [
      `<div data-composition-variables='[{"id":"headline","type":"string","default":"Hi"}]'>`,
      `  <div data-variable-values='{"count":3}'></div>`,
      '</div>',
      '',
    ].join('\n');
    const extraction = extractCompositionVariables(compositionText);
    expect(extraction.uses).toEqual([]);
    expect(extraction.usesDynamicVariables).toBe(false);
  });

  it('does not count locally defined CSS custom properties as cue variables', () => {
    // A custom property the composition itself defines (in a style rule
    // or an inline style) and then consumes is local styling, not a cue
    // binding: HyperFrames only supplies values for manifest variables,
    // so only the undefined --accent read is a cue-variable use.
    const extraction = extractCompositionVariables(
      [
        '<style>:root { --tone: red; } .a { color: var(--tone); background: var(--accent); }</style>',
        '<p style="--pad: 4px; margin: var(--pad)">x</p>',
        '',
      ].join('\n'),
    );
    expect(extraction.uses).toEqual([{ id: 'accent', line: 1 }]);
    expect(extraction.usesDynamicVariables).toBe(false);
  });

  it('keeps a declared CSS cue variable read with a stylesheet fallback', () => {
    // Regression (Codex R2 finding 5): a cue property declared in
    // data-composition-variables and defined as a stylesheet default
    // is still a cue binding when read through var(--accent, fallback);
    // discarding every read with a matching definition reported it
    // unused. A definition appearing only inside a script string is
    // not a CSS declaration, so --tone stays a cue read, while a
    // property genuinely defined in an inline style stays local.
    const extraction = extractCompositionVariables(
      [
        `<div data-composition-variables='[{"id":"accent","type":"color","default":"#ff5a36"}]'>`,
        '<style>:root { --accent: #0000ff; } .a { background: var(--accent, #ff5a36); color: var(--tone); }</style>',
        '<p style="--pad: 4px; margin: var(--pad)">x</p>',
        '<script>const note = "--tone: red";</script>',
        '',
      ].join('\n'),
    );
    expect(extraction.uses).toEqual([
      { id: 'accent', line: 2 },
      { id: 'tone', line: 2 },
    ]);
    expect(extraction.usesDynamicVariables).toBe(false);
  });

  it('deduplicates repeated uses at the first line', () => {
    const extraction = extractCompositionVariables(
      '<p data-var-text="title">a</p>\n<p data-var-text="title">b</p>\n',
    );
    expect(extraction.uses).toEqual([{ id: 'title', line: 1 }]);
  });

  it('extracts member reads through a bare __CUTWRIGHT__.vars alias as static uses', () => {
    const bareVars = extractCompositionVariables(
      'const vars = window.__CUTWRIGHT__.vars;\nconst v = vars.title;\n',
    );
    expect(bareVars.usesDynamicVariables).toBe(false);
    expect(bareVars.uses).toEqual([{ id: 'title', line: 2 }]);
  });

  it('extracts alias member reads beside a direct read without masking either', () => {
    // The alias member read is static, so both variables count as used and
    // the declared-but-unused check may run on the full set.
    const mixed = extractCompositionVariables(
      [
        'const title = window.__CUTWRIGHT__.vars.title;',
        'const allVars = window.__CUTWRIGHT__.vars;',
        'const other = allVars.other;',
        '',
      ].join('\n'),
    );
    expect(mixed.usesDynamicVariables).toBe(false);
    expect(mixed.uses).toEqual([
      { id: 'other', line: 3 },
      { id: 'title', line: 1 },
    ]);
    const mixedReversed = extractCompositionVariables(
      [
        'const allVars = window.__CUTWRIGHT__.vars;',
        'const title = window.__CUTWRIGHT__?.vars?.title;',
        '',
      ].join('\n'),
    );
    expect(mixedReversed.usesDynamicVariables).toBe(false);
    expect(mixedReversed.uses).toEqual([{ id: 'title', line: 2 }]);
  });

  it('extracts optional-chained __CUTWRIGHT__ reads in both spellings as static uses', () => {
    const extraction = extractCompositionVariables(
      [
        'const a = window.__CUTWRIGHT__?.vars?.title;',
        'const b = window.__CUTWRIGHT__.vars?.count;',
        'const c = window.__CUTWRIGHT__?.vars?.["mode"];',
        '',
      ].join('\n'),
    );
    expect(extraction.usesDynamicVariables).toBe(false);
    expect(extraction.uses).toEqual([
      { id: 'count', line: 2 },
      { id: 'mode', line: 3 },
      { id: 'title', line: 1 },
    ]);
  });

  it('extracts the documented getVariables() destructure as static uses', () => {
    const extraction = extractCompositionVariables(
      [
        'const { title, tone: accent, count = 3 } = window.__hyperframes.getVariables();',
        'el.textContent = title;',
        '',
      ].join('\n'),
    );
    expect(extraction.usesDynamicVariables).toBe(false);
    expect(extraction.uses).toEqual([
      { id: 'count', line: 1 },
      { id: 'title', line: 1 },
      { id: 'tone', line: 1 },
    ]);
  });

  it('extracts a __CUTWRIGHT__.vars destructure as static uses', () => {
    const extraction = extractCompositionVariables(
      'const { title, from } = window.__CUTWRIGHT__?.vars;\n',
    );
    expect(extraction.usesDynamicVariables).toBe(false);
    expect(extraction.uses).toEqual([
      { id: 'from', line: 1 },
      { id: 'title', line: 1 },
    ]);
  });

  it('extracts direct getVariables() member and literal bracket reads', () => {
    const extraction = extractCompositionVariables(
      [
        'const t = window.__hyperframes.getVariables().title;',
        'const m = window.__hyperframes?.getVariables?.()["mode"];',
        '',
      ].join('\n'),
    );
    expect(extraction.usesDynamicVariables).toBe(false);
    expect(extraction.uses).toEqual([
      { id: 'mode', line: 2 },
      { id: 'title', line: 1 },
    ]);
  });

  it('extracts member, literal bracket, and destructure reads through a getVariables() alias', () => {
    const extraction = extractCompositionVariables(
      [
        'const vars = window.__hyperframes.getVariables();',
        'const t = vars.title;',
        'const c = vars["count"];',
        'const { tone } = vars;',
        '',
      ].join('\n'),
    );
    expect(extraction.usesDynamicVariables).toBe(false);
    expect(extraction.uses).toEqual([
      { id: 'count', line: 3 },
      { id: 'title', line: 2 },
      { id: 'tone', line: 4 },
    ]);
  });

  it('marks opaque getVariables() and vars-object uses as dynamic access', () => {
    expect(
      extractCompositionVariables(
        'const vars = window.__hyperframes.getVariables();\nrender(vars);\n',
      ).usesDynamicVariables,
    ).toBe(true);
    expect(
      extractCompositionVariables('render(window.__hyperframes.getVariables());\n')
        .usesDynamicVariables,
    ).toBe(true);
    expect(
      extractCompositionVariables('render(window.__CUTWRIGHT__.vars);\n').usesDynamicVariables,
    ).toBe(true);
  });

  it('marks computed bracket reads and destructure rest as dynamic access', () => {
    const computed = extractCompositionVariables(
      'const vars = window.__hyperframes.getVariables();\nconst v = vars[key];\n',
    );
    expect(computed.usesDynamicVariables).toBe(true);
    expect(computed.uses).toEqual([]);
    const rest = extractCompositionVariables(
      'const { title, ...rest } = window.__hyperframes.getVariables();\n',
    );
    expect(rest.usesDynamicVariables).toBe(true);
    expect(rest.uses).toEqual([{ id: 'title', line: 1 }]);
    const directComputed = extractCompositionVariables(
      'const v = window.__hyperframes.getVariables()[key];\n',
    );
    expect(directComputed.usesDynamicVariables).toBe(true);
  });

  it('marks a dynamic bracket read of __CUTWRIGHT__.vars as dynamic access', () => {
    const extraction = extractCompositionVariables(
      'const key = "title";\nconst value = window.__CUTWRIGHT__.vars[key];\n',
    );
    expect(extraction.usesDynamicVariables).toBe(true);
    expect(extraction.uses).toEqual([]);
  });
});

describe('compositionDeclaredVariables', () => {
  it('maps HyperFrames variable declarations onto manifest variables', () => {
    const compositionText = `<html data-composition-variables='[
        {"id":"title","type":"string","label":"Title","default":"Hello"},
        {"id":"count","type":"number","default":3},
        {"id":"tone","type":"enum","options":[{"value":"bad"},{"value":"safe"}],"default":"safe"},
        {"id":"mystery","type":"weird","default":true}
      ]'>`;
    expect(compositionDeclaredVariables(compositionText)).toEqual([
      { id: 'title', type: 'string', default: 'Hello', description: 'Title' },
      { id: 'count', type: 'number', default: 3 },
      { id: 'tone', type: 'enum', values: ['bad', 'safe'], default: 'safe' },
      // An unrecognised type falls back to string, and a boolean default
      // cannot stay on a string variable, so it is dropped instead of
      // generating a manifest this package would itself lint-fail.
      { id: 'mystery', type: 'string' },
    ]);
  });

  it('extracts string name and url defaults for font and image declarations', () => {
    const compositionText = `<html data-composition-variables='[
        {"id":"fontFamily","type":"font","default":{"name":"Inter","source":"google"}},
        {"id":"fontName","type":"font","default":"Inter"},
        {"id":"logo","type":"image","default":{"url":"logo.png","alt":"Logo"}}
      ]'>`;
    const variables = compositionDeclaredVariables(compositionText);
    expect(variables).toEqual([
      { id: 'fontFamily', type: 'string', default: 'Inter' },
      { id: 'fontName', type: 'string', default: 'Inter' },
      { id: 'logo', type: 'string', default: 'logo.png' },
    ]);
    const findings = lintManifestSemantics(
      validManifest({ variables }),
      '/ws/blocks/series/counter/block.yaml',
      'series/counter',
    );
    expect(findings).toEqual([]);
  });

  it('returns no declarations when the composition declares none or the JSON is broken', () => {
    expect(compositionDeclaredVariables('<p>plain</p>')).toEqual([]);
    expect(compositionDeclaredVariables(`<p data-composition-variables='not json'></p>`)).toEqual(
      [],
    );
  });
});

describe('scaffold generation', () => {
  it('builds a manifest that passes semantic lint for its folder', () => {
    const manifest = scaffoldBlockManifest('series/counter');
    expect(manifest.name).toBe('series/counter');
    expect(manifest.composition).toBe('index.html');
    expect(manifest.variables.map((variable) => variable.id)).toEqual(['title']);
    expect(
      lintManifestSemantics(manifest, '/ws/blocks/series/counter/block.yaml', 'series/counter'),
    ).toEqual([]);
  });

  it('builds a standalone composition that uses exactly the scaffolded variables', () => {
    const manifest = scaffoldBlockManifest('series/counter');
    const html = scaffoldCompositionHtml('series/counter', manifest);
    expect(html).toContain('data-composition-id="series-counter"');
    expect(html).toContain('data-var-text="title"');
    const extraction = extractCompositionVariables(html);
    expect(extraction.uses.map((use) => use.id)).toEqual(['title']);
    expect(compositionDeclaredVariables(html).map((variable) => variable.id)).toEqual(['title']);
  });
});

describe('malformed composition data', () => {
  it('names null and array defaults in type findings', () => {
    const findings = lintManifestSemantics(
      validManifest({
        variables: [
          { id: 'from', type: 'number', default: null },
          { id: 'label', type: 'string', default: ['a'] },
        ],
      }),
      '/ws/blocks/series/counter/block.yaml',
      'series/counter',
    );
    const messages = findings.map((item) => item.message).join('\n');
    expect(messages).toContain('its default is null');
    expect(messages).toContain('its default is an array');
  });

  it('ignores broken JSON variable attributes instead of throwing', () => {
    const extraction = extractCompositionVariables(
      [
        `<p data-var-text="   ">blank</p>`,
        `<div data-composition-variables='not json'></div>`,
        `<div data-composition-variables='{"id":"x"}'></div>`,
        `<div data-variable-values='[1, 2]'></div>`,
        `<div data-variable-values='{broken'></div>`,
        '',
      ].join('\n'),
    );
    expect(extraction.uses).toEqual([]);
    expect(extraction.usesDynamicVariables).toBe(false);
  });

  it('skips non-object and id-less variable declarations', () => {
    const declarations = compositionDeclaredVariables(
      `<html data-composition-variables='["text", {"type":"string"}, {"id":"ok","type":"number"}]'>`,
    );
    expect(declarations).toEqual([{ id: 'ok', type: 'number' }]);
    expect(compositionDeclaredVariables(`<html data-composition-variables='{"id":"x"}'>`)).toEqual(
      [],
    );
  });
});

describe('findNondeterministicCompositionUses', () => {
  it('flags Math.random with its line', () => {
    const uses = findNondeterministicCompositionUses(
      ['<script>', 'const jitter = Math.random() * 4;', '</script>', ''].join('\n'),
    );
    expect(uses).toEqual([{ api: 'Math.random', line: 2 }]);
  });

  it('flags every wall-clock API with its line', () => {
    const uses = findNondeterministicCompositionUses(
      [
        '<script>', // line 1
        'const startedAt = Date.now();', // line 2
        'const birthday = new Date(2024, 0, 1);', // line 3
        'const elapsed = performance.now();', // line 4
        '</script>',
        '',
      ].join('\n'),
    );
    expect(uses).toEqual([
      { api: 'Date.now', line: 2 },
      { api: 'new Date', line: 3 },
      { api: 'performance.now', line: 4 },
    ]);
  });

  it('flags the bare Date() call and does not double-report new Date()', () => {
    // Regression (P5.02 review finding 7): the task's "no Date"
    // bullet covers the bare call form, and new Date() contains
    // that shape, so it must report once as new Date.
    const uses = findNondeterministicCompositionUses(
      [
        '<script>', // line 1
        'const nowText = Date();', // line 2
        'const birthday = new Date(2024, 0, 1);', // line 3
        '</script>',
        '',
      ].join('\n'),
    );
    expect(uses).toEqual([
      { api: 'Date()', line: 2 },
      { api: 'new Date', line: 3 },
    ]);
  });

  it('returns nothing for frame-derived compositions', () => {
    const uses = findNondeterministicCompositionUses(
      [
        '<script>',
        'const frame = window.__CUTWRIGHT__.frame;',
        'const seeded = seededRandom(frame)();',
        'const myRandomHelper = () => 0.5;',
        '</script>',
        '',
      ].join('\n'),
    );
    expect(uses).toEqual([]);
  });

  it('does not flag longer identifiers that merely contain the names', () => {
    const uses = findNondeterministicCompositionUses(
      ['const value = myMath.random();', 'const other = update.now();', ''].join('\n'),
    );
    expect(uses).toEqual([]);
  });

  it('orders multiple uses on one line by position', () => {
    const uses = findNondeterministicCompositionUses('Math.random(); Date.now();\n');
    expect(uses).toEqual([
      { api: 'Math.random', line: 1 },
      { api: 'Date.now', line: 1 },
    ]);
  });

  it('ignores inert text, comments, and strings that merely mention banned APIs', () => {
    // Regression: the scan used to run over the whole document text, so
    // prose explaining the ban (or a comment, or a string) flagged a
    // clean block. Only executable script code counts.
    const uses = findNondeterministicCompositionUses(
      [
        '<p>Never call Math.random or Date.now here; fetch() and setTimeout are banned too.</p>',
        '<!-- an HTML comment mentioning performance.now() -->',
        '<script>',
        'const label = "setTimeout(fetch())";',
        '// Date.now() in a line comment',
        '/* Math.random() in a block comment */',
        "const note = 'new Date()';",
        'const frame = window.__CUTWRIGHT__.frame;',
        '</script>',
        '',
      ].join('\n'),
    );
    expect(uses).toEqual([]);
  });

  it('flags network and timer calls in executable script code at their lines', () => {
    const uses = findNondeterministicCompositionUses(
      [
        '<script>', // line 1
        "const response = fetch('/api/items');", // line 2
        'setTimeout(tick, 16);', // line 3
        'const retry = window.setInterval(tick, 250);', // line 4
        'const socket = new WebSocket(url);', // line 5
        '</script>',
        '',
      ].join('\n'),
    );
    expect(uses).toEqual([
      { api: 'fetch', line: 2 },
      { api: 'setTimeout', line: 3 },
      { api: 'setInterval', line: 4 },
      { api: 'WebSocket', line: 5 },
    ]);
  });

  it('scans template interpolations and referenced scripts, not literal text', () => {
    const inlineUses = findNondeterministicCompositionUses(
      [
        '<script>',
        'const text = `setTimeout is banned ${fetch("/api")}`;',
        'const pattern = /fetch\\(setTimeout/;',
        'const share = total / count; fetch("/after");',
        '</script>',
        '',
      ].join('\n'),
    );
    // The template literal text and the regex literal merely mention the
    // APIs; the interpolation and the call after a division are code.
    expect(inlineUses).toEqual([
      { api: 'fetch', line: 2 },
      { api: 'fetch', line: 4 },
    ]);
    const referencedUses = findNondeterministicCompositionUses(
      '<script src="motion.js"></script>\n',
      [{ file: '/blocks/series/counter/motion.js', text: 'const frame = 1;\nfetch("/api");\n' }],
    );
    expect(referencedUses).toEqual([
      { api: 'fetch', line: 2, file: '/blocks/series/counter/motion.js' },
    ]);
  });

  it('ignores script tags inside HTML comments', () => {
    // Regression (Codex R2 finding 3): a commented-out script tag is
    // inert markup, so it must produce neither a remote-script
    // reference nor a nondeterministic API finding, while a real
    // script after the comment is still scanned.
    const compositionText = [
      '<!-- <script src="https://example.invalid/evil.js"></script> -->',
      '<!-- <script>Math.random();</script> -->',
      '<script>const frame = 1;</script>',
      '',
    ].join('\n');
    expect(compositionExternalScripts(compositionText)).toEqual([]);
    expect(findNondeterministicCompositionUses(compositionText)).toEqual([]);
  });
});
