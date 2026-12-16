import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { sortFormats } from '../formats/formats.js';
import type { FormatView } from '../formats/types.js';

import { translateCreators } from './messages.js';
import type { CreatorView } from './types.js';

export { formatPath, formatsPath } from '../formats/formats.js';

/**
 * Creator rules for the app (task P10.14): the frozen API of
 * `plan/architecture.md` section 12 has no creators route, so creator
 * pages group the formats list by creator, sort creators by display
 * name and keep the optional profile fields carried on format rows.
 * The pure helpers stay free of React so unit tests pin them.
 */

/**
 * Groups formats by creator, keeping each creator's optional slug,
 * display name, handle and profile (first non-null row wins) and its
 * formats sorted by kind and label. Creators are sorted by display
 * name, then slug, then id; the input array is not mutated.
 *
 * @param formats - The formats list.
 * @returns One view per creator, sorted.
 */
export function groupCreators(formats: readonly FormatView[]): CreatorView[] {
  const byId = new Map<string, CreatorView>();
  for (const format of formats) {
    const existing = byId.get(format.creatorId);
    if (existing === undefined) {
      byId.set(format.creatorId, {
        id: format.creatorId,
        slug: format.creatorSlug,
        displayName: format.creatorDisplayName,
        handle: format.creatorHandle,
        profile: format.creatorProfile,
        formats: [format],
      });
    } else {
      existing.formats.push(format);
      existing.slug ??= format.creatorSlug;
      existing.displayName ??= format.creatorDisplayName;
      existing.handle ??= format.creatorHandle;
      existing.profile ??= format.creatorProfile;
    }
  }
  const creators = [...byId.values()].map((creator) => ({
    ...creator,
    formats: sortFormats(creator.formats),
  }));
  return creators.sort((first, second) => {
    const firstKey = (first.displayName ?? first.slug ?? first.id).toLowerCase();
    const secondKey = (second.displayName ?? second.slug ?? second.id).toLowerCase();
    if (firstKey !== secondKey) {
      return firstKey < secondKey ? -1 : 1;
    }
    return first.id < second.id ? -1 : first.id === second.id ? 0 : 1;
  });
}

/**
 * The name a creator is shown under: display name, else slug, else id.
 *
 * @param creator - The creator view.
 * @returns The display text.
 */
export function creatorDisplayName(creator: CreatorView): string {
  return creator.displayName ?? creator.slug ?? creator.id;
}

/**
 * The counted formats line of one creator in the language, with
 * language digits: `1 format`, `3 formats` or `۳ قالب`.
 *
 * @param count - Number of formats.
 * @param language - The language to write in.
 * @returns The counted text.
 */
export function creatorFormatCountText(count: number, language: AppLanguage): string {
  return translateCreators(
    language,
    count === 1 ? 'creators.formatCountOne' : 'creators.formatCountMany',
    { count: formatNumber(count, language) },
  );
}

/**
 * The path of the creators list page.
 *
 * @returns `/creators`.
 */
export function creatorsPath(): string {
  return '/creators';
}

/**
 * The path of one creator page.
 *
 * @param creatorId - The creator id.
 * @returns A path such as `/creators/c-1`, with the id encoded.
 */
export function creatorPath(creatorId: string): string {
  return `/creators/${encodeURIComponent(creatorId)}`;
}
