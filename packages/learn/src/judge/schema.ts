import { JUDGE_MAX_SCORE, JUDGE_MIN_SCORE } from './types.js';
import type { JudgeOutputIssue, JudgeOutputValidation, JudgeProblem } from './types.js';

/**
 * Judge output schema and final-message parser (P13.02; F-131, P11.19):
 * one vision judge returns a score from 0 to 10 and its problems with
 * end-exclusive frame ranges and the rule each breaks. The validator
 * collects every issue with its path so a malformed recorded output is
 * fixed in one pass, and the parser accepts either bare JSON or one
 * fenced JSON block inside the agent's final message.
 */

/** Keys the judge output object may use; anything else is a typo. */
const OUTPUT_KEYS = new Set(['score', 'problems']);

/** Keys one judge problem may use; anything else is a typo. */
const PROBLEM_KEYS = new Set(['message', 'startFrame', 'endFrame', 'rule']);

/**
 * Narrows an unknown value to a plain JSON object.
 *
 * @param value - Candidate value.
 * @returns The record view, or undefined for a non-object or array.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether an unknown value is a whole frame number at or above zero.
 *
 * @param value - Candidate frame value.
 * @returns Whether the value is a valid nonnegative integer.
 */
function isFrameNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Appends one issue to the collected list.
 *
 * @param issues - Issue list being built.
 * @param path - Path of the offending value.
 * @param message - One sentence on what is wrong.
 */
function addIssue(issues: JudgeOutputIssue[], path: string, message: string): void {
  issues.push({ path, message });
}

/**
 * Validates one problem object, collecting every issue in field order.
 *
 * @param value - Candidate problem value.
 * @param path - Path of the problem inside the output.
 * @param issues - Issue list being built.
 * @returns The validated problem when clean, otherwise undefined.
 */
function validateProblem(
  value: unknown,
  path: string,
  issues: JudgeOutputIssue[],
): JudgeProblem | undefined {
  if (!isPlainRecord(value)) {
    addIssue(issues, path, 'The judge problem must be a JSON object.');
    return undefined;
  }
  const before = issues.length;
  for (const key of Object.keys(value).sort()) {
    if (!PROBLEM_KEYS.has(key)) {
      addIssue(issues, `${path}.${key}`, `Unknown key '${key}' in the judge problem.`);
    }
  }
  const message = value.message;
  if (typeof message !== 'string' || message.trim() === '') {
    addIssue(issues, `${path}.message`, 'The problem message must not be blank.');
  }
  const startFrame = value.startFrame;
  if (!isFrameNumber(startFrame)) {
    addIssue(
      issues,
      `${path}.startFrame`,
      'startFrame must be a whole frame number at or above 0.',
    );
  }
  const endFrame = value.endFrame;
  if (!isFrameNumber(endFrame)) {
    addIssue(issues, `${path}.endFrame`, 'endFrame must be a whole frame number at or above 0.');
  } else if (typeof startFrame === 'number' && endFrame <= startFrame) {
    addIssue(issues, `${path}.endFrame`, 'endFrame must be a whole frame number after startFrame.');
  }
  const rule = value.rule;
  if (typeof rule !== 'string' || rule.trim() === '') {
    addIssue(issues, `${path}.rule`, 'The rule the problem breaks must not be blank.');
  }
  if (
    issues.length !== before ||
    typeof message !== 'string' ||
    !isFrameNumber(endFrame) ||
    typeof rule !== 'string'
  ) {
    return undefined;
  }
  return { message, startFrame: startFrame as number, endFrame, rule };
}

/**
 * Validates one parsed judge output against the output schema: a score
 * from 0 to 10 and a problems array whose entries each name a message,
 * an end-exclusive frame range and the rule broken. Unknown keys are
 * rejected at every level.
 *
 * @param value - Parsed JSON value to validate.
 * @returns The validated output or every issue with its path.
 */
export function validateJudgeOutput(value: unknown): JudgeOutputValidation {
  if (!isPlainRecord(value)) {
    return {
      ok: false,
      issues: [{ path: '$', message: 'The judge output must be a JSON object.' }],
    };
  }
  const issues: JudgeOutputIssue[] = [];
  for (const key of Object.keys(value).sort()) {
    if (!OUTPUT_KEYS.has(key)) {
      addIssue(issues, key, `Unknown key '${key}' in the judge output.`);
    }
  }
  const score = value.score;
  if (
    typeof score !== 'number' ||
    !Number.isFinite(score) ||
    score < JUDGE_MIN_SCORE ||
    score > JUDGE_MAX_SCORE
  ) {
    addIssue(
      issues,
      'score',
      `score must be a number between ${String(JUDGE_MIN_SCORE)} and ${String(JUDGE_MAX_SCORE)}.`,
    );
  }
  const rawProblems = value.problems;
  if (!Array.isArray(rawProblems)) {
    addIssue(issues, 'problems', 'problems must be an array.');
    return { ok: false, issues };
  }
  const problems: JudgeProblem[] = [];
  for (const [index, problemValue] of rawProblems.entries()) {
    const problem = validateProblem(problemValue, `problems[${String(index)}]`, issues);
    if (problem !== undefined) {
      problems.push(problem);
    }
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, value: { score: score as number, problems } };
}

/**
 * Extracts the JSON text from a judge final message: the bare message
 * when it is already JSON, else the first JSON-labeled fence whose
 * content parses, else the span from the first `{` to the last `}` so a
 * model's short prose around one object still parses. Non-JSON fences
 * before the JSON block are skipped, and a space between the backticks
 * and the `json` tag is accepted.
 *
 * @param text - The judge's final message.
 * @returns The candidate JSON text, or undefined when none is found.
 */
function extractJsonText(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === '') {
    return undefined;
  }
  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    // Fall through to the JSON fences and braced object forms.
  }
  const jsonFencePattern = /```[ \t]*json(?![A-Za-z0-9_-])\s*([\s\S]*?)```/giu;
  for (const match of text.matchAll(jsonFencePattern)) {
    const candidate = match[1]?.trim();
    if (candidate === undefined || candidate === '') {
      continue;
    }
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // Keep looking: an earlier broken fence must not hide a later valid one.
    }
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return text.slice(start, end + 1);
  }
  return undefined;
}

/**
 * Parses and validates the judge agent's final message. A non-JSON
 * message, malformed JSON and a schema violation all return issues
 * instead of throwing, because the caller maps them to a typed finding.
 *
 * @param text - The judge agent's final message.
 * @returns The validated output or every parsing and schema issue.
 */
export function parseJudgeOutputText(text: string): JudgeOutputValidation {
  const jsonText = extractJsonText(text);
  if (jsonText === undefined) {
    return {
      ok: false,
      issues: [{ path: '$', message: 'The judge final message is not valid JSON.' }],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch {
    return {
      ok: false,
      issues: [{ path: '$', message: 'The judge final message is not valid JSON.' }],
    };
  }
  return validateJudgeOutput(parsed);
}

/**
 * Whether the judge accepted a draft: an output with no problems.
 * Agreement uses the same rule, so a zero-problem score matches an
 * approver's approval and any problem matches a change request.
 *
 * @param problems - Problems the judge reported.
 * @returns True when the judge flagged nothing.
 */
export function judgeAcceptedProblems(problems: readonly JudgeProblem[]): boolean {
  return problems.length === 0;
}
