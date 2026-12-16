import type { FormatView } from '../formats/types.js';

/**
 * One creator and the formats that belong to them, built in the
 * creators module from the formats list. The frozen API of
 * `plan/architecture.md` section 12 has no creators route, so the
 * creators pages read creator fields carried on format rows and
 * group them here until one is added.
 */
export interface CreatorView {
  /** Creator id (`formats.creatorId`). */
  id: string;
  /** Path-safe creator slug, when the server sends it. */
  slug: string | null;
  /** Creator display name, when the server sends it. */
  displayName: string | null;
  /** Creator handle, such as `@editorial`, when sent. */
  handle: string | null;
  /** Profile text imported for this creator, when sent. */
  profile: string | null;
  /** The creator's formats, sorted by kind and label. */
  formats: FormatView[];
}
