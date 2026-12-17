import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Contract tests for task P0.07 licence checks (constitution C6, rulings
 * R-04 and R-06): the pure checkers in `scripts/check-licences.mjs` must fail
 * fake GPL packages and banned Remotion packages, pass allowed licences, and
 * the real CLI must pass against the installed dependency tree.
 *
 * The checker module is loaded by URL and narrowed from `unknown` because the
 * strict TypeScript config cannot type a bare `.mjs` import (TS7016).
 */

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Parsed shape of `scripts/licences.allow.json` used by these tests. */
interface LicenceAllowList {
  allowedLicences: string[];
  bannedPackagePatterns: string[];
  ignoredPackages: string[];
  packageLicences: Record<string, string>;
}

/** One licence violation reported by the pure checkers. */
interface LicenceViolation {
  source: string;
  packageName: string;
  licence: string;
  reason: string;
}

/** Signature shared by the node and python licence checkers. */
type CheckLicences = (data: unknown, allow: LicenceAllowList) => LicenceViolation[];

/** Narrowed type of the dynamically loaded `scripts/check-licences.mjs`. */
interface LicenceCheckerModule {
  checkNodeLicences: CheckLicences;
  checkPythonLicences: CheckLicences;
  isLicenceExpressionAllowed: (expression: string, allow: LicenceAllowList) => boolean;
}

/**
 * Narrow an unknown JSON value to a plain record.
 *
 * @param value - The value to check.
 * @param label - Human-readable name used in the failure message.
 * @returns The value as a record.
 */
function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object, got: ${JSON.stringify(value)}`);
  }
  return value as Record<string, unknown>;
}

/**
 * Narrow an unknown JSON value to a string array.
 *
 * @param value - The value to check.
 * @param label - Human-readable name used in the failure message.
 * @returns The value as a string array.
 */
function asStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${label} must be an array of strings, got: ${JSON.stringify(value)}`);
  }
  return value as string[];
}

/**
 * Parse and structurally validate `scripts/licences.allow.json`.
 *
 * @param value - The parsed JSON value.
 * @returns The validated allowlist.
 */
function parseAllowList(value: unknown): LicenceAllowList {
  const record = asRecord(value, 'licences.allow.json');
  const packageLicencesRecord =
    record.packageLicences === undefined
      ? {}
      : asRecord(record.packageLicences, 'licences.allow.json packageLicences');
  const packageLicences: Record<string, string> = {};
  for (const [name, expression] of Object.entries(packageLicencesRecord)) {
    if (typeof expression !== 'string') {
      throw new Error(`licences.allow.json packageLicences.${name} must be a string`);
    }
    packageLicences[name] = expression;
  }
  return {
    allowedLicences: asStringArray(record.allowedLicences, 'allowedLicences'),
    bannedPackagePatterns: asStringArray(record.bannedPackagePatterns, 'bannedPackagePatterns'),
    ignoredPackages: asStringArray(record.ignoredPackages, 'ignoredPackages'),
    packageLicences,
  };
}

/** The committed allowlist every fake-data case below is checked against. */
const allowList = parseAllowList(
  JSON.parse(readFileSync(join(repoRoot, 'scripts', 'licences.allow.json'), 'utf8')) as unknown,
);

/**
 * Load `scripts/check-licences.mjs` by URL and narrow its exports. Loading by
 * URL with a computed specifier avoids TS7016 for the untyped `.mjs` import
 * under the strict root tsconfig.
 *
 * @returns The narrowed checker module.
 */
async function loadLicenceCheckerModule(): Promise<LicenceCheckerModule> {
  const moduleUrl = new URL('../check-licences.mjs', import.meta.url).href;
  const loaded: unknown = await import(/* @vite-ignore */ moduleUrl);
  const record = asRecord(loaded, 'check-licences.mjs module');
  const { checkNodeLicences, checkPythonLicences, isLicenceExpressionAllowed } = record;
  if (
    typeof checkNodeLicences !== 'function' ||
    typeof checkPythonLicences !== 'function' ||
    typeof isLicenceExpressionAllowed !== 'function'
  ) {
    throw new Error(
      'check-licences.mjs must export checkNodeLicences, checkPythonLicences and ' +
        'isLicenceExpressionAllowed functions',
    );
  }
  return {
    checkNodeLicences: checkNodeLicences as CheckLicences,
    checkPythonLicences: checkPythonLicences as CheckLicences,
    isLicenceExpressionAllowed:
      isLicenceExpressionAllowed as LicenceCheckerModule['isLicenceExpressionAllowed'],
  };
}

describe('scripts/licences.allow.json', () => {
  it('allows the constitution C6 licences plus PSF-2.0 and BlueOak-1.0.0', () => {
    const requiredLicences = [
      'MIT',
      'ISC',
      'BSD-2-Clause',
      'BSD-3-Clause',
      '0BSD',
      'Apache-2.0',
      'Unlicense',
      'CC0-1.0',
      'OFL-1.1',
      'MPL-2.0',
      'PSF-2.0',
      'BlueOak-1.0.0',
    ];
    for (const licence of requiredLicences) {
      expect(allowList.allowedLicences, `allowlist must include ${licence}`).toContain(licence);
    }
  });

  it('bans remotion and every @remotion package', () => {
    expect(allowList.bannedPackagePatterns).toEqual(['^remotion$', '^@remotion/']);
  });
});

describe('checkNodeLicences', () => {
  it('fails a fake GPL-3.0-only package', async () => {
    const checker = await loadLicenceCheckerModule();
    const violations = checker.checkNodeLicences(
      [{ name: 'evil-gpl', license: 'GPL-3.0-only' }],
      allowList,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.packageName).toBe('evil-gpl');
    expect(violations[0]?.licence).toContain('GPL-3.0-only');
    expect(violations[0]?.reason).toBe('licence-not-allowed');
  });

  it('fails a fake GPL package in real pnpm dict shape', async () => {
    const checker = await loadLicenceCheckerModule();
    const violations = checker.checkNodeLicences(
      {
        'GPL-3.0-only': [{ name: 'evil-gpl', versions: ['1.0.0'], license: 'GPL-3.0-only' }],
      },
      allowList,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.packageName).toBe('evil-gpl');
  });

  it('fails fake @remotion/player even with the MIT licence', async () => {
    const checker = await loadLicenceCheckerModule();
    const violations = checker.checkNodeLicences(
      [{ name: '@remotion/player', license: 'MIT' }],
      allowList,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.packageName).toBe('@remotion/player');
    expect(violations[0]?.reason).toBe('banned-package');
  });

  it('fails the bare remotion package even with an allowed licence', async () => {
    const checker = await loadLicenceCheckerModule();
    const violations = checker.checkNodeLicences(
      [{ name: 'remotion', license: 'Apache-2.0' }],
      allowList,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.reason).toBe('banned-package');
  });

  it('passes MIT and Apache-2.0 packages', async () => {
    const checker = await loadLicenceCheckerModule();
    const violations = checker.checkNodeLicences(
      [
        { name: 'some-mit-package', license: 'MIT' },
        { name: 'some-apache-package', license: 'Apache-2.0' },
      ],
      allowList,
    );
    expect(violations).toEqual([]);
  });

  it('passes an OR expression when one branch is allowed and fails when none is', async () => {
    const checker = await loadLicenceCheckerModule();
    expect(
      checker.checkNodeLicences(
        [{ name: 'dual-licence', license: 'GPL-3.0-only OR MIT' }],
        allowList,
      ),
    ).toEqual([]);
    const violations = checker.checkNodeLicences(
      [{ name: 'copyleft-only', license: 'GPL-3.0-only OR LGPL-2.1-only' }],
      allowList,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.packageName).toBe('copyleft-only');
  });

  it('fails an AND expression when any branch is not allowed', async () => {
    const checker = await loadLicenceCheckerModule();
    expect(
      checker.checkNodeLicences(
        [{ name: 'fully-permissive', license: 'MIT AND Apache-2.0' }],
        allowList,
      ),
    ).toEqual([]);
    const violations = checker.checkNodeLicences(
      [{ name: 'mixed-licences', license: 'MIT AND GPL-3.0-only' }],
      allowList,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.packageName).toBe('mixed-licences');
  });
});

describe('checkPythonLicences', () => {
  it('fails a fake GPL-3.0-only python package', async () => {
    const checker = await loadLicenceCheckerModule();
    const violations = checker.checkPythonLicences(
      [{ Name: 'evil-gpl', Version: '1.0.0', License: 'GPL-3.0-only' }],
      allowList,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.packageName).toBe('evil-gpl');
    expect(violations[0]?.reason).toBe('licence-not-allowed');
  });

  it('passes PSF-2.0 (ruling R-04)', async () => {
    const checker = await loadLicenceCheckerModule();
    expect(
      checker.checkPythonLicences(
        [{ Name: 'typing_extensions', Version: '4.16.0', License: 'PSF-2.0' }],
        allowList,
      ),
    ).toEqual([]);
  });

  it('passes the verbose pip-licenses strings found in the real environment', async () => {
    const checker = await loadLicenceCheckerModule();
    expect(
      checker.checkPythonLicences(
        [
          {
            Name: 'OpenTimelineIO',
            Version: '0.18.1',
            License: 'Apache 2.0 License; Apache Software License',
          },
          {
            Name: 'pathspec',
            Version: '1.0.0',
            License: 'Mozilla Public License 2.0 (MPL 2.0)',
          },
          { Name: 'pluggy', Version: '1.0.0', License: 'MIT; MIT License' },
          { Name: 'packaging', Version: '1.0.0', License: 'Apache-2.0 OR BSD-2-Clause' },
        ],
        allowList,
      ),
    ).toEqual([]);
  });

  it('fails an UNKNOWN licence for a third-party package but ignores first-party cutwright-py', async () => {
    const checker = await loadLicenceCheckerModule();
    const violations = checker.checkPythonLicences(
      [{ Name: 'mystery-package', Version: '1.0.0', License: 'UNKNOWN' }],
      allowList,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.packageName).toBe('mystery-package');
    expect(
      checker.checkPythonLicences(
        [{ Name: 'cutwright-py', Version: '0.1.0', License: 'UNKNOWN' }],
        allowList,
      ),
    ).toEqual([]);
  });

  it('ignores first-party py/tools workspace packages with no stated licence', async () => {
    const checker = await loadLicenceCheckerModule();
    for (const name of [
      'align',
      'cutwright-echo',
      'depth',
      'mattehq',
      'transcribe',
      'voiceclean',
    ]) {
      expect(
        checker.checkPythonLicences(
          [{ Name: name, Version: '0.1.0', License: 'UNKNOWN' }],
          allowList,
        ),
        name,
      ).toEqual([]);
    }
  });

  it('passes packages checked by their recorded licence in packageLicences', async () => {
    const checker = await loadLicenceCheckerModule();
    expect(
      checker.checkPythonLicences(
        [
          {
            Name: 'numpy',
            Version: '1.26.4',
            License: 'BSD License; Copyright (c) 2005-2023, NumPy Developers. All rights reserved.',
          },
          {
            Name: 'pandas',
            Version: '2.3.3',
            License: 'BSD 3-Clause License   Copyright (c) 2008-2011, AQR Capital Management, LLC.',
          },
          {
            Name: 'scipy',
            Version: '1.17.1',
            License: 'BSD License; Copyright (c) 2001-2002 Enthought, Inc.',
          },
          { Name: 'DeepFilterLib', Version: '0.5.6', License: 'UNKNOWN' },
          { Name: 'cuda-toolkit', Version: '12.6.3', License: 'UNKNOWN' },
          { Name: 'soxr', Version: '1.2.0', License: 'LGPL-2.1-or-later' },
        ],
        allowList,
      ),
    ).toEqual([]);
  });

  it('still fails a package whose recorded licence is GPL, AGPL or non-commercial', async () => {
    const checker = await loadLicenceCheckerModule();
    for (const recorded of ['GPL-3.0-only', 'AGPL-3.0-only', 'CC-BY-NC-4.0']) {
      const bannedAllowList: LicenceAllowList = {
        ...allowList,
        packageLicences: { ...allowList.packageLicences, numpy: recorded },
      };
      const violations = checker.checkPythonLicences(
        [
          {
            Name: 'numpy',
            Version: '1.26.4',
            License: 'BSD License; Copyright (c) 2005-2023, NumPy Developers.',
          },
        ],
        bannedAllowList,
      );
      expect(violations, recorded).toHaveLength(1);
      expect(violations[0]?.packageName, recorded).toBe('numpy');
      expect(violations[0]?.licence, recorded).toBe(recorded);
    }
  });

  it('passes compound SPDX expressions from the real ML tree', async () => {
    const checker = await loadLicenceCheckerModule();
    expect(
      checker.checkPythonLicences(
        [
          {
            Name: 'llvmlite',
            Version: '0.50.0',
            License: 'BSD-2-Clause AND Apache-2.0 WITH LLVM-exception',
          },
          { Name: 'regex', Version: '2026.12.8', License: 'Apache-2.0 AND CNRI-Python' },
          { Name: 'tqdm', Version: '4.70.1', License: 'MPL-2.0 AND MIT' },
          {
            Name: 'nvidia-cublas-cu12',
            Version: '12.6.4.1',
            License: 'NVIDIA Proprietary Software; Other/Proprietary License',
          },
          { Name: 'accelerate', Version: '1.14.0', License: 'Apache; Apache Software License' },
        ],
        allowList,
      ),
    ).toEqual([]);
  });

  it('fails an unrecorded package whose licence is Other/Proprietary License', async () => {
    const checker = await loadLicenceCheckerModule();
    const violations = checker.checkPythonLicences(
      [{ Name: 'unrecorded-proprietary', Version: '1.0.0', License: 'Other/Proprietary License' }],
      allowList,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.packageName).toBe('unrecorded-proprietary');
    expect(violations[0]?.reason).toBe('licence-not-allowed');
  });

  it('fails soxr, an LGPL native extension that is recorded nowhere', async () => {
    const checker = await loadLicenceCheckerModule();
    // The committed allowlist records soxr explicitly (see the recorded
    // licence test above); this case strips that recording, so the LGPL
    // licence is allowed nowhere and must fail.
    const unrecordedAllowList: LicenceAllowList = {
      ...allowList,
      packageLicences: { ...allowList.packageLicences },
    };
    delete unrecordedAllowList.packageLicences.soxr;
    const violations = checker.checkPythonLicences(
      [{ Name: 'soxr', Version: '1.2.0', License: 'LGPL-2.1-or-later' }],
      unrecordedAllowList,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.packageName).toBe('soxr');
    expect(violations[0]?.reason).toBe('licence-not-allowed');
  });
});

describe('isLicenceExpressionAllowed', () => {
  it('allows MIT, Apache-2.0 and PSF-2.0 single licences', async () => {
    const checker = await loadLicenceCheckerModule();
    expect(checker.isLicenceExpressionAllowed('MIT', allowList)).toBe(true);
    expect(checker.isLicenceExpressionAllowed('Apache-2.0', allowList)).toBe(true);
    expect(checker.isLicenceExpressionAllowed('PSF-2.0', allowList)).toBe(true);
    expect(checker.isLicenceExpressionAllowed('GPL-3.0-only', allowList)).toBe(false);
    expect(checker.isLicenceExpressionAllowed('', allowList)).toBe(false);
  });

  it('respects AND/OR precedence and parenthesised groups', async () => {
    const checker = await loadLicenceCheckerModule();
    // AND binds tighter than OR and the group is one conjunct: the GPL
    // conjunct fails, so the whole expression must fail even though the
    // parenthesised OR alone would pass.
    expect(
      checker.isLicenceExpressionAllowed('GPL-3.0-only AND (MIT OR Apache-2.0)', allowList),
    ).toBe(false);
    expect(
      checker.checkNodeLicences(
        [{ name: 'gpl-and-group', license: 'GPL-3.0-only AND (MIT OR Apache-2.0)' }],
        allowList,
      ),
    ).toHaveLength(1);
    // The parenthesised OR passes, but AND-ing it with GPL still fails.
    expect(
      checker.isLicenceExpressionAllowed('(MIT OR GPL-3.0-only) AND GPL-3.0-only', allowList),
    ).toBe(false);
    expect(
      checker.checkNodeLicences(
        [{ name: 'group-and-gpl', license: '(MIT OR GPL-3.0-only) AND GPL-3.0-only' }],
        allowList,
      ),
    ).toHaveLength(1);
    // The parenthesised AND passes on its own, so the OR passes despite GPL.
    expect(
      checker.isLicenceExpressionAllowed('(MIT AND Apache-2.0) OR GPL-3.0-only', allowList),
    ).toBe(true);
    expect(
      checker.checkNodeLicences(
        [{ name: 'group-or-gpl', license: '(MIT AND Apache-2.0) OR GPL-3.0-only' }],
        allowList,
      ),
    ).toEqual([]);
  });

  it('still allows single-atom entries with parenthetical labels', async () => {
    const checker = await loadLicenceCheckerModule();
    expect(
      checker.isLicenceExpressionAllowed('Mozilla Public License 2.0 (MPL 2.0)', allowList),
    ).toBe(true);
    expect(checker.isLicenceExpressionAllowed('ISC License (ISCL)', allowList)).toBe(true);
  });
});

describe('node scripts/check-licences.mjs (real dependency tree)', () => {
  it('passes against the installed node and python packages', () => {
    const run = spawnSync('node', ['scripts/check-licences.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 180_000,
    });
    if (run.error !== undefined) {
      throw run.error;
    }
    expect(run.status, `stdout: ${run.stdout}\nstderr: ${run.stderr}`).toBe(0);
  }, 180_000);
});
