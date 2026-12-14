import { translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';

/**
 * One chapter the rough-cut station lists (task P14.01, feature
 * F-140): the title the approver reads and its start on the output
 * timeline in seconds, as the chapters node stamps it.
 */
export interface RoughCutChapter {
  /** Chapter title shown beside its timestamp. */
  title: string;
  /** Chapter start on the output timeline, in seconds. */
  atSeconds: number;
}

/**
 * Props of {@link RoughCutChapters}: the chapters to list and the
 * language to label them in.
 */
export interface RoughCutChaptersProps {
  /** Chapters in output-timeline order. */
  chapters: readonly RoughCutChapter[];
  /** Language of the station labels. */
  language: AppLanguage;
}

/**
 * Formats one chapter start as a platform description timestamp:
 * `M:SS` under an hour, `H:MM:SS` at or past an hour. Fractional
 * seconds floor (a chapter starts on a whole second on screen) and
 * a negative time clamps to the opening, so a bad server value
 * renders as the first chapter instead of a broken string.
 *
 * @param atSeconds - Chapter start in seconds.
 * @returns The timestamp text with Latin digits.
 */
export function formatChapterTimestamp(atSeconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(atSeconds));
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const padTwo = (value: number): string => String(value).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours)}:${padTwo(minutes)}:${padTwo(seconds)}`;
  }
  return `${String(Math.floor(totalSeconds / 60))}:${padTwo(seconds)}`;
}

/**
 * The chapters list of the rough-cut station (task P14.01): YouTube
 * videos add chapters here (factory section 3), so the approver
 * sees the chapter titles and starts beside the proxy timeline
 * before approving the cut. An empty list says so honestly instead
 * of rendering an empty strip.
 *
 * @param props - Chapters and station language.
 * @returns The chapters section markup.
 */
export function RoughCutChapters(props: RoughCutChaptersProps) {
  return (
    <section data-testid="rough-cut-chapters">
      <h2>{translate(props.language, 'stations.chapters.title')}</h2>
      {props.chapters.length === 0 ? (
        <p data-testid="rough-cut-chapters-empty">
          {translate(props.language, 'stations.chapters.empty')}
        </p>
      ) : (
        <ol>
          {props.chapters.map((chapter) => (
            <li key={`${String(chapter.atSeconds)}-${chapter.title}`}>
              <span>{formatChapterTimestamp(chapter.atSeconds)}</span> <span>{chapter.title}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
