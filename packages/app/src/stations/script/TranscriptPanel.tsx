import { useMemo } from 'react';
import type { ScriptLine } from '@cutwright/schema';

import type { AppLanguage } from '../../i18n/messages.js';
import { alignScriptTranscript } from './diff.js';
import { translateScript } from './messages.js';
import type { TranscriptWordView } from './types.js';

/**
 * The transcript beside the script (task P10.05): each script line
 * with its words marked said or missing, next to the spoken words
 * assigned to it with words outside the script marked extra. A
 * screen reader hears the same verdict from each mark's label.
 */

/**
 * Props of {@link TranscriptPanel}.
 */
export interface TranscriptPanelProps {
  /** The script lines as currently edited. */
  lines: readonly ScriptLine[];
  /** The aligned transcript words (empty before intake). */
  words: readonly TranscriptWordView[];
  /** The interface language. */
  language: AppLanguage;
}

/**
 * The transcript panel component.
 *
 * @param props - Script lines, transcript words and language.
 * @returns The lined-up script and transcript.
 */
export function TranscriptPanel(props: TranscriptPanelProps) {
  const { lines, words, language } = props;
  const t = (
    key: Parameters<typeof translateScript>[1],
    slots?: Readonly<Record<string, string>>,
  ): string => translateScript(language, key, slots);
  const diffs = useMemo(() => alignScriptTranscript(lines, words), [lines, words]);

  return (
    <section
      data-testid="transcript-panel"
      aria-label={t('script.transcript.title')}
      className="script-transcript"
    >
      <h3>{t('script.transcript.title')}</h3>
      {words.length === 0 ? (
        <p>{t('script.transcript.none')}</p>
      ) : (
        <div className="script-diff-lines">
          {diffs.map((diff) => (
            <div
              key={diff.line.id}
              data-testid="transcript-line"
              data-line-id={diff.line.id}
              className="script-diff-line"
            >
              <p className="script-diff-script" dir="auto">
                {diff.scriptWords.map((word, index) => (
                  <span key={`${word.text}-${String(index)}`}>
                    {index > 0 ? ' ' : ''}
                    {word.mark === 'missing' ? (
                      <mark
                        data-mark="missing"
                        aria-label={t('script.diff.missingWord', { word: word.text })}
                      >
                        {word.text}
                      </mark>
                    ) : (
                      <span>{word.text}</span>
                    )}
                  </span>
                ))}
              </p>
              <p className="script-diff-spoken" dir="auto">
                {diff.transcriptWords.map((word, index) => (
                  <span key={`${word.text}-${String(index)}`}>
                    {index > 0 ? ' ' : ''}
                    {word.mark === 'extra' ? (
                      <mark
                        data-mark="extra"
                        aria-label={t('script.diff.extraWord', { word: word.text })}
                      >
                        {word.text}
                      </mark>
                    ) : (
                      <span>{word.text}</span>
                    )}
                  </span>
                ))}
              </p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
