import type { ScriptLine } from '@cutwright/schema';

import { formatNumber } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import { translateScript } from './messages.js';
import { scriptIssueMessageKeys, scriptTextIssues } from './persian.js';

/**
 * The numbered-line script editor (task P10.05): one text field per
 * line with its position number, the optional flag for lines that
 * may be left out, and the live Persian issues (CR-E5201, CR-E5202)
 * under the line being typed. The station owns the lines; this
 * component only reports edits upward.
 */

/**
 * Props of {@link ScriptEditor}.
 */
export interface ScriptEditorProps {
  /** The script lines being edited. */
  lines: readonly ScriptLine[];
  /** The interface language. */
  language: AppLanguage;
  /**
   * Whether em and en dashes are findings (`text.ban_dashes`, task
   * P14.08); defaults true so callers without a resolved preset keep
   * the strict constitution C8 default.
   */
  banDashes?: boolean | undefined;
  /** Whether edits are disabled (a save is in flight, or the first load is pending). */
  disabled?: boolean;
  /** Called with the new text of one line. */
  onTextChange: (index: number, text: string) => void;
  /** Called when one line's optional flag changes. */
  onOptionalChange: (index: number, optional: boolean) => void;
  /** Called to append a new empty line. */
  onAddLine: () => void;
  /** Called to remove one line. */
  onRemoveLine: (index: number) => void;
}

/**
 * The script editor component.
 *
 * @param props - Lines, language and edit callbacks.
 * @returns The numbered editor list.
 */
export function ScriptEditor(props: ScriptEditorProps) {
  const { lines, language, disabled = false } = props;
  const banDashes = props.banDashes ?? true;
  const t = (
    key: Parameters<typeof translateScript>[1],
    slots?: Readonly<Record<string, string>>,
  ): string => translateScript(language, key, slots);

  return (
    <section data-testid="script-editor" aria-label={t('script.editor.title')}>
      {lines.length === 0 ? (
        // A disabled empty editor is waiting on a load or save, not
        // known-empty: the station shows its loading status instead
        // of claiming there are no lines yet.
        disabled ? null : (
          <p>{t('script.editor.noLines')}</p>
        )
      ) : (
        <ol className="script-editor-lines">
          {lines.map((line, index) => {
            const number = formatNumber(index + 1, language);
            const issues = scriptTextIssues(line.text, { banDashes });
            const isEmpty = line.text.trim() === '';
            return (
              <li key={line.id} className="script-editor-line" data-line-id={line.id}>
                <span data-testid="script-line-number">
                  {t('script.editor.lineNumber', { number })}
                </span>
                <label className="script-editor-label">
                  <span className="script-editor-label-text">
                    {t('script.editor.lineTextLabel', { number })}
                  </span>
                  <textarea
                    data-testid="script-line-text"
                    data-line-id={line.id}
                    aria-label={t('script.editor.lineTextLabel', { number })}
                    dir="auto"
                    rows={2}
                    value={line.text}
                    disabled={disabled}
                    onChange={(event) => {
                      props.onTextChange(index, event.target.value);
                    }}
                  />
                </label>
                <label className="script-editor-optional">
                  <input
                    type="checkbox"
                    data-testid="script-optional"
                    checked={line.optional === true}
                    disabled={disabled}
                    onChange={(event) => {
                      props.onOptionalChange(index, event.target.checked);
                    }}
                  />
                  {t('script.editor.optional')}
                </label>
                <button
                  type="button"
                  data-testid="script-remove-line"
                  aria-label={`${t('script.editor.removeLine')} ${number}`}
                  disabled={disabled}
                  onClick={() => {
                    props.onRemoveLine(index);
                  }}
                >
                  {t('script.editor.removeLine')}
                </button>
                {isEmpty ? (
                  <p className="script-line-empty">{t('script.editor.emptyLine')}</p>
                ) : null}
                {issues.map((issue) => {
                  const keys = scriptIssueMessageKeys(issue);
                  return (
                    <p
                      key={`${issue.code}-${String(issue.start)}`}
                      data-testid="line-issue"
                      data-code={issue.code}
                      role="status"
                    >
                      <strong>{issue.code}:</strong> {t(keys.message)} {t(keys.hint)}
                    </p>
                  );
                })}
              </li>
            );
          })}
        </ol>
      )}
      <button
        type="button"
        data-testid="script-add-line"
        disabled={disabled}
        onClick={() => {
          props.onAddLine();
        }}
      >
        {t('script.editor.addLine')}
      </button>
    </section>
  );
}
