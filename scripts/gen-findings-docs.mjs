/**
 * Generates the finding-code pages under `docs/findings/` from the
 * registry in `packages/core/src/findings/registry.ts` (task P1.03).
 *
 * Run as `node scripts/gen-findings-docs.mjs`. The registry parsing and
 * finding-page rendering live in `scripts/findings-registry.mjs`, shared
 * with `scripts/gen-docs.mjs`, so every docs generator reads and validates
 * the registry the same way. Re-running the script rewrites every page,
 * removes pages for codes that left the registry, and is byte-identical
 * when the registry did not change.
 */
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseRegistrySource,
  renderFindingIndex,
  renderFindingPage,
} from './findings-registry.mjs';

/**
 * CLI entry point: regenerate every finding page from the registry and
 * remove pages whose code left the registry. Prints one summary line on
 * success; on any registry problem it prints the problem and sets a
 * non-zero exit code instead of throwing a stack trace.
 *
 * @returns {void}
 */
function main() {
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  try {
    const registryPath = join(repoRoot, 'packages', 'core', 'src', 'findings', 'registry.ts');
    const { findings, ranges } = parseRegistrySource(readFileSync(registryPath, 'utf8'));

    const docsDirectory = join(repoRoot, 'docs', 'findings');
    mkdirSync(docsDirectory, { recursive: true });
    for (const name of readdirSync(docsDirectory)) {
      if (/^CR-[EWI]\d{4}\.md$/.test(name) && !findings.has(name.slice(0, -3))) {
        unlinkSync(join(docsDirectory, name));
      }
    }
    for (const code of [...findings.keys()].sort()) {
      writeFileSync(
        join(docsDirectory, `${code}.md`),
        renderFindingPage(code, findings.get(code), ranges),
      );
    }
    writeFileSync(join(docsDirectory, 'README.md'), renderFindingIndex(findings, ranges));
    console.log(`generated ${findings.size} finding pages and README.md in docs/findings/`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`finding docs generation failed: ${message}`);
    console.error(
      'Fix: keep FINDINGS and FINDING_CODE_RANGES in packages/core/src/findings/registry.ts ' +
        'as plain string-literal object and array entries.',
    );
    process.exitCode = 1;
  }
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  main();
}
