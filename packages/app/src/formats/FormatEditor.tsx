import { STATION_NAMES } from '@cutwright/schema';

import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { stationNameLabelKey } from '../edits/edits.js';

import { toggleStation } from './formats.js';
import { translateFormats } from './messages.js';
import type { FormatsMessageKey } from './messages.js';
import type { FormatVersionDraft } from './types.js';

/**
 * The hand editor of one format version (task P10.14): playbook,
 * rubric, golden set, the station line and the required reason of the
 * new version. Only owners see it (`FormatPage.tsx` gates on
 * `canEditFormat`); the server enforces the owner minimum on the
 * publish route. Every save publishes a new version, never edits an
 * older one.
 */

/**
 * Props of {@link FormatEditor}.
 */
export interface FormatEditorProps {
  /** The interface language. */
  language: AppLanguage;
  /** The draft being edited. */
  draft: FormatVersionDraft;
  /** Whether a publish call is in flight. */
  saving: boolean;
  /** The first validation problem, or null. */
  error: FormatsMessageKey | null;
  /** Receives the full draft after every field change. */
  onDraftChange: (next: FormatVersionDraft) => void;
  /** Called when the owner submits the form. */
  onSubmit: (event: { preventDefault: () => void }) => void;
}

/**
 * The owner's hand-edit form of a format version.
 *
 * @param props - Draft, validation state and handlers.
 * @returns The edit form.
 */
export function FormatEditor(props: FormatEditorProps) {
  const { language, draft, saving, error, onDraftChange, onSubmit } = props;
  const t = (key: Parameters<typeof translateFormats>[1]): string =>
    translateFormats(language, key);

  return (
    <form className="format-card format-editor" onSubmit={onSubmit} data-testid="format-editor">
      <h2>{t('formats.editTitle')}</h2>
      {error !== null ? (
        <p role="alert" data-testid="format-form-error">
          {t(error)}
        </p>
      ) : null}
      <label>
        {t('formats.playbookField')}
        <textarea
          name="formatPlaybook"
          data-testid="format-playbook-input"
          value={draft.playbook}
          onChange={(event) => {
            onDraftChange({ ...draft, playbook: event.target.value });
          }}
        />
      </label>
      <label>
        {t('formats.rubricField')}
        <textarea
          name="formatRubric"
          data-testid="format-rubric-input"
          value={draft.rubric}
          onChange={(event) => {
            onDraftChange({ ...draft, rubric: event.target.value });
          }}
        />
      </label>
      <label>
        {t('formats.goldenSetField')}
        <textarea
          name="formatGoldenSet"
          data-testid="format-golden-set-input"
          value={draft.goldenSet}
          onChange={(event) => {
            onDraftChange({ ...draft, goldenSet: event.target.value });
          }}
        />
      </label>
      <fieldset>
        <legend>{t('formats.stationsField')}</legend>
        {STATION_NAMES.map((station) => {
          const stationText = translate(language, stationNameLabelKey(station));
          return (
            <label key={station}>
              <input
                type="checkbox"
                name={`station-${station}`}
                data-testid={`format-station-${station}`}
                checked={draft.stations.includes(station)}
                onChange={() => {
                  onDraftChange({ ...draft, stations: toggleStation(draft.stations, station) });
                }}
              />
              {stationText}
            </label>
          );
        })}
      </fieldset>
      <label>
        {t('formats.reasonLabel')}
        <input
          name="formatReason"
          data-testid="format-reason"
          value={draft.reason}
          onChange={(event) => {
            onDraftChange({ ...draft, reason: event.target.value });
          }}
        />
      </label>
      <div>
        <button type="submit" data-testid="format-save" disabled={saving}>
          {saving ? t('formats.saving') : t('formats.saveVersion')}
        </button>
      </div>
    </form>
  );
}
