import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  FINDING_CODE_RANGES,
  FINDINGS,
  CutwrightError,
  FindingSchema,
  LocationSchema,
  finding,
  notImplemented,
  parsedFindingToFinding,
  stripUndefinedValues,
} from '../src/index.js';
import type { Frame } from '../src/index.js';

/**
 * Repository root, resolved from this test file (`packages/core/test/`)
 * so the source scan below works from any Vitest working directory.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Codes that must be registered: every `CR-` code named in
 * `plan/tasks/P1.md` and `plan/architecture.md` section 4 (registered by
 * P1.03), the Lane B codes named in `plan/tasks/P2.md` (R-10, registered
 * by P1.08), the P1.08 cache codes `CR-E4501` to `CR-E4504`, plus
 * `CR-E0002`, the internal code `finding()` throws for an unknown code.
 */
const expectedRegisteredCodes = [
  'CR-E0001',
  'CR-E0002',
  'CR-E1001',
  'CR-E1101',
  'CR-E1102',
  'CR-E1103',
  'CR-E1104',
  'CR-E1105',
  'CR-E1106',
  'CR-E1201',
  'CR-E1202',
  'CR-E1203',
  'CR-E2001',
  'CR-E2002',
  'CR-E3001',
  'CR-E3002',
  'CR-E3003',
  'CR-E3101',
  'CR-E4101',
  'CR-E4201',
  'CR-E4202',
  'CR-E4301',
  'CR-E4401',
  'CR-E4501',
  'CR-E4502',
  'CR-E4503',
  'CR-E4504',
  'CR-E9101',
  'CR-I3001',
  'CR-W5101',
] as const;

/**
 * Collects every source file with one extension under a directory,
 * recursively.
 *
 * @param directory - Directory to walk.
 * @param extension - File suffix to collect, such as `.ts` or `.py`.
 * @returns Sorted absolute paths of the matching files below it.
 */
function collectSourceFiles(directory: string, extension: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(entryPath, extension));
    } else if (entry.isFile() && entry.name.endsWith(extension)) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

/**
 * Collects every TypeScript file under one directory, recursively.
 *
 * @param directory - Directory to walk.
 * @returns Sorted absolute paths of the `.ts` files below it.
 */
function collectTypeScriptFiles(directory: string): string[] {
  return collectSourceFiles(directory, '.ts');
}

/**
 * Collects the TypeScript source files of every package the registry
 * scan covers. Package `node_modules` folders are never entered because
 * only each package's `src/` folder is walked.
 *
 * @returns Sorted absolute paths of all package source files.
 */
function packageSourceFiles(): string[] {
  const packagesDirectory = join(repoRoot, 'packages');
  const files: string[] = [];
  for (const entry of readdirSync(packagesDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const sourceDirectory = join(packagesDirectory, entry.name, 'src');
    if (existsSync(sourceDirectory)) {
      files.push(...collectTypeScriptFiles(sourceDirectory));
    }
  }
  return files.sort();
}

/**
 * Collects the Python source files whose emitted finding codes the
 * registry must cover (fix round, finding 9): every tool's `src/`
 * tree plus the shared bridge package, test folders excluded (they
 * legitimately carry fake codes such as `CR-I0001`).
 *
 * @returns Sorted absolute paths of all Python package sources.
 */
function pythonSourceFiles(): string[] {
  const files: string[] = [];
  const toolsDirectory = join(repoRoot, 'py', 'tools');
  for (const entry of readdirSync(toolsDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const sourceDirectory = join(toolsDirectory, entry.name, 'src');
    if (existsSync(sourceDirectory)) {
      files.push(...collectSourceFiles(sourceDirectory, '.py'));
    }
  }
  const bridgeSourceDirectory = join(repoRoot, 'py', 'cutwright_py', 'src');
  if (existsSync(bridgeSourceDirectory)) {
    files.push(...collectSourceFiles(bridgeSourceDirectory, '.py'));
  }
  return files.sort();
}

/**
 * Scans every TypeScript and Python package source file for
 * finding-code literals, so a code a Python tool emits over the
 * bridge must be registered and documented exactly like a
 * TypeScript one.
 *
 * @returns The distinct `CR-E####`, `CR-W####` and `CR-I####` codes used.
 */
function scannedFindingCodes(): Set<string> {
  const codePattern = /CR-[EWI]\d{4}/g;
  const codes = new Set<string>();
  for (const file of [...packageSourceFiles(), ...pythonSourceFiles()]) {
    for (const match of readFileSync(file, 'utf8').matchAll(codePattern)) {
      codes.add(match[0]);
    }
  }
  return codes;
}

describe('finding code registry (P1.03)', () => {
  it('registers every code named in plan/tasks/P1.md and architecture section 4', () => {
    for (const code of expectedRegisteredCodes) {
      const entry = FINDINGS[code];
      expect(entry, code).toBeDefined();
      expect(entry?.title.trim(), code).not.toBe('');
      expect(entry?.hint.trim(), code).not.toBe('');
    }
  });

  it('keeps an entry severity in step with its code prefix', () => {
    const severityByPrefix: Record<string, string> = {
      E: 'error',
      W: 'warning',
      I: 'info',
    };
    for (const [code, entry] of Object.entries(FINDINGS)) {
      expect(code, code).toMatch(/^CR-[EWI]\d{4}$/);
      expect(entry.severity, code).toBe(severityByPrefix[code[3] ?? '']);
      expect(entry.title.trim(), code).not.toBe('');
      expect(entry.hint.trim(), code).not.toBe('');
    }
  });

  it('documents the E0xxx to E9xxx code ranges, shared by the W and I prefixes', () => {
    expect(FINDING_CODE_RANGES).toEqual([
      { range: 'E0xxx', category: 'Internal' },
      { range: 'E1xxx', category: 'Schema and lint' },
      { range: 'E2xxx', category: 'Bridge and processes' },
      { range: 'E3xxx', category: 'Media' },
      { range: 'E4xxx', category: 'Graph, cache and run' },
      { range: 'E5xxx', category: 'Text and captions' },
      { range: 'E6xxx', category: 'Graphics and render' },
      { range: 'E7xxx', category: 'QA' },
      { range: 'E8xxx', category: 'CLI and usage' },
      { range: 'E9xxx', category: 'Machine and doctor' },
    ]);
  });

  it('has a registry entry and a docs page for every code literal in package sources', () => {
    const sourceFiles = packageSourceFiles();
    expect(sourceFiles.length).toBeGreaterThan(0);

    const scannedCodes = scannedFindingCodes();
    expect(scannedCodes.size).toBeGreaterThan(0);

    const missingFromRegistry = [...scannedCodes]
      .filter((code) => FINDINGS[code] === undefined)
      .sort();
    expect(missingFromRegistry).toEqual([]);

    const findingsDocsDirectory = join(repoRoot, 'docs', 'findings');
    const missingDocs = [...scannedCodes]
      .filter((code) => !existsSync(join(findingsDocsDirectory, `${code}.md`)))
      .sort();
    expect(missingDocs).toEqual([]);

    const undocumentedRegisteredCodes = Object.keys(FINDINGS)
      .filter((code) => !existsSync(join(findingsDocsDirectory, `${code}.md`)))
      .sort();
    expect(undocumentedRegisteredCodes).toEqual([]);

    const index = readFileSync(join(findingsDocsDirectory, 'README.md'), 'utf8');
    for (const code of scannedCodes) {
      expect(index, code).toContain(code);
    }
    for (const code of Object.keys(FINDINGS)) {
      expect(index, code).toContain(code);
    }
  });

  it('registers every code literal in the Python tool sources', () => {
    // Parity guard (reviews P6.02): the scan above covers TypeScript
    // package sources only, so a mistyped code in any Python tool
    // would stay green until runtime. Every tool's Python sources
    // must satisfy the same registry, docs page and index rules as
    // every TS literal.
    const toolsDirectory = join(repoRoot, 'py', 'tools');
    const pythonFiles: string[] = [];
    for (const entry of readdirSync(toolsDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const sourceDirectory = join(toolsDirectory, entry.name, 'src');
      if (existsSync(sourceDirectory)) {
        pythonFiles.push(...collectSourceFiles(sourceDirectory, '.py'));
      }
    }
    pythonFiles.sort();
    expect(pythonFiles.length).toBeGreaterThan(0);

    const codePattern = /CR-[EWI]\d{4}/g;
    const pythonCodes = new Set<string>();
    for (const file of pythonFiles) {
      for (const match of readFileSync(file, 'utf8').matchAll(codePattern)) {
        pythonCodes.add(match[0]);
      }
    }
    expect(pythonCodes.size).toBeGreaterThan(0);

    const missingFromRegistry = [...pythonCodes]
      .filter((code) => FINDINGS[code] === undefined)
      .sort();
    expect(missingFromRegistry).toEqual([]);

    const findingsDocsDirectory = join(repoRoot, 'docs', 'findings');
    const missingDocs = [...pythonCodes]
      .filter((code) => !existsSync(join(findingsDocsDirectory, `${code}.md`)))
      .sort();
    expect(missingDocs).toEqual([]);

    const index = readFileSync(join(findingsDocsDirectory, 'README.md'), 'utf8');
    for (const code of pythonCodes) {
      expect(index, code).toContain(code);
    }
  });
});

describe('finding(code, overrides)', () => {
  it('fills message, hint, severity and docs from the registry by default', () => {
    const entry = FINDINGS['CR-E1101'];
    expect(entry).toBeDefined();

    const built = finding('CR-E1101');

    expect(built).toEqual({
      code: 'CR-E1101',
      severity: entry?.severity,
      message: entry?.title,
      hint: entry?.hint,
      docs: 'docs/findings/CR-E1101.md',
    });
    expect(built.location).toBeUndefined();
    expect(built.data).toBeUndefined();
  });

  it('lets overrides replace the defaults and carries location and data', () => {
    const frame = 90 as Frame;

    const built = finding('CR-E1101', {
      severity: 'warning',
      message: 'The key "fpss" is not known here.',
      hint: 'Rename "fpss" to "fps".',
      location: {
        file: 'presets/demo/reel.yaml',
        line: 12,
        column: 3,
        keyPath: 'format.fpss',
        frame,
        seconds: 3,
        node: 'captions',
        selector: '#title',
      },
      docs: 'docs/findings/CR-E1101.md#fpss',
      data: { suggestion: 'fps' },
    });

    expect(built).toEqual({
      code: 'CR-E1101',
      severity: 'warning',
      message: 'The key "fpss" is not known here.',
      hint: 'Rename "fpss" to "fps".',
      location: {
        file: 'presets/demo/reel.yaml',
        line: 12,
        column: 3,
        keyPath: 'format.fpss',
        frame,
        seconds: 3,
        node: 'captions',
        selector: '#title',
      },
      docs: 'docs/findings/CR-E1101.md#fpss',
      data: { suggestion: 'fps' },
    });
  });

  it('throws CR-E0002 naming the requested code for an unknown code', () => {
    let caughtError: unknown = null;
    try {
      finding('CR-E9999');
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(CutwrightError);
    if (caughtError instanceof CutwrightError) {
      expect(caughtError.finding.code).toBe('CR-E0002');
      expect(caughtError.finding.severity).toBe('error');
      expect(caughtError.finding.message).toContain('CR-E9999');
      expect(caughtError.finding.hint).toBe(FINDINGS['CR-E0002']?.hint);
      expect(caughtError.finding.docs).toBe('docs/findings/CR-E0002.md');
      expect(caughtError.finding.data).toEqual({ requestedCode: 'CR-E9999' });
      expect(caughtError.message).toBe(caughtError.finding.message);
    }
  });

  it('throws CR-E0002 for a code outside the CR shape as well', () => {
    expect(() => finding('not-a-finding-code')).toThrow(CutwrightError);
    expect(() => finding('not-a-finding-code')).toThrow('not-a-finding-code');
  });

  it('points the not-implemented stub finding at its docs page', () => {
    const stub = notImplemented('demoOperation');

    expect(stub.code).toBe('CR-E0001');
    expect(stub.message).toContain('demoOperation');
    expect(stub.docs).toBe('docs/findings/CR-E0001.md');
    expect(stub.hint).toBe(FINDINGS['CR-E0001']?.hint);
  });
});

describe('CutwrightError', () => {
  it('carries its finding, message and root cause to the CLI renderer', () => {
    const built = finding('CR-E1102', { message: 'The value has the wrong type.' });
    const rootCause = new TypeError('expected a number');

    const error = new CutwrightError(built, { cause: rootCause });

    expect(error).toBeInstanceOf(Error);
    expect(error.finding).toBe(built);
    expect(error.message).toBe('The value has the wrong type.');
    expect(error.name).toBe('CutwrightError');
    expect(error.cause).toBe(rootCause);
  });
});

describe('FindingSchema and LocationSchema', () => {
  it('parses a full finding with a frame location at a boundary', () => {
    const parsed = FindingSchema.parse({
      code: 'CR-E1101',
      severity: 'error',
      message: 'The key "fpss" is not known here.',
      hint: 'Rename "fpss" to "fps".',
      location: {
        file: 'presets/demo/reel.yaml',
        line: 12,
        column: 3,
        keyPath: 'format.fpss',
        frame: 90,
        seconds: 3,
        node: 'captions',
        selector: '#title',
      },
      docs: 'docs/findings/CR-E1101.md',
      data: { suggestion: 'fps' },
    });

    expect(parsed).toEqual({
      code: 'CR-E1101',
      severity: 'error',
      message: 'The key "fpss" is not known here.',
      hint: 'Rename "fpss" to "fps".',
      location: {
        file: 'presets/demo/reel.yaml',
        line: 12,
        column: 3,
        keyPath: 'format.fpss',
        frame: 90,
        seconds: 3,
        node: 'captions',
        selector: '#title',
      },
      docs: 'docs/findings/CR-E1101.md',
      data: { suggestion: 'fps' },
    });
  });

  it('parses a minimal finding and a minimal location', () => {
    expect(
      FindingSchema.parse({
        code: 'CR-W1101',
        severity: 'warning',
        message: 'Something is off.',
        hint: 'Fix it.',
      }),
    ).toEqual({
      code: 'CR-W1101',
      severity: 'warning',
      message: 'Something is off.',
      hint: 'Fix it.',
    });
    expect(LocationSchema.parse({})).toEqual({});
    expect(LocationSchema.parse({ seconds: 1.5 })).toEqual({ seconds: 1.5 });
  });

  it('rejects malformed findings and locations', () => {
    const badFindings: unknown[] = [
      { code: 'E1101', severity: 'error', message: 'Wrong.', hint: 'Fix it.' },
      { code: 'CR-E1101', severity: 'fatal', message: 'Wrong.', hint: 'Fix it.' },
      { code: 'CR-E1101', severity: 'error', hint: 'Fix it.' },
      { code: 'CR-E1101', severity: 'error', message: 'Wrong.' },
      { code: 'CR-E1101', severity: 'error', message: 'Wrong.', hint: 'Fix it.', extra: true },
      {
        code: 'CR-E1101',
        severity: 'error',
        message: 'Wrong.',
        hint: 'Fix it.',
        location: { frame: -1 },
      },
      {
        code: 'CR-E1101',
        severity: 'error',
        message: 'Wrong.',
        hint: 'Fix it.',
        location: { frame: 1.5 },
      },
    ];
    for (const badFinding of badFindings) {
      expect(FindingSchema.safeParse(badFinding).success).toBe(false);
    }

    const badLocations: unknown[] = [
      { line: 0 },
      { line: 1.5 },
      { column: -2 },
      { seconds: -1 },
      { file: '' },
      { surprise: 'key' },
    ];
    for (const badLocation of badLocations) {
      expect(LocationSchema.safeParse(badLocation).success).toBe(false);
    }
  });
});

describe('parsedFindingToFinding and stripUndefinedValues (round 3, finding 7)', () => {
  it('strips undefined fields generically instead of copying each Location field', () => {
    // The parsed location carries every absent optional as present-but-
    // undefined; conversion must drop those keys without naming fields,
    // so a future Location field survives untouched.
    const parsed = FindingSchema.parse({
      code: 'CR-E1101',
      severity: 'error',
      message: 'Something is off.',
      hint: 'Fix it.',
      location: { file: 'edit.yaml', frame: 90 },
    });
    const converted = parsedFindingToFinding(parsed);
    expect(converted.location).toEqual({ file: 'edit.yaml', frame: 90 });
    expect(converted.location).not.toHaveProperty('line');
    expect(converted).not.toHaveProperty('docs');
    expect(converted).not.toHaveProperty('data');
  });

  it('keeps every set location and data field', () => {
    const parsed = FindingSchema.parse({
      code: 'CR-E1101',
      severity: 'error',
      message: 'Something is off.',
      hint: 'Fix it.',
      location: { node: 'punch', seconds: 1.5 },
      docs: 'docs/findings/CR-E1101.md',
      data: { nested: { present: true } },
    });
    const converted = parsedFindingToFinding(parsed);
    expect(converted.location).toEqual({ node: 'punch', seconds: 1.5 });
    expect(converted.docs).toBe('docs/findings/CR-E1101.md');
    expect(converted.data).toEqual({ nested: { present: true } });
  });

  it('strips undefined values recursively through objects and arrays', () => {
    expect(
      stripUndefinedValues({ keep: 1, drop: undefined, list: [{ drop: undefined, keep: 2 }, 3] }),
    ).toEqual({ keep: 1, list: [{ keep: 2 }, 3] });
    expect(stripUndefinedValues('text')).toBe('text');
    expect(stripUndefinedValues(0)).toBe(0);
    expect(stripUndefinedValues(undefined)).toBeUndefined();
    expect(stripUndefinedValues(null)).toBeNull();
  });

  it('passes non-plain objects through unchanged instead of rebuilding them (round 4, finding 4)', () => {
    // A Date or class instance rebuilt key by key loses its prototype
    // and methods; only plain objects and arrays are walked, every
    // other value keeps its identity so parsed data stays as parsed.
    class Marker {
      constructor(readonly at: Date) {}
    }
    const when = new Date('2026-12-11T00:00:00.000Z');
    const marker = new Marker(when);
    const cleaned = stripUndefinedValues({
      marker,
      drop: undefined,
      list: [marker, when],
    }) as { marker: Marker; list: [Marker, Date] };
    expect(cleaned.marker).toBe(marker);
    expect(cleaned.list[0]).toBe(marker);
    expect(cleaned.list[1]).toBe(when);
    expect(cleaned).not.toHaveProperty('drop');
  });

  it('does not loop on a cyclic plain object (round 4, finding 4)', () => {
    // Parsed JSON can never cycle, but the exported helper must not
    // hang if a future caller hands it one: the cyclic branch passes
    // through and every other field is still cleaned.
    const cyclic: Record<string, unknown> = { keep: 1, drop: undefined };
    cyclic.self = cyclic;
    const cleaned = stripUndefinedValues(cyclic) as Record<string, unknown>;
    expect(cleaned.keep).toBe(1);
    expect(cleaned).not.toHaveProperty('drop');
    // The cyclic branch passes through with identity intact: an
    // implementation that truncated the cycle to an empty object (or
    // dropped it) would still satisfy the two assertions above.
    expect(cleaned.self).toBe(cyclic);
  });

  it('keeps a parsed __proto__ entry as an own property without touching the prototype', () => {
    // Parsed JSON can carry an own `__proto__` key. Key assignment
    // would invoke the Object.prototype setter instead of creating
    // that own property, dropping the entry and replacing the rebuilt
    // object's prototype, so the rebuild must create data properties.
    const parsed: unknown = JSON.parse('{"__proto__":{"polluted":true},"keep":1,"nil":null}');
    const cleaned = stripUndefinedValues(parsed) as Record<string, unknown>;
    expect(Object.hasOwn(cleaned, '__proto__')).toBe(true);
    expect(cleaned.__proto__).toEqual({ polluted: true });
    expect(cleaned.keep).toBe(1);
    expect(cleaned.nil).toBeNull();
    expect(Object.getPrototypeOf(cleaned)).toBe(Object.prototype);
    expect(Object.prototype).not.toHaveProperty('polluted');
  });
});
