import type { Actor, Preset, StationKind, StationName } from '@cutwright/schema';

import type { StationEditRecord, StationVersionRecord } from '../stations/index.js';

/**
 * One edit version row (`edit_versions`, section 11): reused from the
 * station line so both services share one record shape and one chain.
 */
export type EditVersionRecord = StationVersionRecord;

/**
 * One edit record known to the version service; the station line's edit
 * record already carries the project, title, kind, fps and head.
 */
export type EditRecord = StationEditRecord;

/**
 * One format row (`formats`, section 11) plus the creator slug and
 * workspace name its export paths need until the creator and workspace
 * tables have their own service.
 */
export interface FormatRecord {
  /** Stable format id (UUID). */
  id: string;
  /** Owning workspace id. */
  workspaceId: string;
  /** Owning creator id. */
  creatorId: string;
  /** Format kind; picks the default station line. */
  kind: StationKind;
  /** Newest `format_versions` row id, or null before the first version. */
  currentVersionId: string | null;
  /** Path-safe creator slug used in exported files. */
  creatorSlug: string;
  /** Workspace name written into `cutwright.workspace.yaml`. */
  workspaceName: string;
  /** Creation time (ISO 8601). */
  createdAt: string;
}

/**
 * One format version row (`format_versions`, section 11): the preset,
 * playbook, rubric and station line, with its parent version id so the
 * history is a chain like edit versions (`factory.md` section 2).
 */
export interface FormatVersionRecord {
  /** Stable version id (UUID). */
  id: string;
  /** Owning format id. */
  formatId: string;
  /** Previous format version id, or null for the first version. */
  parentId: string | null;
  /** Full preset of this version. */
  preset: Preset;
  /** Playbook text agents read at every station. */
  playbook: string;
  /** Judge rubric text. */
  rubric: string;
  /** Golden set YAML text; absent or empty means no stored golden set. */
  golden?: string | undefined;
  /** Station names of the line, in order. */
  stations: StationName[];
  /** Who wrote the version: person, agent run, server or import. */
  author: Actor;
  /** One line saying why this version exists. */
  reason: string;
  /** When the version was written (ISO 8601). */
  createdAt: string;
}

/**
 * Where one edit lives in the workspace layout (`spec.md` section 1.1)
 * and which format it belongs to, kept beside the version chain for
 * export and pull.
 */
export interface EditExportMeta {
  /** Edit id. */
  editId: string;
  /** Format the edit belongs to, when known. */
  formatId: string | null;
  /** Path-safe creator slug, such as `demo`. */
  creatorSlug: string;
  /** Path-safe edit slug, such as `launch-reel`. */
  slug: string;
  /** Edit number in its creator and kind, written before the slug. */
  number: number;
}

/**
 * One difference between two edit versions: a dotted key path with
 * array indexes, the kind of change, and the values on each side.
 */
export interface VersionChange {
  /** Path such as `title`, `sources[1]` or `captions.overrides.L01`. */
  path: string;
  /** Whether the value appeared, disappeared or changed. */
  kind: 'added' | 'removed' | 'changed';
  /** Value in the earlier version, when present. */
  before?: unknown;
  /** Value in the later version, when present. */
  after?: unknown;
}

/**
 * The difference between any two versions of one edit, with both
 * digests so callers can check which versions were compared.
 */
export interface VersionDiff {
  /** Owning edit id. */
  editId: string;
  /** Earlier version id. */
  fromVersionId: string;
  /** Later version id. */
  toVersionId: string;
  /** SHA-256 of the earlier spec. */
  fromSha256: string;
  /** SHA-256 of the later spec. */
  toSha256: string;
  /** Changed paths in deterministic path order. */
  changes: VersionChange[];
}
