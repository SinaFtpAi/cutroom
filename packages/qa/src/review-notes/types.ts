/**
 * Shared constants, finding codes and document types for review notes.
 */
import type { Rate } from '@cutroom/core';

export const REVIEW_NOTES_FILENAME = 'review_notes.json';

/** Folder under the edit folder that stores per-draft frame maps. */
export const REVIEW_FRAME_MAPS_DIRNAME = 'review_frame_maps';

/**
 * Finding code for an unreadable, missing or malformed review notes or
 * frame map file (`CR-E7401`, registered by P6.08).
 */
export const REVIEW_CORRUPT_CODE = 'CR-E7401' as const;

/**
 * Finding code for an invalid review note, draft, frame, region or
 * timestamp input (`CR-E7402`, registered by P6.08).
 */
export const REVIEW_INPUT_CODE = 'CR-E7402' as const;

/**
 * Finding code for a review pack that could not be written or whose
 * required input was missing (`CR-E7403`, registered by P6.08).
 */
export const REVIEW_PACK_IO_CODE = 'CR-E7403' as const;

/**
 * Finding code for a failed filesystem operation or lock wait on the
 * review notes store (`CR-E7404`, registered by P6.08).
 */
export const REVIEW_IO_CODE = 'CR-E7404' as const;

/** Every finding code this module throws or reports. */
export type ReviewFindingCode =
  | typeof REVIEW_CORRUPT_CODE
  | typeof REVIEW_INPUT_CODE
  | typeof REVIEW_PACK_IO_CODE
  | typeof REVIEW_IO_CODE;

/** Default author recorded when a caller names none (not a person). */
export const DEFAULT_ACTOR = 'reviewer';

/** Frame content hashes are lowercase SHA-256 hex digests. */
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Lock lease age after which a holder without heartbeats is stale. */
export const LOCK_STALE_MS = 30_000;

/**
 * Lease refresh interval in milliseconds. It stays well below
 * LOCK_STALE_MS so a live transaction hashing a large draft video
 * keeps its lock fresh and is never taken over; the file handle
 * refreshes only its own inode even if the path was replaced.
 */
export const LOCK_HEARTBEAT_MS = 5_000;

/** Longest a store waits for another process's lock before failing. */
export const LOCK_WAIT_MS = 5_000;

/** Delay between lock attempts in milliseconds. */
export const LOCK_RETRY_MS = 10;

/** Valid note statuses from the Studio review notes vocabulary. */
export const NOTE_STATUSES = ['open', 'resolved', 'reopened'] as const;

/** Valid stale reasons a reconciled note can carry. */
export const STALE_REASONS = ['frame_content_changed', 'frame_missing'] as const;

/**
 * Note lifecycle status: freshly created, answered, or reopened after
 * a reviewer found the answer incomplete.
 */
export type ReviewNoteStatus = (typeof NOTE_STATUSES)[number];

/** Why a note no longer matches its frame's current content. */
export type ReviewStaleReason = (typeof STALE_REASONS)[number];

/**
 * A normalized frame region drawn by a reviewer: fractions in `[0, 1]`
 * so the box survives any player viewport size.
 */
export interface ReviewRegion {
  /** Left edge as a frame fraction. */
  x: number;
  /** Top edge as a frame fraction. */
  y: number;
  /** Width as a frame fraction. */
  width: number;
  /** Height as a frame fraction. */
  height: number;
}

/** A pixel rectangle for crop coordinates, in frame pixels. */
export interface ReviewCrop {
  /** Left edge in pixels. */
  x: number;
  /** Top edge in pixels. */
  y: number;
  /** Crop width in pixels. */
  width: number;
  /** Crop height in pixels. */
  height: number;
}

/** A named segment span inside one draft's frame map. */
export interface ReviewSegment {
  /** First frame of the segment, inclusive. */
  startFrame: number;
  /** First frame after the segment, exclusive. */
  endFrame: number;
  /** Shared-body content fingerprint, when the caller tracks one. */
  fingerprint?: string;
}

/** One decoded frame in a draft's frame map. */
export interface ReviewFrame {
  /** Zero-based decoded frame index. */
  frame: number;
  /** Frame presentation time in seconds at the draft's rate. */
  seconds: number;
  /** SHA-256 content hash of the decoded frame. */
  contentHash: string;
}

/** A draft's frame map: the frame-to-content-hash table notes bind to. */
export interface ReviewFrameMap {
  /** Frame map format version. */
  version: 1;
  /** Draft this map belongs to. */
  draftId: string;
  /** Variant label the draft belongs to. */
  variantId: string;
  /** Video file the map was measured from. */
  videoPath: string;
  /** Frame rate the frame numbers are counted at. */
  rate: Rate;
  /** Number of decoded frames. */
  frameCount: number;
  /** SHA-256 of the whole video file. */
  fileSha256: string;
  /** One entry per decoded frame, in frame order. */
  frames: ReviewFrame[];
}

/** Input to {@link createReviewFrameMap}. */
export interface CreateReviewFrameMapInput {
  /** Draft id the map names. */
  draftId: string;
  /** Variant id the draft names. */
  variantId: string;
  /** Video path the map was measured from. */
  videoPath: string;
  /** Frame rate of the video. */
  rate: Rate;
  /** One decoded-frame content hash per frame, in order. */
  frameHashes: readonly string[];
  /** SHA-256 of the whole video file. */
  fileSha256: string;
}

/** One historical transition on a review note. */
export interface ReviewNoteHistoryEntry {
  /** Action that produced the entry. */
  action: 'created' | 'resolved' | 'reopened';
  /** ISO timestamp of the transition. */
  at: string;
  /** Author who made the transition. */
  by: string;
  /** Note status after the transition. */
  status: ReviewNoteStatus;
  /** Optional reviewer comment attached to the transition. */
  comment?: string;
}

/** One frame-anchored review note stored in `review_notes.json`. */
export interface ReviewNote {
  /** Short id such as `N001`. */
  id: string;
  /** Draft the note was created on. */
  draftId: string;
  /** Variant the note belongs to across rebuilds. */
  variantId: string;
  /** Segment name the note fell into, such as `opening` or `body`. */
  segment: string;
  /** Segment frame range `[startFrame, endFrame)` when known. */
  segmentRange: [number, number] | null;
  /** Zero-based decoded frame the note points at. */
  frameIndex: number;
  /** Frame time in seconds at note creation. */
  seconds: number;
  /** Content hash of the frame the reviewer saw. */
  contentHash: string;
  /** Content hash of the same frame in the latest draft, or null. */
  currentContentHash: string | null;
  /** Line id resolved from the timeline, when known. */
  lineId: string | null;
  /** Shot id resolved from the timeline, when known. */
  shotId: string | null;
  /** Normalized region the reviewer boxed, when any. */
  region: ReviewRegion | null;
  /** Note text. */
  text: string;
  /** Current lifecycle status. */
  status: ReviewNoteStatus;
  /** Whether the latest draft's frame hash or length no longer matches. */
  stale: boolean;
  /** Why the note is stale, or null when fresh. */
  staleReason: ReviewStaleReason | null;
  /** ISO creation time. */
  createdAt: string;
  /** ISO time of the last change. */
  updatedAt: string;
  /** Ordered history of the note. */
  history: ReviewNoteHistoryEntry[];
  /** Original timestamp text for imported legacy notes. */
  migratedFromTimestamp: string | null;
  /** Whether an imported timestamp was ambiguous. */
  ambiguous: boolean;
  /** Ambiguity reasons joined by `; `, or null. */
  ambiguityReason: string | null;
}

/** Registry record of one registered draft. */
export interface ReviewDraftRecord {
  /** Draft id. */
  draftId: string;
  /** Variant label. */
  variantId: string;
  /** Resolved video file path. */
  videoPath: string;
  /** SHA-256 of the video file when registered. */
  fileSha256: string;
  /** Frame map file path relative to the edit folder. */
  frameMapFile: string;
  /** Source fingerprints the approval binds to. */
  sourceFingerprints: Record<string, string>;
  /** Named segment spans the approval binds to. */
  segments: Record<string, ReviewSegment>;
  /** Crop configuration the approval binds to. */
  crop: ReviewCrop | null;
  /** ISO registration time. */
  registeredAt: string;
}

/** One note's frame snapshot inside an approval. */
export interface ReviewApprovalNoteFrame {
  /** Frame index the note pointed at when approved. */
  frameIndex: number;
  /** Frame content hash when approved, or null if the frame was missing. */
  contentHash: string | null;
}

/** A reviewer's approval snapshot for one variant. */
export interface ReviewApproval {
  /** Variant label the approval belongs to. */
  variantId: string;
  /** Draft approved. */
  draftId: string;
  /** Reviewer actor recorded. */
  approvedBy: string;
  /** ISO approval time. */
  approvedAt: string;
  /** Whole-file render SHA-256 approved. */
  renderFingerprint: string;
  /** Source fingerprints approved. */
  sourceFingerprints: Record<string, string>;
  /** Segment fingerprints approved. */
  segmentFingerprints: Record<string, string>;
  /** Crop configuration approved. */
  crop: ReviewCrop | null;
  /** Note-frame snapshot approved. */
  noteFrames: Record<string, ReviewApprovalNoteFrame>;
}

/** Result of checking one approval against current state. */
export interface ReviewApprovalStatus {
  /** True when nothing in the snapshot changed. */
  valid: boolean;
  /** Named invalidation reasons, empty when valid. */
  reasons: string[];
}

/**
 * Current state one approval is compared with in
 * {@link evaluateApprovalInvalidation}.
 */
export interface ReviewApprovalCurrentState {
  /** True when the render file is missing or unreadable. */
  renderMissing?: boolean;
  /** Current whole-file render SHA-256. */
  renderFingerprint?: string;
  /** Current source fingerprints. */
  sourceFingerprints?: Record<string, string>;
  /** Current segment fingerprints. */
  segmentFingerprints?: Record<string, string>;
  /** Current crop configuration. */
  crop?: ReviewCrop | null;
  /** Current note-frame snapshot keyed by note id. */
  noteFrames?: Record<string, ReviewApprovalNoteFrame>;
}

/** The whole `review_notes.json` document. */
export interface ReviewNotesDocument {
  /** Document format version. */
  schemaVersion: 1;
  /** Registered drafts keyed by draft id. */
  drafts: Record<string, ReviewDraftRecord>;
  /** All review notes in creation order. */
  notes: ReviewNote[];
  /** Saved approvals keyed by variant id. */
  approvals: Record<string, ReviewApproval>;
  /** Latest registered draft id per variant. */
  latestDraftByVariant: Record<string, string>;
  /** Latest shared-body fingerprint across variants, when any. */
  currentSharedBody: string | null;
}

/** Options for {@link ReviewNotesStore}. */
export interface ReviewNotesStoreOptions {
  /** Clock seam returning ISO timestamps; defaults to the system clock. */
  now?: () => string;
}

/** Input to {@link ReviewNotesStore.registerDraft}. */
export interface RegisterReviewDraftInput {
  /** Unique draft id. */
  draftId: string;
  /** Variant label such as `A` or `B`. */
  variantId: string;
  /** Video or proxy path the draft represents. */
  videoPath: string;
  /** Frame rate, when the store builds the frame map from hashes. */
  rate?: Rate;
  /** Per-frame content hashes, when the store builds the frame map. */
  frameHashes?: readonly string[];
  /** Pre-built frame map, when the caller already measured it. */
  frameMap?: ReviewFrameMap;
  /** Optional source fingerprints for approval invalidation. */
  sourceFingerprints?: Record<string, string>;
  /** Optional named segment spans for approval invalidation. */
  segments?: Record<string, ReviewSegment>;
  /** Optional crop configuration for approval invalidation. */
  crop?: ReviewCrop | null;
  /** Reuse an existing draft id with a different video fingerprint. */
  overwrite?: boolean;
}

/** Input to {@link ReviewNotesStore.addNote}. */
export interface AddReviewNoteInput {
  /** Registered draft id. */
  draftId: string;
  /** Zero-based decoded frame index. */
  frameIndex: number;
  /** Note text; blank text is refused. */
  text: string;
  /** Variant override; defaults to the draft's variant. */
  variantId?: string;
  /** Explicit segment name; inferred from draft segments when omitted. */
  segment?: string;
  /** Explicit line id; resolved from the timeline when omitted. */
  lineId?: string | null;
  /** Explicit shot id; resolved from the timeline when omitted. */
  shotId?: string | null;
  /** Normalized frame region. */
  region?: ReviewRegion | null;
  /** Parsed timeline or captions JSON used to resolve line and shot. */
  timeline?: unknown;
  /** Author recorded in history. */
  author?: string;
}

/** Options for note resolve/reopen transitions. */
export interface NoteTransitionOptions {
  /** Author recorded in history. */
  actor?: string;
  /** Optional comment attached to the transition. */
  comment?: string;
}

/** Options for {@link ReviewNotesStore.approveDraft}. */
export interface ApprovalOptions {
  /** Reviewer actor recorded on the approval. */
  actor?: string;
}

/** Filter for {@link ReviewNotesStore.listNotes}. */
export interface ReviewNoteFilter {
  /** Keep only notes of this variant. */
  variantId?: string;
  /** Keep only notes with this status. */
  status?: ReviewNoteStatus;
  /** Keep only notes of this draft. */
  draftId?: string;
}

/** One legacy timestamp note to import. */
export interface TimestampNoteInput {
  /** Timestamp text: seconds, `mm:ss.ff` or `hh:mm:ss:ff`. */
  timestamp: string;
  /** Note text. */
  text: string;
}

/** Options for {@link ReviewNotesStore.importTimestampNotes}. */
export interface ImportTimestampsOptions {
  /** Parsed timeline or captions JSON used to resolve line and shot. */
  timeline?: unknown;
  /** Author recorded in history; defaults to `migration`. */
  author?: string;
}

/** Parsed timestamp result from {@link parseTimestampToSeconds}. */
export interface ParsedTimestamp {
  /** Timestamp in seconds. */
  seconds: number;
  /** True when the spelling is ambiguous (centiseconds vs frames). */
  ambiguous: boolean;
  /** Human-readable ambiguity reason, or null. */
  ambiguityReason: string | null;
}

/** Frame lookup result from {@link lookupFrameBySeconds}. */
export interface FrameLookup {
  /** Nearest decoded frame index. */
  frameIndex: number;
  /** True when the time sits near a frame boundary or outside range. */
  ambiguous: boolean;
  /** Human-readable ambiguity reason, or null. */
  ambiguityReason: string | null;
}

/** Resolved timeline location of one frame from {@link resolveLineAndShot}. */
export interface TimelineLocation {
  /** Line or segment id, or null when unmatched. */
  lineId: string | null;
  /** Shot id, or null when unmatched. */
  shotId: string | null;
}
