import { useState } from 'react';
import { NOTE_TOPICS } from '@cutroom/schema';
import type { NoteInput, NoteTopic } from '@cutroom/schema';

import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { playerRangeLabel } from '../player/player.js';
import type { FrameSelection } from '../player/types.js';
import { translateTimeline } from './messages.js';
import type { TimelineMessageKey } from './messages.js';
import { buildRangeNoteInput } from './timeline.js';

/**
 * The range note form (task P10.04, split c): the selected frame
 * range, a topic and free text in Persian or English become one
 * validated range note (`buildRangeNoteInput` through the frozen
 * note schema). Submitting is disabled until a range is selected
 * and text is written; the caller owns the API call and reports
 * success, and a saved note clears the text for the next one.
 */

/**
 * Props of {@link RangeNoteForm}.
 */
export interface RangeNoteFormProps {
  /** The interface language. */
  language: AppLanguage;
  /** The selected frames, or undefined when nothing is selected. */
  selection?: FrameSelection | undefined;
  /** Saves the note; resolves true when the note is stored. */
  onSubmitNote: (input: NoteInput) => Promise<boolean>;
}

/**
 * The topic message key for one note topic.
 *
 * @param topic - The note topic.
 * @returns The catalogue key.
 */
function topicMessageKey(topic: NoteTopic): TimelineMessageKey {
  return `timeline.topic.${topic}`;
}

/**
 * The range note form component.
 *
 * @param props - Language, selection and the save callback.
 * @returns The form, or its empty-range hint with the form disabled.
 */
export function RangeNoteForm(props: RangeNoteFormProps) {
  const { language, onSubmitNote, selection } = props;
  const [text, setText] = useState('');
  const [topic, setTopic] = useState<NoteTopic>('other');
  const [busy, setBusy] = useState(false);

  const t = (key: TimelineMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateTimeline(language, key, slots);

  /**
   * Submits the built range note, clearing the text only when the
   * caller stored it, so a refused note is never lost silently.
   */
  async function submitNote(): Promise<void> {
    const input = buildRangeNoteInput(selection, topic, text);
    if (input === undefined) {
      return;
    }
    setBusy(true);
    try {
      const saved = await onSubmitNote(input);
      if (saved) {
        setText('');
      }
    } catch {
      // The caller surfaces the failure; the typed text stays put.
    } finally {
      setBusy(false);
    }
  }

  const canSubmit = selection !== undefined && text.trim() !== '' && !busy;

  return (
    <form
      data-testid="range-note-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submitNote();
      }}
    >
      {selection === undefined ? (
        <p data-testid="range-note-none">{t('timeline.rangeNone')}</p>
      ) : (
        <p data-testid="range-note-range">
          {t('timeline.rangeReady', {
            start: formatNumber(selection.start, language),
            end: formatNumber(selection.end, language),
          })}{' '}
          ({playerRangeLabel(selection, language)})
        </p>
      )}
      <label>
        {t('timeline.noteTopic')}{' '}
        <select
          data-testid="range-note-topic"
          value={topic}
          onChange={(event) => {
            const nextTopic = NOTE_TOPICS.find((candidate) => candidate === event.target.value);
            if (nextTopic !== undefined) {
              setTopic(nextTopic);
            }
          }}
        >
          {NOTE_TOPICS.map((candidate) => (
            <option key={candidate} value={candidate}>
              {t(topicMessageKey(candidate))}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('timeline.noteText')}{' '}
        <input
          data-testid="range-note-text"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
          }}
        />
      </label>
      <button type="submit" data-testid="range-note-submit" disabled={!canSubmit}>
        {t('timeline.noteAdd')}
      </button>
    </form>
  );
}
