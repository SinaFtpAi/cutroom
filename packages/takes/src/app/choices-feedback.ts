import { recordPicksChange } from '../picks-note.js';
import type { PicksChangeInput } from '../picks-note.js';
import type { ChoicesData, LineChoice } from './choices.js';

/**
 * Picks feedback for the choices save (task P7.10, audit #2 M3): each
 * script line whose saved choice changed between two saves becomes one
 * `direct-change` feedback event, so the learning loop sees what the
 * owner changed on the picks page. Recording is best-effort: the
 * caller has already stored the choices, and a feedback failure must
 * never turn that save into an error.
 */

/**
 * Where picks feedback is recorded, as the serve command resolved it.
 */
export interface PicksFeedbackTarget {
  /** Workspace folder owning `.cutwright/feedback.jsonl`. */
  workspaceDir: string;
  /** Edit folder the picks page belongs to, stamped on every event. */
  edit?: string;
  /** Told about each change that could not be recorded (the serve log); ignored when absent. */
  onError?: (error: unknown) => void;
}

/**
 * Reads the line choices out of saved choices text. Text that is not
 * a choices object yields undefined, so the caller records nothing
 * rather than reporting every line as changed.
 *
 * @param text - Saved `choices.json` text (the empty object when none).
 * @returns The line choices by line id, or undefined when unreadable.
 */
export function savedLineChoices(text: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const lines = (parsed as { lines?: unknown }).lines;
  if (lines === undefined) {
    // The empty `{}` stored before any save: nothing was picked yet.
    return {};
  }
  if (typeof lines !== 'object' || lines === null || Array.isArray(lines)) {
    return undefined;
  }
  return lines as Record<string, unknown>;
}

/**
 * Take id recorded for a take choice: `take-<n>`, the 1-based take
 * number within its line. Other and skip choices name no take.
 *
 * @param choice - A saved line choice, when it is one.
 * @returns The take id, or undefined.
 */
function takeIdOf(choice: unknown): string | undefined {
  if (typeof choice !== 'object' || choice === null) {
    return undefined;
  }
  const { choice: kind, take } = choice as { choice?: unknown; take?: unknown };
  return kind === 'take' && typeof take === 'number' ? `take-${String(take)}` : undefined;
}

/**
 * One feedback change for a line whose choice differs from before.
 *
 * @param lineId - Script line id.
 * @param previous - The line's earlier saved choice, when it had one.
 * @param next - The line's new choice, or undefined when it was cleared.
 * @returns The change to record.
 */
function changeFor(
  lineId: string,
  previous: unknown,
  next: LineChoice | undefined,
): PicksChangeInput {
  const previousTakeId = takeIdOf(previous);
  const base: PicksChangeInput = {
    lineId,
    ...(previousTakeId === undefined ? {} : { previousTakeId }),
  };
  if (next === undefined) {
    return { ...base, text: `Cleared the pick for line ${lineId}.` };
  }
  if (next.choice === 'take') {
    // The writer synthesises "Picked take <id> for line <id>." itself.
    return { ...base, takeId: `take-${String(next.take)}` };
  }
  if (next.choice === 'other') {
    return {
      ...base,
      text: `Chose a custom range ${String(next.start)}s to ${String(next.end)}s for line ${lineId}.`,
    };
  }
  return { ...base, text: `Skipped line ${lineId}.` };
}

/**
 * Lists the changes between the saved and the new line choices: one
 * per line whose choice was added, cleared or changed in any field
 * (take, range or note), in line id order so the log is stable.
 *
 * @param previous - Line choices saved before this POST.
 * @param next - The validated choices just stored.
 * @returns One change per changed line.
 */
export function changedLines(
  previous: Readonly<Record<string, unknown>>,
  next: ChoicesData,
): PicksChangeInput[] {
  const lineIds = [...new Set([...Object.keys(previous), ...Object.keys(next.lines)])].sort();
  const changes: PicksChangeInput[] = [];
  for (const lineId of lineIds) {
    const before = previous[lineId];
    const after = next.lines[lineId];
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push(changeFor(lineId, before, after));
    }
  }
  return changes;
}

/**
 * Records one feedback event per changed line. Never throws: each
 * failure is passed to the target's `onError` and the rest are still
 * attempted.
 *
 * @param target - Workspace and edit the events belong to.
 * @param previous - Line choices saved before this POST.
 * @param next - The validated choices just stored.
 * @returns How many events were recorded.
 */
export async function recordChoicesFeedback(
  target: PicksFeedbackTarget,
  previous: Readonly<Record<string, unknown>>,
  next: ChoicesData,
): Promise<number> {
  let recorded = 0;
  for (const change of changedLines(previous, next)) {
    try {
      await recordPicksChange(target.workspaceDir, {
        ...change,
        ...(target.edit === undefined ? {} : { edit: target.edit }),
      });
      recorded += 1;
    } catch (error) {
      target.onError?.(error);
    }
  }
  return recorded;
}
