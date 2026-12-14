import type { AgentResult } from './adapter.js';

/**
 * Validation of an {@link AgentResult} before the runner stores it
 * (`plan/architecture.md` section 14). The station allow-list check and
 * the `CR-E9301` rejection belong to the server's output check (P12.03);
 * this module owns the contract-level shape every consumer relies on:
 * `changedFiles` are clean sandbox-relative paths, the outcome agrees
 * with them, and the counts and report events are well formed.
 */

/**
 * Names the problem with one sandbox-relative path, or returns
 * `undefined` when the path is clean. A clean path is relative, uses
 * `/` separators, and has no empty, `.` or `..` segment, so joining it
 * onto a sandbox folder can never reach a file outside that folder.
 * Backslashes are rejected because a Windows-style separator would be a
 * plain character on Linux but a separator elsewhere.
 *
 * @param path - Sandbox-relative path to check.
 * @returns A one-sentence problem description, or `undefined` when clean.
 */
export function sandboxPathProblem(path: string): string | undefined {
  if (path.trim() === '') {
    return 'changed file path is empty';
  }
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.includes('\\')) {
    return `changed file path '${path}' is not a sandbox-relative path`;
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return `changed file path '${path}' escapes or is not clean inside the sandbox`;
  }
  return undefined;
}

/**
 * Lists every contract problem with one agent result, oldest concern
 * first. An empty list means the runner may complete the job with it.
 * The checks stay in the order a reader would fix them: files first,
 * then outcome agreement, then the summary, counts and report events.
 *
 * @param result - Result an adapter returned.
 * @returns Problem descriptions, empty when the result is valid.
 */
export function validateAgentResult(result: AgentResult): string[] {
  const problems: string[] = [];
  const seenChangedFiles = new Set<string>();
  for (const changedFile of result.changedFiles) {
    const pathProblem = sandboxPathProblem(changedFile);
    if (pathProblem !== undefined) {
      problems.push(pathProblem);
    }
    if (seenChangedFiles.has(changedFile)) {
      problems.push(`changed file '${changedFile}' is a duplicate listing`);
    }
    seenChangedFiles.add(changedFile);
  }
  if (result.outcome === 'changed' && result.changedFiles.length === 0) {
    problems.push("outcome is 'changed' but changedFiles is empty");
  }
  if (result.outcome === 'no-change' && result.changedFiles.length > 0) {
    problems.push("outcome is 'no-change' but changedFiles is not empty");
  }
  if (result.outcome === 'failed' && result.changedFiles.length > 0) {
    problems.push("outcome is 'failed' but changedFiles is not empty");
  }
  if (result.summary.trim() === '') {
    problems.push('summary is empty');
  }
  if (
    result.tokensIn !== undefined &&
    (!Number.isInteger(result.tokensIn) || result.tokensIn < 0)
  ) {
    problems.push('tokensIn is not a nonnegative whole number');
  }
  if (
    result.tokensOut !== undefined &&
    (!Number.isInteger(result.tokensOut) || result.tokensOut < 0)
  ) {
    problems.push('tokensOut is not a nonnegative whole number');
  }
  result.reportEvents.forEach((reportEvent, reportEventIndex) => {
    if (reportEvent.kind.trim() === '' || reportEvent.text.trim() === '') {
      problems.push(`reportEvents[${String(reportEventIndex)}] needs a kind and a text`);
    }
  });
  return problems;
}
