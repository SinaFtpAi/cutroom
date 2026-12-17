import { useEffect, useRef, useState } from 'react';
import type { ScriptLine } from '@cutwright/schema';

import { formatNumber, languageDirection } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import { translateScript } from './messages.js';
import {
  createReadSheetState,
  loadReadSheetLines,
  readSheetAdvanceForKey,
  readSheetAdvanceForSwipe,
  readSheetGoTo,
  readSheetNext,
  readSheetPrevious,
} from './read-sheet.js';
import type { ReadSheetState } from './read-sheet.js';
import type { KeyValueStorage } from '../../session/session.js';

/**
 * The read sheet (task P10.05, `plan/factory.md` section 3 station
 * 1): one script line per screen in large type for reading aloud
 * while recording, phone first. Space or a swipe advances; the
 * arrow keys and swipes follow the reading direction. With no
 * lines passed in, the sheet reads from the offline cache the
 * station fills on every save, so it works with the network down
 * once loaded.
 */

/**
 * Props of {@link ReadSheet}.
 */
export interface ReadSheetProps {
  /** The edit whose lines this sheet reads; its cache key namespace. */
  editId: string;
  /** The script lines to read (empty falls back to the cache). */
  lines: readonly ScriptLine[];
  /** The interface language. */
  language: AppLanguage;
  /** Storage for the offline cache, when available. */
  storage?: KeyValueStorage;
  /** Called by the back button to return to the editor. */
  onClose?: () => void;
}

/**
 * Whether a keyboard event target is a field where space and
 * arrows belong to the field, not the sheet.
 *
 * @param target - The event target.
 * @returns True for inputs, textareas, selects and editable elements.
 */
function isFieldTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  );
}

/**
 * The read sheet component.
 *
 * @param props - Edit, lines, language, optional storage and close callback.
 * @returns One line per screen with paging controls.
 */
export function ReadSheet(props: ReadSheetProps) {
  const { language, onClose } = props;
  const direction = languageDirection(language);
  const t = (
    key: Parameters<typeof translateScript>[1],
    slots?: Readonly<Record<string, string>>,
  ): string => translateScript(language, key, slots);

  // The cached lines are read once on mount: the sheet is opened
  // after the station loaded or saved the script, so the cache is
  // current by then, and a reload that lands here with no lines
  // still reads offline. Only this edit's namespaced cache is read,
  // so another edit's lines can never appear here.
  const [cachedLines] = useState<readonly ScriptLine[]>(() =>
    props.storage === undefined ? [] : (loadReadSheetLines(props.storage, props.editId) ?? []),
  );
  const effectiveLines = props.lines.length > 0 ? props.lines : cachedLines;
  const [state, setState] = useState<ReadSheetState>(() =>
    createReadSheetState(effectiveLines.length),
  );
  const touchStartXRef = useRef<number | undefined>(undefined);

  // Keep the index inside the sheet when the lines shrink under it.
  useEffect(() => {
    setState((previous) =>
      previous.total === effectiveLines.length
        ? previous
        : readSheetGoTo({ index: previous.index, total: effectiveLines.length }, previous.index),
    );
  }, [effectiveLines.length]);

  // Space and arrows page the sheet; typing in a field and space
  // on a focused button stay with the field or button.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (isFieldTarget(event.target)) {
        return;
      }
      if (
        event.key === ' ' &&
        event.target instanceof HTMLElement &&
        event.target.tagName === 'BUTTON'
      ) {
        return;
      }
      const advance = readSheetAdvanceForKey(event.key, direction);
      if (advance === undefined) {
        return;
      }
      event.preventDefault();
      setState((previous) =>
        advance === 'next' ? readSheetNext(previous) : readSheetPrevious(previous),
      );
    }
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [direction]);

  const currentLine = effectiveLines[state.index];
  const currentNumber = formatNumber(state.index + 1, language);
  const totalNumber = formatNumber(Math.max(effectiveLines.length, 1), language);

  return (
    <section
      data-testid="read-sheet"
      aria-label={t('script.readSheet.open')}
      className="script-read-sheet"
      dir={direction}
      onTouchStart={(event) => {
        touchStartXRef.current = event.changedTouches[0]?.clientX;
      }}
      onTouchEnd={(event) => {
        const startX = touchStartXRef.current;
        touchStartXRef.current = undefined;
        const endX = event.changedTouches[0]?.clientX;
        if (startX === undefined || endX === undefined) {
          return;
        }
        const advance = readSheetAdvanceForSwipe(startX, endX, direction);
        if (advance === undefined) {
          return;
        }
        setState((previous) =>
          advance === 'next' ? readSheetNext(previous) : readSheetPrevious(previous),
        );
      }}
    >
      {currentLine === undefined ? (
        <p data-testid="read-sheet-empty">{t('script.readSheet.empty')}</p>
      ) : (
        <>
          <p data-testid="read-sheet-position" role="status">
            {t('script.readSheet.position', { current: currentNumber, total: totalNumber })}
          </p>
          <p data-testid="read-sheet-line" className="script-read-line" dir="auto">
            {currentLine.text}
          </p>
        </>
      )}
      <div className="script-read-controls">
        <button
          type="button"
          data-testid="read-sheet-previous"
          disabled={state.index <= 0}
          onClick={() => {
            setState((previous) => readSheetPrevious(previous));
          }}
        >
          {t('script.readSheet.previous')}
        </button>
        <button
          type="button"
          data-testid="read-sheet-next"
          disabled={state.index >= effectiveLines.length - 1}
          onClick={() => {
            setState((previous) => readSheetNext(previous));
          }}
        >
          {t('script.readSheet.next')}
        </button>
        {onClose !== undefined ? (
          <button type="button" data-testid="read-sheet-back" onClick={onClose}>
            {t('script.readSheet.back')}
          </button>
        ) : null}
      </div>
      <p>{t('script.readSheet.hint')}</p>
    </section>
  );
}
