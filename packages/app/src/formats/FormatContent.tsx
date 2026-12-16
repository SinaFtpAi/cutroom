import { formatNumber, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { stationNameLabelKey } from '../edits/edits.js';

import { effectiveVersionStations, presetSummary } from './formats.js';
import { translateFormats } from './messages.js';
import type { FormatVersionView, FormatView } from './types.js';

/**
 * The read-only body of one format page (task P10.14): preset
 * summary, playbook, rubric, station list and golden set of a
 * version. The head and title live in `FormatPage.tsx`; the hand
 * editor and version history are separate components so each file
 * stays small and the static render test can pin the content.
 */

/**
 * Props of {@link FormatContent}.
 */
export interface FormatContentProps {
  /** The format being shown. */
  format: FormatView;
  /** The version whose content is shown, or undefined before the first. */
  version: FormatVersionView | undefined;
  /** The interface language. */
  language: AppLanguage;
}

/**
 * The format content sections: preset summary, playbook, rubric,
 * stations and golden set, each with its empty state.
 *
 * @param props - Format, version and language.
 * @returns The content sections.
 */
export function FormatContent(props: FormatContentProps) {
  const { format, version, language } = props;
  const t = (key: Parameters<typeof translateFormats>[1]): string =>
    translateFormats(language, key);
  const summary = version === undefined ? undefined : presetSummary(version.preset);
  const summaryIsEmpty = (candidate: NonNullable<typeof summary>): boolean =>
    candidate.width === null &&
    candidate.height === null &&
    candidate.fps === null &&
    candidate.exportProfile === null &&
    candidate.lufs === null;

  const playbook = version?.playbook ?? '';
  const rubric = version?.rubric ?? '';
  const goldenSet = version?.goldenSet ?? '';
  const stations = version === undefined ? [] : effectiveVersionStations(version, format.kind);

  return (
    <>
      <section
        className="format-card"
        data-testid="format-preset"
        aria-labelledby="format-preset-title"
      >
        <h2 id="format-preset-title">{t('formats.presetTitle')}</h2>
        {summary !== undefined && !summaryIsEmpty(summary) ? (
          <dl className="format-summary" data-testid="format-preset-summary">
            {summary.width !== null || summary.height !== null ? (
              <>
                <dt>{t('formats.sizeLabel')}</dt>
                <dd className="latin-island">
                  {[
                    summary.width === null ? null : formatNumber(summary.width, language),
                    summary.height === null ? null : formatNumber(summary.height, language),
                  ]
                    .filter((part): part is string => part !== null)
                    .join(' x ')}
                </dd>
              </>
            ) : null}
            {summary.fps !== null ? (
              <>
                <dt>{t('formats.fpsLabel')}</dt>
                <dd className="latin-island">{formatNumber(summary.fps, language)}</dd>
              </>
            ) : null}
            {summary.exportProfile !== null ? (
              <>
                <dt>{t('formats.exportLabel')}</dt>
                <dd className="latin-island">{summary.exportProfile}</dd>
              </>
            ) : null}
            {summary.lufs !== null ? (
              <>
                <dt>{t('formats.loudnessLabel')}</dt>
                <dd className="latin-island">{`${formatNumber(summary.lufs, language)} LUFS`}</dd>
              </>
            ) : null}
          </dl>
        ) : (
          <p className="format-meta">{t('formats.presetEmpty')}</p>
        )}
      </section>

      <section className="format-card" aria-labelledby="format-playbook-title">
        <h2 id="format-playbook-title">{t('formats.playbookTitle')}</h2>
        {playbook === '' ? (
          <p className="format-meta">{t('formats.playbookEmpty')}</p>
        ) : (
          <p className="format-text" data-testid="format-playbook">
            {playbook}
          </p>
        )}
      </section>

      <section className="format-card" aria-labelledby="format-rubric-title">
        <h2 id="format-rubric-title">{t('formats.rubricTitle')}</h2>
        {rubric === '' ? (
          <p className="format-meta">{t('formats.rubricEmpty')}</p>
        ) : (
          <p className="format-text" data-testid="format-rubric">
            {rubric}
          </p>
        )}
      </section>

      <section className="format-card" aria-labelledby="format-stations-title">
        <h2 id="format-stations-title">{t('formats.stationsTitle')}</h2>
        {stations.length === 0 ? (
          <p className="format-meta">{t('formats.versionsEmpty')}</p>
        ) : (
          <ol className="format-station-list" data-testid="format-stations">
            {stations.map((station) => (
              <li key={station}>{translate(language, stationNameLabelKey(station))}</li>
            ))}
          </ol>
        )}
      </section>

      <section className="format-card" aria-labelledby="format-golden-set-title">
        <h2 id="format-golden-set-title">{t('formats.goldenSetTitle')}</h2>
        {goldenSet === '' ? (
          <p className="format-meta">{t('formats.goldenSetEmpty')}</p>
        ) : (
          <p className="format-text" data-testid="format-golden-set">
            {goldenSet}
          </p>
        )}
      </section>
    </>
  );
}
