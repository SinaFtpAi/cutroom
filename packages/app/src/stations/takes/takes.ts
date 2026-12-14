import type { NoteInput } from '@cutroom/schema';

import { parseNoteInput } from '../../station/frame.js';
import type { StationFrameRange } from '../../station/types.js';
import type { TakeCandidateView, TakeDirectChange, TakeLineView } from './types.js';

/**
 * The pure takes rules (task P10.06): which take the agent picked,
 * which take the draft currently uses, the direct change a click on
 * another take becomes, the frame ranges that change re-plans, and
 * the note a line carries. The React station (`./TakesStation.tsx`)
 * renders this state; the station API (`./api.js`) posts the change
 * and the station frame owns approval.
 */

/**
 * The take the agent marked as its pick for one line, or undefined
 * when no take carries the mark. The takes document allows at most
 * one pick per line; should a reply carry more, the first one in
 * file order wins, the same default the picks page renders.
 *
 * @param line - The script line.
 * @returns The agent-picked take, or undefined.
 */
export function agentPickForLine(line: TakeLineView): TakeCandidateView | undefined {
  return line.takes.find((take) => take.agentPick);
}

/**
 * The take of one line by its id.
 *
 * @param line - The script line.
 * @param takeId - The take id to find.
 * @returns The take, or undefined when the line does not hold it.
 */
export function takeById(line: TakeLineView, takeId: string): TakeCandidateView | undefined {
  return line.takes.find((take) => take.id === takeId);
}

/**
 * The take the draft currently uses for one line: the stored choice
 * when it still names a take of the line, else the agent's pick,
 * else the first take (the picks page defaults, in that order). A
 * stored choice naming a take the line no longer holds is stale
 * after a rematch, so it falls back instead of pointing at footage
 * that is gone.
 *
 * @param line - The script line.
 * @returns The current take, or undefined when the line has none.
 */
export function selectedTakeForLine(line: TakeLineView): TakeCandidateView | undefined {
  const chosen =
    line.selectedTakeId === undefined ? undefined : takeById(line, line.selectedTakeId);
  return chosen ?? agentPickForLine(line) ?? line.takes[0];
}

/**
 * The direct change choosing `takeId` for one line becomes in the
 * frozen station contract (`kind: 'take'`), or undefined when the
 * change would be a no-op: the take is already the one in the cut,
 * or the line does not hold it, so a click on it must not post.
 *
 * @param line - The script line.
 * @param takeId - The take to use.
 * @returns The direct change, or undefined.
 */
export function takeDirectChange(line: TakeLineView, takeId: string): TakeDirectChange | undefined {
  if (takeById(line, takeId) === undefined) {
    return undefined;
  }
  if (selectedTakeForLine(line)?.id === takeId) {
    return undefined;
  }
  return { kind: 'take', line: line.id, take: takeId };
}

/**
 * The frame span a take change re-plans: from the earlier start of
 * the old and new takes to the later end, so the rough-cut station
 * highlights the whole stretch the cut moved across, gap between
 * the takes included. Empty when both takes cover the same frames
 * (a pure re-mark of the same footage) or when a side is missing.
 *
 * @param previous - The take leaving the cut, if any.
 * @param next - The take entering the cut, if any.
 * @returns Zero or one changed range.
 */
export function changedRangesForTakeChange(
  previous: TakeCandidateView | undefined,
  next: TakeCandidateView | undefined,
): StationFrameRange[] {
  if (previous === undefined || next === undefined) {
    return [];
  }
  const start = Math.min(previous.startFrame, next.startFrame);
  const end = Math.max(previous.endFrame, next.endFrame);
  return end > start &&
    (previous.startFrame !== next.startFrame || previous.endFrame !== next.endFrame)
    ? [{ start, end }]
    : [];
}

/**
 * Points one line at a new take, returning the next lines value:
 * only that line is a new object, every other line keeps its
 * reference, so React re-renders one line section. An unknown line
 * or take returns the input unchanged (the same reference), which
 * the caller reads as "nothing applied".
 *
 * @param lines - The current draft lines.
 * @param lineId - The script line to change.
 * @param takeId - The take to use.
 * @returns The next lines value.
 */
export function applyTakeSelection(
  lines: readonly TakeLineView[],
  lineId: string,
  takeId: string,
): readonly TakeLineView[] {
  const next = lines.map((line) =>
    line.id === lineId && takeById(line, takeId) !== undefined
      ? { ...line, selectedTakeId: takeId }
      : line,
  );
  // Identity, not a counter: a returned line object differs from its
  // input only when the selection applied, so the caller can keep the
  // old array and skip a re-render when nothing changed.
  return next.some((line, index) => line !== lines[index]) ? next : lines;
}

/**
 * The note a line carries: a take-scoped note pinned to the take
 * the person watched (`ref` is that take's id, the frozen note
 * contract for the `take` scope), validated through the same note
 * schema the station frame uses, so this station and the server
 * agree on what a take note needs. Blank text and a take the line
 * does not hold refuse.
 *
 * @param line - The script line the note belongs to.
 * @param takeId - The take the note points at.
 * @param text - The note text in Persian or English.
 * @returns The note input, or undefined when it is not valid.
 */
export function buildTakeLineNoteInput(
  line: TakeLineView,
  takeId: string,
  text: string,
): NoteInput | undefined {
  if (takeById(line, takeId) === undefined) {
    return undefined;
  }
  const candidate: NoteInput = { scope: 'take', ref: takeId, text: text.trim() };
  const parsed = parseNoteInput(candidate);
  return parsed.ok ? parsed.value : undefined;
}
