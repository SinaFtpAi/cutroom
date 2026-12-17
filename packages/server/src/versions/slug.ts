import type { StationKind } from '@cutwright/schema';

/** Two-digit minimum width of the edit folder number in `spec.md` section 1.1. */
const EDIT_NUMBER_WIDTH = 2;

/**
 * Pattern of one path-safe slug segment: lowercase letters and digits
 * joined by single hyphens, which also excludes `.` and `..`.
 */
export const PATH_SAFE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Checks whether a string is one path-safe slug segment.
 *
 * @param value - Candidate creator or edit slug.
 * @returns True when the value matches {@link PATH_SAFE_SLUG_PATTERN}.
 */
export function isPathSafeSlug(value: string): boolean {
  return PATH_SAFE_SLUG_PATTERN.test(value);
}

/**
 * Folds a human title into a path-safe lowercase slug, the fallback
 * edit folder name when an edit has no slug metadata yet.
 *
 * @param title - Human title, such as `Launch reel`.
 * @returns Lowercase words joined by single dashes (`launch-reel`).
 */
export function slugifyTitle(title: string): string {
  const folded = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return folded === '' ? 'edit' : folded;
}

/**
 * Folder name under `creators/<creator>/` for one edit kind
 * (`spec.md` section 1.1).
 *
 * @param kind - Format or edit kind.
 * @returns `reels`, `stories` or `youtube`.
 */
export function kindFolderFor(kind: StationKind): string {
  switch (kind) {
    case 'reel':
      return 'reels';
    case 'story':
      return 'stories';
    case 'youtube':
      return 'youtube';
  }
}

/**
 * Edit folder name `NN-slug` from its number and slug.
 *
 * @param number - Edit number in its creator and kind.
 * @param slug - Path-safe slug.
 * @returns Folder name such as `15-launch-reel`.
 */
export function editFolderName(number: number, slug: string): string {
  return `${String(number).padStart(EDIT_NUMBER_WIDTH, '0')}-${slug}`;
}

/** Pattern of one edit folder name (`NN-slug`). */
const EDIT_FOLDER_PATTERN = /^(\d+)-([a-z0-9]+(?:-[a-z0-9]+)*)$/;

/**
 * Parses an edit folder name back into its number and slug.
 *
 * @param folder - Folder base name.
 * @returns The number and slug, or undefined when malformed.
 */
export function parseEditFolderName(folder: string): { number: number; slug: string } | undefined {
  const match = EDIT_FOLDER_PATTERN.exec(folder);
  if (match?.[1] === undefined || match[2] === undefined) {
    return undefined;
  }
  const number = Number(match[1]);
  return Number.isInteger(number) && number >= 0 ? { number, slug: match[2] } : undefined;
}
