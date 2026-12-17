import { STATION_NAMES, defaultStationNames, resolveStationNames } from '@cutwright/schema';
import type { Preset, ProjectRole, StationName } from '@cutwright/schema';

import type { FormatKind } from '../api/client.js';
import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import { diffValues } from './diff.js';
import { translateFormats } from './messages.js';
import type { FormatsMessageKey } from './messages.js';
import type {
  FormatVersionDiff,
  FormatVersionDraft,
  FormatVersionEntry,
  FormatVersionView,
  FormatView,
  PresetSummary,
} from './types.js';

/**
 * Pure rules of the creators and formats pages (task P10.14):
 * ordering, version numbering, newest-first history, undo drafts
 * that restore an earlier version as a new version, diffs across the
 * format content, preset summaries and the hand-edit validation.
 * Every helper is pure so unit tests pin the behaviour without a
 * browser, as the other P10 app tasks do.
 */

/** Kind order for stable lists: reels first, then stories, then YouTube. */
const KIND_RANK: Readonly<Record<FormatKind, number>> = {
  reel: 0,
  story: 1,
  youtube: 2,
};

/**
 * Whether a role may edit a format by hand (`plan/factory.md`
 * section 4a: format changes belong to owners). The server enforces
 * the same owner minimum on `POST /api/formats/:id/versions`.
 *
 * @param role - The signed-in user's role.
 * @returns True only for the owner.
 */
export function canEditFormat(role: ProjectRole): boolean {
  return role === 'owner';
}

/**
 * The name a format is listed under: its display name, else its
 * creator slug and kind, else its id. Lower-cased for sorting only.
 *
 * @param format - The format view.
 * @returns The sort key.
 */
function formatSortLabel(format: FormatView): string {
  return (
    format.displayName ?? `${format.creatorSlug ?? ''} ${format.kind} ${format.id}`
  ).toLowerCase();
}

/**
 * Orders formats by creator name, kind order and label, keeping the
 * input array untouched. Creators with no display name sort by slug
 * or id.
 *
 * @param formats - The formats to order.
 * @returns A new ordered array.
 */
export function sortFormats(formats: readonly FormatView[]): FormatView[] {
  return [...formats].sort((first, second) => {
    const firstCreator = (
      first.creatorDisplayName ??
      first.creatorSlug ??
      first.creatorId
    ).toLowerCase();
    const secondCreator = (
      second.creatorDisplayName ??
      second.creatorSlug ??
      second.creatorId
    ).toLowerCase();
    if (firstCreator !== secondCreator) {
      return firstCreator < secondCreator ? -1 : 1;
    }
    const kindDifference = KIND_RANK[first.kind] - KIND_RANK[second.kind];
    if (kindDifference !== 0) {
      return kindDifference;
    }
    const firstLabel = formatSortLabel(first);
    const secondLabel = formatSortLabel(second);
    if (firstLabel !== secondLabel) {
      return firstLabel < secondLabel ? -1 : 1;
    }
    return first.id < second.id ? -1 : first.id === second.id ? 0 : 1;
  });
}

/**
 * The newest version of a format: the last row in write order, which
 * is how the server lists versions. Undefined before the first save.
 *
 * @param versions - The format's versions in write order.
 * @returns The newest version, or undefined.
 */
export function latestFormatVersion(
  versions: readonly FormatVersionView[],
): FormatVersionView | undefined {
  return versions[versions.length - 1];
}

/**
 * Identifies the format content a draft was seeded from: the format
 * id and the latest version id. A reload that returns the same key
 * keeps the owner's unsaved edits; another format or newest version
 * seeds a fresh draft.
 *
 * @param formatId - The loaded format id.
 * @param versions - The format's versions in write order.
 * @returns The stable draft source key.
 */
export function formatDraftSourceKey(
  formatId: string,
  versions: readonly FormatVersionView[],
): string {
  return `${formatId}\u0000${latestFormatVersion(versions)?.id ?? ''}`;
}

/**
 * The 1-based number of one version in write order (v1 is the first),
 * or null when the id is not in the list.
 *
 * @param versions - The format's versions in write order.
 * @param versionId - Version id to locate.
 * @returns The version number, or null.
 */
export function versionNumber(
  versions: readonly FormatVersionView[],
  versionId: string,
): number | null {
  const index = versions.findIndex((version) => version.id === versionId);
  return index === -1 ? null : index + 1;
}

/**
 * The version history for display, newest first, with each version's
 * 1-based write number. The input array is not mutated.
 *
 * @param versions - The format's versions in write order.
 * @returns Entries newest first.
 */
export function versionHistory(versions: readonly FormatVersionView[]): FormatVersionEntry[] {
  return versions.map((version, index) => ({ version, number: index + 1 })).reverse();
}

/**
 * Finds the parent version of one version, or undefined for the root
 * version or a missing parent.
 *
 * @param versions - The format's versions in write order.
 * @param version - The version whose parent to find.
 * @returns The parent version, or undefined.
 */
export function parentVersion(
  versions: readonly FormatVersionView[],
  version: FormatVersionView,
): FormatVersionView | undefined {
  if (version.parentId === null) {
    return undefined;
  }
  return versions.find((candidate) => candidate.id === version.parentId);
}

/**
 * The station line of a version: its recorded list when non-empty,
 * else the preset's own stations or the kind default. A narrow P9.13
 * version reply omits the stations list, which arrives as empty; this
 * keeps the page showing the line the format actually uses.
 *
 * @param version - The version to read.
 * @param kind - The format kind, for the default line.
 * @returns Station names in line order.
 */
export function effectiveVersionStations(
  version: FormatVersionView,
  kind: FormatKind,
): StationName[] {
  if (version.stations.length > 0) {
    return [...version.stations];
  }
  return resolveStationNames(version.preset.stations, kind);
}

/**
 * Compares two format versions across their preset, playbook, rubric,
 * stations and golden set, with deterministic path order.
 *
 * @param from - Earlier version.
 * @param to - Later version.
 * @returns The diff of the two versions.
 */
export function diffFormatVersions(
  from: FormatVersionView,
  to: FormatVersionView,
): FormatVersionDiff {
  const before = {
    preset: from.preset,
    playbook: from.playbook,
    rubric: from.rubric,
    stations: from.stations,
    goldenSet: from.goldenSet,
  };
  const after = {
    preset: to.preset,
    playbook: to.playbook,
    rubric: to.rubric,
    stations: to.stations,
    goldenSet: to.goldenSet,
  };
  return {
    fromVersionId: from.id,
    toVersionId: to.id,
    changes: diffValues(before, after),
  };
}

/**
 * A one-line text form of a diff value for the diff panel: strings
 * stay plain text, scalars become their string form, structured values
 * become indented JSON, and absence is empty text.
 *
 * @param value - The value from one side of a change.
 * @returns Its display text.
 */
export function formatDiffValue(value: unknown): string {
  if (value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value, null, 2);
}

/**
 * The form draft of one stored version, with its content copied so
 * edits never touch the loaded history, and an empty reason for the
 * next save. With a format kind, an absent station list (the narrow
 * P9.13 reply) resolves to the kind or preset default.
 *
 * @param version - The version to edit.
 * @param kind - The format kind, for the station fallback.
 * @returns A fresh draft.
 */
export function draftFromVersion(
  version: FormatVersionView,
  kind?: FormatKind,
): FormatVersionDraft {
  return {
    preset: structuredClone(version.preset),
    playbook: version.playbook,
    rubric: version.rubric,
    stations: kind === undefined ? [...version.stations] : effectiveVersionStations(version, kind),
    goldenSet: version.goldenSet,
    reason: '',
  };
}

/**
 * The starting draft of a format with no versions yet: an empty
 * playbook, rubric and golden set with the kind's default stations.
 *
 * @param kind - The format kind.
 * @returns A fresh draft.
 */
export function emptyVersionDraft(kind: FormatKind): FormatVersionDraft {
  return {
    preset: { version: 1 },
    playbook: '',
    rubric: '',
    stations: defaultStationNames(kind),
    goldenSet: '',
    reason: '',
  };
}

/**
 * The first problem with a draft a person is about to save, checked
 * in form order (reason, then stations), or null when it can be sent.
 *
 * @param draft - The typed draft.
 * @returns The message key of the problem, or null.
 */
export function validateVersionDraft(draft: FormatVersionDraft): FormatsMessageKey | null {
  if (draft.reason.trim() === '') {
    return 'formats.reasonRequired';
  }
  if (draft.stations.length === 0) {
    return 'formats.stationsRequired';
  }
  return null;
}

/**
 * Toggles one station in a station list and returns the selection in
 * canonical line order (`STATION_NAMES`), because the station list of
 * a format must be in line order without repeats.
 *
 * @param stations - Currently selected stations.
 * @param station - The station to add or remove.
 * @returns A fresh list in canonical order.
 */
export function toggleStation(
  stations: readonly StationName[],
  station: StationName,
): StationName[] {
  const selected = new Set(stations);
  if (selected.has(station)) {
    selected.delete(station);
  } else {
    selected.add(station);
  }
  return STATION_NAMES.filter((name) => selected.has(name));
}

/**
 * The draft that undoes a version: the restored version's content with
 * the given reason, published as a new version so history is never
 * rewritten. With a format kind, an absent station list resolves to
 * the kind or preset default.
 *
 * @param restored - The version whose values are restored.
 * @param reason - Reason text for the new version.
 * @param kind - The format kind, for the station fallback.
 * @returns A fresh draft.
 */
export function buildUndoDraft(
  restored: FormatVersionView,
  reason: string,
  kind?: FormatKind,
): FormatVersionDraft {
  return {
    preset: structuredClone(restored.preset),
    playbook: restored.playbook,
    rubric: restored.rubric,
    stations:
      kind === undefined ? [...restored.stations] : effectiveVersionStations(restored, kind),
    goldenSet: restored.goldenSet,
    reason,
  };
}

/**
 * Applies a published version to the history list: appends the new
 * version, or replaces an existing row with the same id instead of
 * duplicating it. The input array is not mutated.
 *
 * @param versions - The versions currently shown.
 * @param published - The version the server returned.
 * @returns A fresh list in write order.
 */
export function applyVersion(
  versions: readonly FormatVersionView[],
  published: FormatVersionView,
): FormatVersionView[] {
  const index = versions.findIndex((version) => version.id === published.id);
  if (index === -1) {
    return [...versions, published];
  }
  return versions.map((version, position) => (position === index ? published : version));
}

/**
 * The summary values of a preset, leaving absent sections null so a
 * partial preset renders only what it sets.
 *
 * @param preset - The stored preset.
 * @returns The summary fields.
 */
export function presetSummary(preset: Preset): PresetSummary {
  return {
    width: preset.format?.width ?? null,
    height: preset.format?.height ?? null,
    fps: preset.format?.fps ?? null,
    exportProfile: preset.format?.export ?? null,
    lufs: preset.sound?.master?.lufs ?? null,
  };
}

/**
 * The author text of a version: its stored actor, or the unknown
 * author text when the reply did not record one.
 *
 * @param author - Stored author actor or null.
 * @param language - The language to write the fallback in.
 * @returns The author text.
 */
export function formatVersionAuthorText(author: string | null, language: AppLanguage): string {
  return author ?? translateFormats(language, 'formats.unknownAuthor');
}

/**
 * The label of a version number in the language, such as `v2` in
 * English or `نسخه‌ی ۲` in Persian.
 *
 * @param number - The 1-based version number.
 * @param language - The language to write in.
 * @returns The version label.
 */
export function versionLabel(number: number, language: AppLanguage): string {
  return translateFormats(language, 'formats.versionLabel', {
    number: formatNumber(number, language),
  });
}

/**
 * The path of the formats list page.
 *
 * @returns `/formats`.
 */
export function formatsPath(): string {
  return '/formats';
}

/**
 * The path of one format page.
 *
 * @param formatId - The format id.
 * @returns A path such as `/formats/f-1`, with the id encoded.
 */
export function formatPath(formatId: string): string {
  return `/formats/${encodeURIComponent(formatId)}`;
}
