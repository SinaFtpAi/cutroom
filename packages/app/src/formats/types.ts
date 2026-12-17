import type { Preset, StationName } from '@cutwright/schema';

import type { FormatKind } from '../api/client.js';

/**
 * App-side views of formats and their versions (task P10.14). The app
 * may import only `@cutwright/schema`, so these plain data shapes mirror
 * the format rows of `plan/architecture.md` section 11 and are parsed
 * at the boundary in `./api.js`. The P9.13 routes answer with the
 * narrow row (id, workspace, creator, kind, head) today, so optional
 * creator and version content fields are filled with safe defaults
 * there and the pages stay readable until the server sends them.
 */

/**
 * One format as the pages show it: the narrow route row plus the
 * optional creator details and display name the format pages need.
 */
export interface FormatView {
  /** Stable format id. */
  id: string;
  /** Owning workspace id, or empty when an older reply omits it. */
  workspaceId: string;
  /** Owning creator id, falling back to the creator slug or id. */
  creatorId: string;
  /** Format kind: reel, story or youtube. */
  kind: FormatKind;
  /** Newest version id, or null before the first version. */
  currentVersionId: string | null;
  /** Path-safe creator slug, when the server sends it. */
  creatorSlug: string | null;
  /** Creator display name, when the server sends it. */
  creatorDisplayName: string | null;
  /** Creator handle, when the server sends it. */
  creatorHandle: string | null;
  /** Creator profile text, when the server sends it. */
  creatorProfile: string | null;
  /** Optional format display name. */
  displayName: string | null;
}

/**
 * One format version (`format_versions`, section 11): the preset,
 * playbook, rubric, stations and golden set, with its parent, author
 * and reason so every save is a versioned line. Fields the narrow
 * P9.13 view omits default to empty values and `null` parent/author.
 */
export interface FormatVersionView {
  /** Stable version id. */
  id: string;
  /** Owning format id. */
  formatId: string;
  /** Previous version id, or null for the first version. */
  parentId: string | null;
  /** Full preset of this version. */
  preset: Preset;
  /** Playbook text agents read at every station. */
  playbook: string;
  /** Judge rubric text. */
  rubric: string;
  /**
   * Station line in order. Empty means the narrow reply omitted it;
   * {@link effectiveVersionStations} then applies the format default.
   */
  stations: StationName[];
  /** Golden set notes or entry text; empty when none or omitted. */
  goldenSet: string;
  /** Author actor such as `user:u-1`, or null when not recorded. */
  author: string | null;
  /** One line saying why this version exists. */
  reason: string;
  /** Proposal that produced the version, when one did. */
  proposalId: string | null;
  /** When the version was written (ISO 8601). */
  createdAt: string;
}

/**
 * What the hand-edit form sends to publish a new version: the full
 * content plus a required reason. Undo builds the same shape from an
 * earlier version's content so history is never rewritten.
 */
export interface FormatVersionDraft {
  /** Full preset carried from the version being edited. */
  preset: Preset;
  /** Playbook text of the new version. */
  playbook: string;
  /** Judge rubric text of the new version. */
  rubric: string;
  /** Station line in canonical order. */
  stations: StationName[];
  /** Golden set notes or entry text. */
  goldenSet: string;
  /** Why this version exists (non-empty after trimming). */
  reason: string;
}

/**
 * One difference between two versions: a dotted key path with array
 * indexes, the kind of change, and the values on each side. Mirrors
 * the server `VersionChange` shape without importing the server.
 */
export interface FormatVersionChange {
  /** Path such as `playbook`, `stations[1]` or `preset.format.fps`. */
  path: string;
  /** Whether the value appeared, disappeared or changed. */
  kind: 'added' | 'removed' | 'changed';
  /** Value in the earlier version, when present. */
  before?: unknown;
  /** Value in the later version, when present. */
  after?: unknown;
}

/**
 * The difference between two format versions of one format.
 */
export interface FormatVersionDiff {
  /** Earlier version id. */
  fromVersionId: string;
  /** Later version id. */
  toVersionId: string;
  /** Changed paths in deterministic path order. */
  changes: FormatVersionChange[];
}

/**
 * One version in the history list with its 1-based write number.
 */
export interface FormatVersionEntry {
  /** The stored version. */
  version: FormatVersionView;
  /** 1-based version number in write order (v1 is the first). */
  number: number;
}

/**
 * The preset values the format page summarises, with absent sections
 * left null so a partial preset renders only what it sets.
 */
export interface PresetSummary {
  /** Output width in pixels, or null when unset. */
  width: number | null;
  /** Output height in pixels, or null when unset. */
  height: number | null;
  /** Output frame rate, or null when unset. */
  fps: number | null;
  /** Export profile name, or null when unset. */
  exportProfile: string | null;
  /** Integrated loudness master in LUFS, or null when unset. */
  lufs: number | null;
}
