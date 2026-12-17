import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ScriptLine } from '@cutwright/schema';

import { ApiError } from '../../api/client.js';
import { CLIENT_FAILURE_CODE, displayFindings } from '../../api/findings.js';
import type { DisplayFinding } from '../../api/findings.js';
import { translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import type { ScriptApi } from './api.js';
import {
  scriptLinesAreValid,
  updateScriptLineText,
  withAddedScriptLine,
  withScriptLineOptional,
  withoutScriptLine,
} from './lines.js';
import { translateScript } from './messages.js';
import { scriptTextIssues } from './persian.js';
import { ReadSheet } from './ReadSheet.js';
import { saveReadSheetLines } from './read-sheet.js';
import { ScriptEditor } from './ScriptEditor.js';
import { TranscriptPanel } from './TranscriptPanel.js';
import type { TranscriptWordView } from './types.js';
import type { KeyValueStorage } from '../../session/session.js';

import './script.css';

/**
 * The script station (task P10.05, F-111; `plan/factory.md` section
 * 3 station 1): the numbered-line editor with Persian rules checked
 * as you type, the transcript beside the script after intake with
 * mismatched words marked, and the read sheet for recording. The
 * station frame (P10.03) owns holds, notes and approval around
 * this body; saving here writes the edit's new script version
 * through the script API.
 */

/**
 * Props of {@link ScriptStation}.
 */
export interface ScriptStationProps {
  /** The edit whose script this station edits. */
  editId: string;
  /** The interface language. */
  language: AppLanguage;
  /**
   * Whether em and en dashes are findings (`text.ban_dashes`, task
   * P14.08); defaults true so callers without a resolved preset keep
   * the strict constitution C8 default.
   */
  banDashes?: boolean | undefined;
  /** The script API the station loads and saves through. */
  api: ScriptApi;
  /** Storage for the read sheet's offline cache. */
  storage: KeyValueStorage;
  /** Lines already loaded, for renders and tests that skip the load. */
  initialLines?: readonly ScriptLine[];
  /** Transcript words already loaded (empty before intake). */
  transcriptWords?: readonly TranscriptWordView[];
  /** Called with the stored lines after a successful save. */
  onLinesSaved?: (lines: ScriptLine[]) => void;
}

/**
 * One findings alert: a title, the findings as code, message and
 * hint (never a stack), and any trailing control such as retry.
 *
 * @param props - Test id, title, findings and optional trailing node.
 * @returns The alert block.
 */
function FindingsAlert(props: {
  testId: string;
  title: string;
  findings: readonly DisplayFinding[];
  children?: ReactNode;
}) {
  return (
    <div data-testid={props.testId} role="alert">
      <h3>{props.title}</h3>
      {props.findings.map((finding) => (
        <p key={`${finding.code}-${finding.message}`}>
          <strong>{finding.code}:</strong> {finding.message} {finding.hint}
        </p>
      ))}
      {props.children}
    </div>
  );
}

/**
 * Whether any line blocks saving: a blank line, or a line carrying
 * a live Persian error (CR-E5201, CR-E5202). The offending line
 * already shows its issue and hint in the editor.
 *
 * @param lines - The script lines as edited.
 * @param options - Rule switches; `banDashes` mirrors `text.ban_dashes`.
 * @returns True when a save must be refused locally.
 */
function hasBlockingIssue(
  lines: readonly ScriptLine[],
  options: { banDashes?: boolean } = {},
): boolean {
  return lines.some(
    (line) => line.text.trim() === '' || scriptTextIssues(line.text, options).length > 0,
  );
}

/**
 * The script station component.
 *
 * @param props - Edit, language, API, storage and optional seeds.
 * @returns The editor with its transcript, or the read sheet.
 */
export function ScriptStation(props: ScriptStationProps) {
  const { api, editId, language, onLinesSaved, storage } = props;
  const banDashes = props.banDashes ?? true;
  const [lines, setLines] = useState<ScriptLine[]>(() =>
    (props.initialLines ?? []).map((line) => ({ ...line })),
  );
  const [transcript, setTranscript] = useState<TranscriptWordView[]>(() => [
    ...(props.transcriptWords ?? []),
  ]);
  const [view, setView] = useState<'editor' | 'read'>('editor');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [showInvalid, setShowInvalid] = useState(false);
  const [loadFindings, setLoadFindings] = useState<DisplayFinding[]>([]);
  const [saveFindings, setSaveFindings] = useState<DisplayFinding[]>([]);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // First-load state: until this edit's script has loaded, its lines
  // are unknown, so editing, saving and opening the read sheet stay
  // disabled instead of acting on an empty placeholder. Seeded
  // lines skip the load and are ready from the first render.
  const [scriptLoadPending, setScriptLoadPending] = useState(props.initialLines === undefined);
  const [loadedEditId, setLoadedEditId] = useState<string | undefined>(() =>
    props.initialLines === undefined ? undefined : editId,
  );
  const languageRef = useRef(language);
  languageRef.current = language;

  const t = (
    key: Parameters<typeof translateScript>[1],
    slots?: Readonly<Record<string, string>>,
  ): string => translateScript(language, key, slots);

  /**
   * The display findings for one caught failure: an {@link ApiError}
   * keeps its findings, re-localised; anything else becomes the
   * request-failed pair. No stack text reaches the screen.
   *
   * @param caught - The caught failure.
   * @returns Display findings to show.
   */
  function findingsForError(caught: unknown): DisplayFinding[] {
    if (caught instanceof ApiError) {
      return displayFindings(caught.findings, languageRef.current);
    }
    return [
      {
        code: CLIENT_FAILURE_CODE,
        message: translate(languageRef.current, 'error.requestFailed.message'),
        hint: translate(languageRef.current, 'error.requestFailed.hint'),
      },
    ];
  }

  // Load the script and transcript once (and again on retry). A
  // missing transcript is the normal pre-intake state, so its
  // failure reads as no transcript yet, never as an error banner;
  // a failed script load is an error state with a retry.
  const needsScriptLoad = props.initialLines === undefined;
  const needsTranscriptLoad = props.transcriptWords === undefined;
  useEffect(() => {
    let cancelled = false;
    if (needsScriptLoad) {
      // A (re)load makes the current lines unknown again until it
      // settles: pending shows the loading status, and only a
      // successful load re-enables editing, saving and the sheet.
      setScriptLoadPending(true);
      setLoadedEditId(undefined);
      void api
        .loadScript(editId)
        .then((loaded) => {
          if (!cancelled) {
            setLines(loaded);
            setLoadedEditId(editId);
            setScriptLoadPending(false);
            setLoadFindings([]);
          }
        })
        .catch((caught: unknown) => {
          if (!cancelled) {
            setLoadedEditId(undefined);
            setScriptLoadPending(false);
            setLoadFindings(findingsForError(caught));
          }
        });
    }
    if (needsTranscriptLoad) {
      void api
        .loadTranscript(editId)
        .then((loaded) => {
          if (!cancelled) {
            setTranscript(loaded);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setTranscript([]);
          }
        });
    }
    return () => {
      cancelled = true;
    };
    // findingsForError reads language through a ref, so a language
    // switch never refetches; only mount and retry rerun the load.
  }, [api, editId, loadAttempt, needsScriptLoad, needsTranscriptLoad]);

  // Keep the read sheet cache current as lines change, so a sheet
  // opened offline on this device reads what was last on screen.
  // Only lines loaded for this edit are cached, under this edit's
  // key: lines still on screen from another edit, or a partial
  // script after a failed load, must never enter this edit's cache.
  useEffect(() => {
    if (loadedEditId === editId && lines.length > 0) {
      saveReadSheetLines(storage, editId, lines);
    }
  }, [editId, lines, loadedEditId, storage]);

  /** Whether this edit's script is known and editable. */
  const scriptReady = loadedEditId === editId && !scriptLoadPending;
  /** Whether the editor must refuse edits (loading, unloaded or saving). */
  const editorDisabled = busy || !scriptReady;

  /**
   * Marks the edited lines unsaved and clears stale save verdicts.
   */
  function markEdited(): void {
    setSaved(false);
    setSaveFindings([]);
    setShowInvalid(false);
  }

  /**
   * Saves the lines as the edit's new script version, refusing
   * locally when a line is blank, carries a Persian error, or the
   * lines fail the script schema.
   */
  function onSave(): void {
    if (busy || !scriptReady) {
      return;
    }
    if (
      lines.length === 0 ||
      hasBlockingIssue(lines, { banDashes }) ||
      !scriptLinesAreValid(lines)
    ) {
      setShowInvalid(true);
      setSaved(false);
      return;
    }
    setBusy(true);
    setShowInvalid(false);
    setSaveFindings([]);
    void api
      .saveScript(editId, lines)
      .then((stored) => {
        setLines(stored);
        setSaved(true);
        setLoadedEditId(editId);
        saveReadSheetLines(storage, editId, stored);
        onLinesSaved?.(stored);
      })
      .catch((caught: unknown) => {
        setSaveFindings(findingsForError(caught));
      })
      .finally(() => {
        setBusy(false);
      });
  }

  return (
    <section
      data-testid="script-station"
      aria-label={t('script.editor.title')}
      className="script-station"
    >
      <header className="script-station-head">
        <h2>{t('script.editor.title')}</h2>
        {view === 'editor' ? (
          <button
            type="button"
            data-testid="read-sheet-open"
            disabled={!scriptReady}
            onClick={() => {
              setView('read');
            }}
          >
            {t('script.readSheet.open')}
          </button>
        ) : null}
      </header>

      {loadFindings.length > 0 ? (
        <FindingsAlert
          testId="script-load-error"
          title={t('script.editor.loadFailedTitle')}
          findings={loadFindings}
        >
          <button
            type="button"
            data-testid="script-retry"
            onClick={() => {
              setScriptLoadPending(true);
              setLoadedEditId(undefined);
              setLoadFindings([]);
              setLoadAttempt((attempt) => attempt + 1);
            }}
          >
            {t('script.editor.retry')}
          </button>
        </FindingsAlert>
      ) : null}

      {scriptLoadPending ? (
        <p className="loading-state" data-testid="script-loading" role="status">
          {t('script.editor.loading')}
        </p>
      ) : null}

      {view === 'read' ? (
        <ReadSheet
          editId={editId}
          lines={lines}
          language={language}
          storage={storage}
          onClose={() => {
            setView('editor');
          }}
        />
      ) : (
        <>
          <ScriptEditor
            lines={lines}
            language={language}
            banDashes={banDashes}
            disabled={editorDisabled}
            onTextChange={(index, text) => {
              markEdited();
              setLines((previous) => updateScriptLineText(previous, index, text));
            }}
            onOptionalChange={(index, optional) => {
              markEdited();
              setLines((previous) => withScriptLineOptional(previous, index, optional));
            }}
            onAddLine={() => {
              markEdited();
              setLines((previous) => withAddedScriptLine(previous));
            }}
            onRemoveLine={(index) => {
              markEdited();
              setLines((previous) => withoutScriptLine(previous, index));
            }}
          />
          <div className="script-save-row">
            <button
              type="button"
              data-testid="script-save"
              disabled={editorDisabled || lines.length === 0}
              onClick={onSave}
            >
              {t('script.editor.save')}
            </button>
            {saved ? (
              <p data-testid="script-saved" role="status">
                {t('script.editor.saved')}
              </p>
            ) : null}
          </div>
          {showInvalid ? (
            <p data-testid="script-invalid" role="alert">
              {t('script.editor.invalid')}
            </p>
          ) : null}
          {saveFindings.length > 0 ? (
            <FindingsAlert
              testId="script-save-error"
              title={t('script.editor.saveFailedTitle')}
              findings={saveFindings}
            />
          ) : null}
          <TranscriptPanel lines={lines} words={transcript} language={language} />
        </>
      )}
    </section>
  );
}
