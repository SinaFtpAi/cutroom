import { useEffect, useRef, useState } from 'react';

import type { ApiClient } from '../api/client.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { DisplayFinding } from '../api/findings.js';
import { formatNumber, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import type { KeyValueStorage } from '../session/session.js';

import {
  UploadAbortedError,
  browserUploadTransport,
  clearUploadRecord,
  createUploadRunRegistry,
  formatUploadSpeed,
  resumeRecordForEdit,
  saveUploadRecord,
  uploadFileResumable,
  uploadFingerprint,
  uploadPercent,
  uploadStorageKey,
} from './upload.js';
import type { UploadTransport } from './upload.js';

/**
 * The upload page (task P10.02): pick video files on a phone or a
 * desktop, watch each file's bar, pause it, and resume it, even
 * after the page reloads, from the offset the server holds. The tus
 * loop itself is in `./upload.js`; this page only wires files, the
 * browser transport and storage to it.
 */

/**
 * The state of one picked file on the page.
 */
type EntryState = 'ready' | 'uploading' | 'paused' | 'done' | 'failed';

/**
 * One picked file and its upload state.
 */
interface UploadEntry {
  id: number;
  file: File;
  state: EntryState;
  bytesSent: number;
  speedBytesPerSecond: number;
  /** The tus URL of an earlier interrupted attempt, when one is stored. */
  resumeUrl: string | undefined;
}

/**
 * Props of the upload page.
 */
export interface UploadPageProps {
  api: ApiClient;
  language: AppLanguage;
  editId: string;
  storage: KeyValueStorage;
  navigate: (path: string) => void;
  /** The tus transport; the browser one by default. Tests inject a fake. */
  transport?: UploadTransport | undefined;
}

/**
 * The upload page for one edit: a file picker, one progress bar per
 * file with its speed, and Start, Pause and Resume per file.
 *
 * @param props - API client, language, edit, storage, navigation, transport.
 * @returns The upload page.
 */
export function UploadPage(props: UploadPageProps) {
  const { api, language, editId, storage, navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const [entries, setEntries] = useState<UploadEntry[]>([]);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const nextIdRef = useRef(1);
  const runsRef = useRef(createUploadRunRegistry());
  const transportRef = useRef<UploadTransport>(props.transport ?? browserUploadTransport(''));

  // Leaving the page aborts every running loop, so no upload keeps
  // patching in the background after its page is gone. The stored
  // resume record stays, so the file resumes on the next visit.
  useEffect(() => {
    const runs = runsRef.current;
    return () => {
      runs.abortAll();
    };
  }, []);

  /**
   * Updates one entry's state in the list.
   *
   * @param entryId - The entry to update.
   * @param patch - The fields to change.
   */
  function patchEntry(entryId: number, patch: Partial<UploadEntry>): void {
    setEntries((current) =>
      current.map((entry) => (entry.id === entryId ? { ...entry, ...patch } : entry)),
    );
  }

  /**
   * Adds the picked files, remembering that each one may already
   * have an interrupted upload stored from an earlier visit.
   *
   * @param picked - The files the picker gave.
   */
  function addFiles(picked: readonly File[]): void {
    setEntries((current) => {
      const added = picked.map((file) => {
        // A stored record only resumes an upload of this same edit:
        // resuming another edit's tus upload would attach this
        // file's footage to the wrong edit when it registers.
        const record = resumeRecordForEdit(
          storage,
          uploadStorageKey(uploadFingerprint(file)),
          editId,
        );
        const entry: UploadEntry = {
          id: nextIdRef.current,
          file,
          state: record === undefined ? 'ready' : 'paused',
          bytesSent: 0,
          speedBytesPerSecond: 0,
          resumeUrl: record?.uploadUrl,
        };
        nextIdRef.current += 1;
        return entry;
      });
      return [...current, ...added];
    });
  }

  /**
   * Starts or resumes one entry's upload. The resume record is saved
   * as soon as the tus URL exists, so interrupting or reloading the
   * page never loses the place; it is cleared only when the server
   * has registered the finished upload. A second start while a loop
   * for this entry or this same file still runs (a double tap before
   * the button re-renders) is refused, so two loops never patch one
   * tus upload.
   *
   * @param entry - The entry to upload.
   */
  function startEntry(entry: UploadEntry): void {
    if (entry.state === 'uploading' || entry.state === 'done') {
      return;
    }
    const storageKey = uploadStorageKey(uploadFingerprint(entry.file));
    const controller = runsRef.current.start(entry.id, storageKey);
    if (controller === undefined) {
      return;
    }
    let lastReportAtMs = Date.now();
    let lastReportedBytes = entry.bytesSent;
    patchEntry(entry.id, { state: 'uploading' });
    void uploadFileResumable({
      file: entry.file,
      editId,
      transport: transportRef.current,
      readChunk: (offset, length) =>
        entry.file
          .slice(offset, offset + length)
          .arrayBuffer()
          .then((buffer) => new Uint8Array(buffer)),
      resumeUrl: entry.resumeUrl,
      signal: controller.signal,
      onUploadUrl: (uploadUrl) => {
        saveUploadRecord(storage, storageKey, { uploadUrl, editId });
        patchEntry(entry.id, { resumeUrl: uploadUrl });
      },
      onResumeExpired: () => {
        clearUploadRecord(storage, storageKey);
        patchEntry(entry.id, { resumeUrl: undefined, bytesSent: 0 });
      },
      onProgress: (progress) => {
        const nowMs = Date.now();
        const elapsedSeconds = (nowMs - lastReportAtMs) / 1000;
        const speed =
          elapsedSeconds > 0
            ? Math.max(0, (progress.bytesSent - lastReportedBytes) / elapsedSeconds)
            : 0;
        lastReportAtMs = nowMs;
        lastReportedBytes = progress.bytesSent;
        patchEntry(entry.id, { bytesSent: progress.bytesSent, speedBytesPerSecond: speed });
      },
    })
      .then((result) => api.registerUpload({ editId, tusUrl: result.uploadUrl }))
      .then(() => {
        clearUploadRecord(storage, storageKey);
        patchEntry(entry.id, {
          state: 'done',
          bytesSent: entry.file.size,
          speedBytesPerSecond: 0,
          resumeUrl: undefined,
        });
        setFindings([]);
      })
      .catch((caught: unknown) => {
        if (caught instanceof UploadAbortedError) {
          patchEntry(entry.id, { state: 'paused', speedBytesPerSecond: 0 });
          return;
        }
        patchEntry(entry.id, { state: 'failed', speedBytesPerSecond: 0 });
        setFindings(
          displayFindingsForError(
            caught,
            language,
            'error.requestFailed.message',
            'error.requestFailed.hint',
          ),
        );
      })
      .finally(() => {
        runsRef.current.finish(entry.id, controller);
      });
  }

  /**
   * Pauses one entry's upload. The loop stops at the next chunk
   * boundary and the entry can be resumed.
   *
   * @param entry - The entry to pause.
   */
  function pauseEntry(entry: UploadEntry): void {
    runsRef.current.abort(entry.id);
  }

  const anyDone = entries.some((entry) => entry.state === 'done');

  return (
    <section>
      <h1>{t('upload.title')}</h1>
      <FindingList findings={findings} />
      <p>{t('upload.interruptedHint')}</p>
      <label>
        {t('upload.chooseFile')}{' '}
        <input
          data-testid="upload-input"
          type="file"
          accept="video/*,.mov,.mp4,.m4v"
          multiple
          onChange={(event) => {
            addFiles([...(event.target.files ?? [])]);
            event.target.value = '';
          }}
        />
      </label>
      <ul data-testid="upload-list">
        {entries.map((entry) => {
          const percent = uploadPercent(entry.bytesSent, entry.file.size);
          return (
            <li key={entry.id} data-testid="upload-entry">
              <span data-testid="upload-file-name">{entry.file.name}</span>{' '}
              <progress
                data-testid="upload-progress"
                value={entry.bytesSent}
                max={Math.max(1, entry.file.size)}
                aria-label={t('upload.uploading')}
              />{' '}
              <span data-testid="upload-percent">{formatNumber(percent, language)}%</span>{' '}
              {entry.state === 'uploading' ? (
                <span data-testid="upload-speed">
                  {formatUploadSpeed(entry.speedBytesPerSecond, language)}
                </span>
              ) : null}
              {entry.state === 'paused' ? (
                <span data-testid="upload-paused"> {t('upload.paused')}</span>
              ) : null}
              {entry.state === 'done' ? (
                <span data-testid="upload-done"> {t('upload.done')}</span>
              ) : null}
              {entry.state === 'uploading' ? (
                <button
                  type="button"
                  data-testid="upload-pause"
                  onClick={() => {
                    pauseEntry(entry);
                  }}
                >
                  {t('upload.pause')}
                </button>
              ) : entry.state === 'done' ? null : (
                <button
                  type="button"
                  data-testid="upload-start"
                  onClick={() => {
                    startEntry(entry);
                  }}
                >
                  {entry.resumeUrl === undefined && entry.state !== 'paused'
                    ? t('upload.start')
                    : t('upload.resume')}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {anyDone ? (
        <p>
          <a
            href={`/edits/${encodeURIComponent(editId)}`}
            data-testid="upload-open-edit"
            onClick={(event) => {
              event.preventDefault();
              navigate(`/edits/${encodeURIComponent(editId)}`);
            }}
          >
            {t('upload.openEdit')}
          </a>
        </p>
      ) : null}
    </section>
  );
}
