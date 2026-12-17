/**
 * Voice chain audit: compares the preset-declared chain with the chain a
 * run applied and reports swap and forbidden-enhancer failures.
 */
import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { SOUND_QA_CHECK_CODES } from './types.js';
import type { SoundQaCheck, VoiceChainAudit, VoiceChainAuditInput } from './types.js';

/** Parsed voice chain stage: `raw` (or `none`) or a `<kind>:<engine>` token. */
interface ParsedChainStage {
  /** Stage kind, or `raw` for the raw microphone token. */
  kind: string;
  /** Engine name after the colon, empty for a bare token. */
  engine: string;
}

/** Engine spellings that switch an optional stage off. */
const DISABLED_STAGE_ENGINES = new Set(['off', 'disabled', 'none', 'false', 'no', '0']);

/** Stage kinds that are voice enhancers when their engine is active. */
const ENHANCER_STAGE_KINDS = new Set(['voice-enhance', 'voice-enhancer', 'enhance']);

/** Engine name prefixes that identify voice enhancer engines. */
const ENHANCER_ENGINE_PREFIXES = ['mossformer', 'clearvoice'];

/**
 * Parses one chain stage under the exact stage grammar: `raw` (or
 * `none` as its old alias) or a `<kind>:<engine>` token. Whitespace
 * around the colon and letter case are normalized so separator
 * variants compare equal; substring matches never make a stage an
 * enhancer.
 *
 * @param stage - Raw stage label from a preset or run report.
 * @returns The parsed kind and engine tokens.
 */
function parseStage(stage: string): ParsedChainStage {
  const normalized = stage.trim().toLowerCase().replace(/\s+/g, ' ');
  if (normalized === 'raw' || normalized === 'none') {
    return { kind: 'raw', engine: '' };
  }
  const colonIndex = normalized.indexOf(':');
  if (colonIndex < 0) {
    return { kind: normalized, engine: '' };
  }
  return {
    kind: normalized.slice(0, colonIndex).trim(),
    engine: normalized.slice(colonIndex + 1).trim(),
  };
}

/**
 * Builds the normalized joined key of one chain from parsed tokens.
 *
 * @param stages - Chain stages in order.
 * @returns Stable comparison key.
 */
function chainKey(stages: readonly string[]): string {
  return stages
    .map((stage) => {
      const parsed = parseStage(stage);
      return parsed.engine === '' ? parsed.kind : `${parsed.kind}:${parsed.engine}`;
    })
    .join('|');
}

/**
 * Tests whether one stage is an active voice enhancer. Disabled
 * spellings such as `voice-enhance:off` and bare tokens such as
 * `unenhanced` are not enhancers.
 *
 * @param stage - Chain stage label.
 * @returns True for active voice-enhance, MossFormer or ClearVoice stages.
 */
function isEnhancerStage(stage: string): boolean {
  const parsed = parseStage(stage);
  if (parsed.kind === 'raw') {
    return false;
  }
  if (DISABLED_STAGE_ENGINES.has(parsed.kind) || DISABLED_STAGE_ENGINES.has(parsed.engine)) {
    return false;
  }
  return (
    ENHANCER_STAGE_KINDS.has(parsed.kind) ||
    ENHANCER_ENGINE_PREFIXES.some((prefix) => parsed.engine.startsWith(prefix))
  );
}

/**
 * Tests whether a declared chain explicitly names the raw microphone:
 * a non-empty chain whose every parsed stage is `raw` or `none`.
 *
 * @param stages - Declared chain stages.
 * @returns True when the preset mandates the raw mic chain.
 */
function isRawChain(stages: readonly string[]): boolean {
  if (stages.length === 0) {
    return false;
  }
  return stages.every((stage) => parseStage(stage).kind === 'raw');
}

/**
 * Audits the preset-declared voice chain against what a run applied.
 *
 * A raw-mic preset that gets an enhancer fails `CR-E7009`; any other
 * chain difference fails `CR-E7008`. The enhancer finding takes
 * precedence so a forbidden enhancer reports one root cause and fix.
 *
 * @param input - Declared chain, applied chain and raw-mic rule flag.
 * @returns The report record, checks and findings.
 */
export function auditVoiceChain(input: VoiceChainAuditInput): VoiceChainAudit {
  const declared = [...input.declared];
  const applied = [...input.applied];
  const rawMic = input.rawMic;
  const forbiddenStages = applied.filter((stage) => isEnhancerStage(stage));
  const rawMicRule = rawMic || isRawChain(declared);
  const enhancerForbidden = rawMicRule && forbiddenStages.length > 0;
  const chainsDiffer = chainKey(declared) !== chainKey(applied);
  const swapped = !enhancerForbidden && chainsDiffer;
  const swapSubsumed = enhancerForbidden && chainsDiffer;
  const findings: Finding[] = [];
  if (enhancerForbidden) {
    findings.push(
      finding(SOUND_QA_CHECK_CODES.voice_enhancer_forbidden, {
        message:
          `The run enabled voice enhancer stage(s) [${forbiddenStages.join(', ')}] ` +
          `while the preset mandates the raw mic chain [${declared.join(', ')}].`,
        hint: 'Remove the voice-enhance engine from nodes.voice-enhance and run the raw mic chain, or change the preset if enhancement is intended.',
        data: {
          declared,
          applied,
          enhancerStages: forbiddenStages,
          rawMic: rawMicRule,
        },
      }),
    );
  }
  if (swapped) {
    findings.push(
      finding(SOUND_QA_CHECK_CODES.voice_chain_swap, {
        message:
          `The run applied voice chain [${applied.join(', ')}] ` +
          `but the preset declares [${declared.join(', ')}].`,
        hint: 'Run the preset-declared voice chain unchanged, or update sound.voice.clean and nodes.voice-enhance in the preset to the chain that should run.',
        data: { declared, applied },
      }),
    );
  }
  const swapCheck: SoundQaCheck = {
    name: 'voice_chain_swap',
    ok: !swapped,
    detail: swapped
      ? `applied [${applied.join(', ')}] differs from declared [${declared.join(', ')}]`
      : swapSubsumed
        ? `applied [${applied.join(', ')}] differs from declared [${declared.join(', ')}]; swap is subsumed by CR-E7009`
        : `applied [${applied.join(', ')}] matches declared [${declared.join(', ')}]`,
    hard: true,
  };
  const enhancerCheck: SoundQaCheck = {
    name: 'voice_enhancer_forbidden',
    ok: !enhancerForbidden,
    detail: enhancerForbidden
      ? `enhancer stage(s) [${forbiddenStages.join(', ')}] are forbidden by the raw-mic preset`
      : rawMicRule
        ? 'no voice enhancer is active under the raw-mic rule'
        : 'raw-mic rule is not set by the preset',
    hard: true,
  };
  const checks = [swapCheck, enhancerCheck];
  return {
    report: {
      declared,
      applied,
      rawMic: rawMicRule,
      ok: checks.every((check) => check.ok),
    },
    checks,
    findings,
  };
}
