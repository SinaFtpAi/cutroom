import { translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';

/**
 * Props of {@link FinalThumbnail}: the thumbnail URL the final
 * station shows (undefined until the thumbnail node has stamped
 * one) and the language of the station labels.
 */
export interface FinalThumbnailProps {
  /** Thumbnail image URL, or undefined when none exists yet. */
  thumbnailUrl: string | undefined;
  /** Language of the station labels. */
  language: AppLanguage;
}

/**
 * The thumbnail of the final station (task P14.01): YouTube videos
 * add a thumbnail at station 7 (factory section 3), so the approver
 * sees the exact cover frame beside the full player before
 * approving. No thumbnail yet renders an honest empty state
 * instead of a broken image.
 *
 * @param props - Thumbnail URL and station language.
 * @returns The thumbnail section markup.
 */
export function FinalThumbnail(props: FinalThumbnailProps) {
  return (
    <section data-testid="final-thumbnail">
      <h2>{translate(props.language, 'stations.thumbnail.title')}</h2>
      {props.thumbnailUrl === undefined ? (
        <p data-testid="final-thumbnail-empty">
          {translate(props.language, 'stations.thumbnail.empty')}
        </p>
      ) : (
        <img src={props.thumbnailUrl} alt={translate(props.language, 'stations.thumbnail.alt')} />
      )}
    </section>
  );
}
