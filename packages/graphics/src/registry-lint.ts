import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import {
  compositionDeclaredVariables,
  compositionExternalScripts,
  extractCompositionVariables,
  findCutwrightVarsUses,
  findNondeterministicCompositionUses,
} from './manifest.js';
import { validateBlockSounds } from './media.js';
import {
  canonicalPathOf,
  compositionPathInsideBlock,
  isPathInsideCanonicalRoot,
} from './registry-discovery.js';
import type {
  HyperframesLintOutcome,
  HyperframesLintRunner,
  LoadedBlock,
} from './registry-types.js';
import {
  FILE_IO_CODE,
  INVALID_VALUE_CODE,
  NONDETERMINISTIC_API_CODE,
  PATH_NOT_FOUND_CODE,
  PROCESS_FAILED_CODE,
  PROCESS_MEMORY_LIMIT_CODE,
  PROCESS_TIMED_OUT_CODE,
} from './registry-types.js';

/**
 * Builds the finding that refuses one read of the removed Cutwright
 * vars path (task P5.14), naming the HyperFrames-native fix: cue
 * values arrive on the host mount (`data-variable-values`) and the
 * block reads them with `getVariables()`, `data-var-*` bindings, or
 * `var(--id)`, while `window.__CUTWRIGHT__` keeps timing data only.
 *
 * @param block - Block being linted.
 * @param file - File holding the read (composition or referenced script).
 * @param line - 1-based line of the read.
 * @returns The refusal finding for that read.
 */
function removedVarsFinding(block: LoadedBlock, file: string, line: number): Finding {
  return finding(INVALID_VALUE_CODE, {
    message: `Composition for block '${block.name}' reads window.__CUTWRIGHT__.vars, which was removed in task P5.14 (one way only).`,
    hint: 'Set the variable on the host mount with data-variable-values and read it natively with window.__hyperframes.getVariables() (or a data-var-* binding or var(--id)); window.__CUTWRIGHT__ carries timing data only (frame, fps, size, words, segments, camera, palette, markers).',
    location: { file, line },
    data: { block: block.name },
  });
}

/**
 * Maps one failed HyperFrames process outcome onto its registered
 * process finding: memory-cap kills, timeouts, and plain failures
 * each keep their own code so `doctor` and hints stay actionable.
 *
 * @param action - Process label for messages, such as `hyperframes check`.
 * @param subject - What ran, such as `for block 'series/counter'` or `searching the catalog`.
 * @param outcome - Failed outcome carrying the detail and failure flags.
 * @param retryHint - Hint for the plain-failure case.
 * @param location - Finding location, when one file owns the run.
 * @returns The process finding.
 */
export function hyperframesProcessFinding(
  action: string,
  subject: string,
  outcome: { detail: string; timedOut?: boolean; memoryExceeded?: boolean },
  retryHint: string,
  location?: { file: string },
): Finding {
  const timedOut = outcome.timedOut === true;
  const memoryExceeded = outcome.memoryExceeded === true;
  return finding(
    memoryExceeded
      ? PROCESS_MEMORY_LIMIT_CODE
      : timedOut
        ? PROCESS_TIMED_OUT_CODE
        : PROCESS_FAILED_CODE,
    {
      message: memoryExceeded
        ? `${action} exceeded its memory cap ${subject}: ${outcome.detail}`
        : timedOut
          ? `${action} timed out ${subject}: ${outcome.detail}`
          : `${action} could not run ${subject}: ${outcome.detail}`,
      hint: memoryExceeded
        ? 'Split the step into smaller parts or raise the HyperFrames memory cap, then run the command again.'
        : timedOut
          ? 'Fix the slow composition or tool, then run the command again.'
          : retryHint,
      ...(location !== undefined ? { location } : {}),
    },
  );
}

/**
 * Lints one block end to end: its manifest findings, the composition
 * file's existence, the variables the composition uses against the
 * variables the manifest declares (both directions, unless the
 * composition reads variables dynamically), the composition's own
 * `data-composition-variables` declarations against the manifest ids
 * when it carries declarations, any read of the removed Cutwright vars
 * path (task P5.14: variables reach a block only through HyperFrames
 * native bindings), any nondeterministic API use (task P5.02: no
 * unseeded randomness, no wall clock), and `hyperframes lint` when a
 * runner is supplied. HyperFrames findings of any severity fail the
 * block, because the task gate is a clean lint.
 *
 * Size reason (quality section 1): this stays one function because its
 * steps are one ordered short-circuit flow over a single block: each
 * early return is a stage the later stages cannot run without (no
 * manifest, no composition path, no file to read); extracting the
 * variable and runner checks would pass the same block, manifest, and
 * findings list through several helpers for no clearer reading.
 *
 * @param block - Discovered block to lint.
 * @param runner - Optional `hyperframes lint` runner for its composition.
 * @returns Every finding for the block, manifest findings first.
 */
export async function lintBlock(
  block: LoadedBlock,
  runner?: HyperframesLintRunner,
): Promise<Finding[]> {
  const findings: Finding[] = [...block.findings];
  if (block.manifest === undefined) {
    // Without a valid manifest there is no composition entry to check;
    // the load findings above are the whole precise report.
    return findings;
  }
  const manifest = block.manifest;
  const compositionFile = compositionPathInsideBlock(block);
  if (compositionFile === undefined) {
    // The semantic check already reported the escaping path.
    return findings;
  }
  if (!existsSync(compositionFile)) {
    findings.push(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Composition '${manifest.composition}' for block '${block.name}' was not found.`,
        hint: `Create ${compositionFile}, or fix the composition key in ${block.manifestFile}.`,
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: compositionFile },
      }),
    );
    return findings;
  }
  // Canonical containment (finding 6): a composition symlink must
  // resolve inside its own block folder, or lint would read (and run
  // HyperFrames lint against) a file outside the block tree.
  const canonicalComposition = canonicalPathOf(compositionFile);
  if (
    canonicalComposition === canonicalPathOf(block.directory) ||
    !isPathInsideCanonicalRoot(canonicalPathOf(block.directory), canonicalComposition)
  ) {
    findings.push(
      finding(INVALID_VALUE_CODE, {
        message: `Composition '${manifest.composition}' for block '${block.name}' resolves outside its block folder.`,
        hint: `Point composition at a file inside ${block.directory}, without a symlink escape or .. path.`,
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: compositionFile },
      }),
    );
    return findings;
  }

  let compositionText: string;
  try {
    compositionText = readFileSync(compositionFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    findings.push(
      finding(FILE_IO_CODE, {
        message: `Cannot read composition ${compositionFile}: ${detail}`,
        hint: `Check that ${compositionFile} exists and is readable, then run the command again.`,
        location: { file: compositionFile },
        data: { block: block.name, path: compositionFile },
      }),
    );
    return findings;
  }

  // Block sounds (task P5.13): every <audio> element must be listed
  // in the manifest sounds so the mix places it and never drops it;
  // duplicate manifest ids already reported by manifest semantics,
  // so this pass skips them instead of reporting one id twice.
  findings.push(
    ...validateBlockSounds(
      manifest,
      compositionText,
      {
        manifestFile: block.manifestFile,
        compositionFile,
      },
      { includeManifestDuplicates: false },
    ),
  );

  const extraction = extractCompositionVariables(compositionText);
  const declaredIds = new Set(manifest.variables.map((variable) => variable.id));
  for (const use of extraction.uses) {
    if (!declaredIds.has(use.id)) {
      findings.push(
        finding(INVALID_VALUE_CODE, {
          message: `Composition for block '${block.name}' uses variable '${use.id}', which ${block.manifestFile} does not declare.`,
          hint: `Add a '${use.id}' variable under variables in ${block.manifestFile}, or remove its use in ${compositionFile}.`,
          location: { file: compositionFile, line: use.line },
          data: { block: block.name, variable: use.id },
        }),
      );
    }
  }
  // Task P5.14 removed the Cutwright vars path one way only: every
  // executable read of it is refused here, one finding per read, with
  // the native fix named. The extractor above still recognises these
  // reads as variable uses, so an undeclared id or a dynamic read is
  // reported by the checks around this one exactly as before; this
  // refusal is added on top, never instead of them.
  for (const varsUse of findCutwrightVarsUses(compositionText)) {
    findings.push(removedVarsFinding(block, compositionFile, varsUse.line));
  }
  // Composition declarations are the HyperFrames interface of the
  // block: when the composition carries any, every id it declares must
  // be one the manifest declares, and a manifest variable the
  // composition reads (or may read, when access is dynamic and the
  // unused check below stays silent) must be declared there too. A
  // manifest variable that is provably never used is reported by the
  // unused check instead, so one id never draws both findings.
  const declaredInComposition = compositionDeclaredVariables(compositionText);
  const declaredInCompositionIds = new Set(declaredInComposition.map((variable) => variable.id));
  if (declaredInCompositionIds.size > 0) {
    const declarationsIndex = compositionText.indexOf('data-composition-variables');
    const declarationsLine =
      declarationsIndex === -1 ? 1 : compositionText.slice(0, declarationsIndex).split('\n').length;
    for (const declaredId of declaredInCompositionIds) {
      if (!declaredIds.has(declaredId)) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Composition for block '${block.name}' declares variable '${declaredId}' in data-composition-variables, which ${block.manifestFile} does not declare.`,
            hint: `Add a '${declaredId}' variable under variables in ${block.manifestFile}, or remove its declaration from ${compositionFile}.`,
            location: { file: compositionFile, line: declarationsLine },
            data: { block: block.name, variable: declaredId },
          }),
        );
      }
    }
    // Ids alone are not agreement (finding 7): a manifest `number`
    // and a composition `string` declaration with the same id pass an
    // id-only check while disagreeing about the value a cue sets.
    // Compare each declared variable's type and default against its
    // manifest counterpart at the corresponding manifest key.
    const declaredById = new Map(declaredInComposition.map((variable) => [variable.id, variable]));
    manifest.variables.forEach((variable, index) => {
      const declaredVariable = declaredById.get(variable.id);
      if (declaredVariable === undefined) {
        return;
      }
      if (declaredVariable.type !== variable.type) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Variable '${variable.id}' is declared as ${variable.type} in ${block.manifestFile} but the composition declares it as ${declaredVariable.type} in data-composition-variables.`,
            hint: `Set the type of '${variable.id}' in ${block.manifestFile} to ${declaredVariable.type}, or fix its declaration in ${compositionFile}.`,
            location: { file: block.manifestFile, keyPath: `variables[${String(index)}].type` },
            data: { block: block.name, variable: variable.id },
          }),
        );
      }
      const manifestDefault = Object.hasOwn(variable, 'default') ? variable.default : undefined;
      const declaredDefault = Object.hasOwn(declaredVariable, 'default')
        ? declaredVariable.default
        : undefined;
      if (JSON.stringify(manifestDefault) !== JSON.stringify(declaredDefault)) {
        const describeDefault = (value: unknown): string =>
          value === undefined ? 'unset' : JSON.stringify(value);
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Variable '${variable.id}' default is ${describeDefault(manifestDefault)} in ${block.manifestFile} but the composition declares ${describeDefault(declaredDefault)} in data-composition-variables.`,
            hint: `Set the default of '${variable.id}' in ${block.manifestFile} and ${compositionFile} to the same value.`,
            location: { file: block.manifestFile, keyPath: `variables[${String(index)}].default` },
            data: { block: block.name, variable: variable.id },
          }),
        );
      }
    });
    const staticallyUsedIds = new Set(extraction.uses.map((use) => use.id));
    manifest.variables.forEach((variable, index) => {
      if (
        !declaredInCompositionIds.has(variable.id) &&
        (extraction.usesDynamicVariables || staticallyUsedIds.has(variable.id))
      ) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Variable '${variable.id}' is declared for block '${block.name}' in ${block.manifestFile} but the composition does not declare it in data-composition-variables.`,
            hint: `Add '${variable.id}' to data-composition-variables in ${compositionFile}, or remove it from variables in ${block.manifestFile}.`,
            location: { file: block.manifestFile, keyPath: `variables[${String(index)}].id` },
            data: { block: block.name, variable: variable.id },
          }),
        );
      }
    });
  }

  if (!extraction.usesDynamicVariables) {
    const usedIds = new Set(extraction.uses.map((use) => use.id));
    manifest.variables.forEach((variable, index) => {
      if (!usedIds.has(variable.id)) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Variable '${variable.id}' is declared for block '${block.name}' but the composition never uses it.`,
            hint: `Use '${variable.id}' in ${compositionFile}, or remove it from variables in ${block.manifestFile}.`,
            location: { file: block.manifestFile, keyPath: `variables[${String(index)}].id` },
            data: { block: block.name, variable: variable.id },
          }),
        );
      }
    });
  }

  // Render-dependent APIs (Math.random, Date.now, fetch, timers,
  // and friends) make seeded, frame-exact, offline rendering
  // impossible, so each use in executable code (inline or referenced
  // scripts) is its own finding at its exact line; a remote script
  // source is refused outright as the offline backstop. The hint
  // names the runtime replaces.
  const referencedScripts: { file: string; text: string }[] = [];
  for (const externalScript of compositionExternalScripts(compositionText)) {
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(externalScript.src)) {
      findings.push(
        finding(NONDETERMINISTIC_API_CODE, {
          message: `Composition for block '${block.name}' loads a remote script ('${externalScript.src}'), which makes rendering depend on the network.`,
          hint: `Inline the script from ${externalScript.src} into ${compositionFile} or a local file beside it, so rendering stays offline and deterministic.`,
          location: { file: compositionFile, line: externalScript.line },
          data: { block: block.name, api: 'remote script src', script: externalScript.src },
        }),
      );
      continue;
    }
    // HyperFrames resolves a relative script src beside the
    // composition HTML first, then the block root (Codex R2 finding
    // 3): registry compositions live under compositions/, so the
    // sibling script wins over any same-named file at the root. The
    // actual target is canonicalised before the containment check
    // and before reading, so a symlink escape is judged on the file
    // that would really run.
    const besideCompositionPath = resolve(dirname(compositionFile), externalScript.src);
    const rootPath = resolve(block.directory, externalScript.src);
    const scriptPath = canonicalPathOf(
      existsSync(besideCompositionPath) ? besideCompositionPath : rootPath,
    );
    if (!isPathInsideCanonicalRoot(canonicalPathOf(block.directory), scriptPath)) {
      findings.push(
        finding(INVALID_VALUE_CODE, {
          message: `Composition for block '${block.name}' references script '${externalScript.src}' outside its block folder.`,
          hint: `Copy the script inside ${block.directory} and reference it by a relative path.`,
          location: { file: compositionFile, line: externalScript.line },
          data: { block: block.name, path: scriptPath },
        }),
      );
      continue;
    }
    if (!existsSync(scriptPath)) {
      // A missing referenced script is reported by the HyperFrames
      // lint below; there is no code here to scan.
      continue;
    }
    try {
      referencedScripts.push({ file: scriptPath, text: readFileSync(scriptPath, 'utf8') });
    } catch {
      // An unreadable referenced script surfaces through the runner.
      continue;
    }
  }
  // The removed vars path is refused in referenced scripts too (task
  // P5.14): a block must not smuggle the old read past the inline scan
  // by moving it into a local script file.
  for (const referencedScript of referencedScripts) {
    for (const varsUse of findCutwrightVarsUses(referencedScript.text)) {
      findings.push(removedVarsFinding(block, referencedScript.file, varsUse.line));
    }
  }
  for (const nondeterministicUse of findNondeterministicCompositionUses(
    compositionText,
    referencedScripts,
  )) {
    findings.push(
      finding(NONDETERMINISTIC_API_CODE, {
        message: `Composition for block '${block.name}' uses ${nondeterministicUse.api}, which makes rendering nondeterministic or dependent on external state.`,
        hint: `Replace ${nondeterministicUse.api} in ${nondeterministicUse.file ?? compositionFile} with a value derived from window.__CUTWRIGHT__.frame, or with the seeded runtime stream window.__CUTWRIGHT_RUNTIME__.random(seed)() where a pseudo-random value is needed (random(seed) returns a stream function; call it once to create the stream, or random(frame)() for one frame-pure value).`,
        location: {
          file: nondeterministicUse.file ?? compositionFile,
          line: nondeterministicUse.line,
        },
        data: { block: block.name, api: nondeterministicUse.api },
      }),
    );
  }

  if (runner !== undefined) {
    let outcome: HyperframesLintOutcome;
    try {
      outcome = await runner(compositionFile);
    } catch (error) {
      if (error instanceof CutwrightError) {
        findings.push(error.finding);
        return findings;
      }
      const detail = error instanceof Error ? error.message : String(error);
      outcome = { status: 'failed', detail };
    }
    if (outcome.status === 'failed') {
      const timedOut = outcome.timedOut === true;
      const memoryExceeded = outcome.memoryExceeded === true;
      findings.push(
        finding(
          memoryExceeded
            ? PROCESS_MEMORY_LIMIT_CODE
            : timedOut
              ? PROCESS_TIMED_OUT_CODE
              : PROCESS_FAILED_CODE,
          {
            message: memoryExceeded
              ? `hyperframes lint exceeded its memory cap for block '${block.name}': ${outcome.detail}`
              : timedOut
                ? `hyperframes lint timed out for block '${block.name}': ${outcome.detail}`
                : `hyperframes lint could not run for block '${block.name}': ${outcome.detail}`,
            hint: memoryExceeded
              ? 'Split the lint into smaller steps or raise the HyperFrames memory cap, then run cutwright blocks lint again.'
              : timedOut
                ? 'Fix the slow composition or tool, then run cutwright blocks lint again.'
                : 'Run cutwright doctor to fix the local setup, then run cutwright blocks lint again.',
            location: { file: compositionFile },
            data: { block: block.name },
          },
        ),
      );
    } else {
      for (const item of outcome.findings) {
        const rulePrefix = item.code !== undefined && item.code !== '' ? `[${item.code}] ` : '';
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `${rulePrefix}${item.message}`,
            hint:
              item.fixHint ??
              `Fix this in ${compositionFile}, then run cutwright blocks lint again.`,
            location: {
              file: item.file ?? compositionFile,
              ...(item.line !== undefined ? { line: item.line } : {}),
              ...(item.column !== undefined ? { column: item.column } : {}),
            },
            data: {
              block: block.name,
              hyperframesSeverity: item.severity,
              ...(item.code !== undefined ? { hyperframesCode: item.code } : {}),
            },
          }),
        );
      }
      if (!outcome.ok && outcome.findings.length === 0) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `hyperframes lint failed for block '${block.name}' without reporting a finding.`,
            hint: `Run hyperframes lint ${compositionFile} yourself to see the failure, then fix the composition.`,
            location: { file: compositionFile },
            data: { block: block.name },
          }),
        );
      }
    }
  }

  return findings;
}

/**
 * Lints several blocks in name order, concatenating every finding so
 * `blocks lint` reports all problems at once (the CLI sorts them).
 *
 * @param blocks - Blocks to lint, in the order to run them.
 * @param runner - Optional `hyperframes lint` runner per composition.
 * @returns Every finding from every block.
 */
export async function lintBlocks(
  blocks: readonly LoadedBlock[],
  runner?: HyperframesLintRunner,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const block of blocks) {
    findings.push(...(await lintBlock(block, runner)));
  }
  return findings;
}
