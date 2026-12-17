import type { FrameRange } from '@cutwright/core';
import type { Note } from '@cutwright/schema';

import type { DirectChange } from '../contracts/stations.js';
import { FeedbackEventTable, buildResponseDiff } from '../../../learn/src/feedback/index.js';
import type {
  FeedbackDiffChange,
  FeedbackEventKind,
  FeedbackEventRow,
  FeedbackFrameRange,
  FeedbackStation,
  FeedbackTopic,
  RecordFeedbackInput,
  RevisionResponseInput,
  StationDecision,
  StationDecisionInput,
  SyncedFeedbackEventInput,
  SyncedIngestResult,
} from '../../../learn/src/feedback/index.js';

/**
 * Station hooks for feedback events (P13.01): the feedback table types
 * the station service uses, the port it writes through, and the small
 * mappers that turn station notes and direct changes into the stored
 * `feedback_events` columns. The concrete table lives in `@cutwright/learn`
 * (`plan/architecture.md` section 2: `learn` sits below `server`); this
 * module is the one seam stations depend on.
 */
export { FeedbackEventTable, buildResponseDiff };
export type {
  FeedbackDiffChange,
  FeedbackEventKind,
  FeedbackEventRow,
  FeedbackFrameRange,
  FeedbackStation,
  FeedbackTopic,
  RecordFeedbackInput,
  RevisionResponseInput,
  StationDecision,
  StationDecisionInput,
  SyncedFeedbackEventInput,
  SyncedIngestResult,
};

/**
 * The port methods the station service calls on the feedback table:
 * record one event, attach a revision response, settle outcomes, ingest
 * a synced standalone event and list the stored rows. The full table
 * surface is required so the station service's feedback readers never
 * call a method an injected sink lacks;
 * a fake can implement every method for tests, and the server service
 * option accepts any matching sink.
 */
export type StationFeedbackSink = Pick<
  FeedbackEventTable,
  'record' | 'attachRevisionResponse' | 'settleDecision' | 'ingestSynced' | 'list'
>;

/**
 * The frame range a station note points at, in the feedback table
 * shape: a range note keeps its exact end-exclusive span, a frame note
 * becomes the one-frame span it points at, and caption, take and
 * station notes carry no timeline range.
 *
 * @param note - The stored note.
 * @returns The frame range, or null when the note has none.
 */
export function feedbackRangeForNote(
  note: Pick<Note, 'scope' | 'startFrame' | 'endFrame'>,
): FeedbackFrameRange | null {
  if (note.scope === 'range' && note.startFrame !== undefined && note.endFrame !== undefined) {
    return { start: note.startFrame, end: note.endFrame };
  }
  if (note.scope === 'frame' && note.startFrame !== undefined) {
    return { start: note.startFrame, end: note.startFrame + 1 };
  }
  return null;
}

/**
 * The topic a direct change carries in feedback: captions for caption
 * text, cut for a cut nudge, graphics for a cue toggle, and other for a
 * take pick (the topic vocabulary has no takes topic).
 *
 * @param change - The applied direct change.
 * @returns The feedback topic.
 */
export function feedbackTopicForDirectChange(change: DirectChange): FeedbackTopic {
  switch (change.kind) {
    case 'caption-text':
      return 'captions';
    case 'cut-nudge':
      return 'cut';
    case 'cue-toggle':
      return 'graphics';
    case 'take':
      return 'other';
  }
}

/**
 * The frame range a direct change carries in feedback: the first changed
 * range (a direct change touches one target, so the list holds at most
 * one range), or null when the change names no range.
 *
 * @param changedRanges - Ranges the direct change touched.
 * @returns The feedback frame range, or null.
 */
export function feedbackRangeForDirectChange(
  changedRanges: FrameRange[] | null,
): FeedbackFrameRange | null {
  const first = changedRanges?.[0];
  return first === undefined ? null : { start: first.start, end: first.end };
}
