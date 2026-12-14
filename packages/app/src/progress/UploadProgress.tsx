import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { formatUploadSpeed, uploadPercent } from '../upload/upload.js';

import { translateProgress } from './messages.js';
import type { ProgressMessageKey } from './messages.js';

/**
 * The upload bar (task P10.11, `plan/factory.md` section 3.3):
 * one bar per file with its percent, transfer speed and resume
 * state. The resumable upload loop itself stays in
 * `src/upload/`; this bar only renders the facts it reports, so
 * the upload page and the queue speak the same bar language.
 */

/**
 * The state of one file upload as the bar shows it.
 */
export type UploadBarState = 'ready' | 'uploading' | 'paused' | 'done' | 'failed';

/**
 * Props of {@link UploadProgressBar}.
 */
export interface UploadProgressBarProps {
  /** The interface language. */
  language: AppLanguage;
  /** The picked file's name. */
  fileName: string;
  /** Bytes the server has confirmed. */
  bytesSent: number;
  /** The file size in bytes. */
  totalBytes: number;
  /** Current transfer speed, while uploading. */
  speedBytesPerSecond?: number | undefined;
  /** The upload life state. */
  state: UploadBarState;
}

/**
 * The message key naming one upload bar state.
 *
 * @param state - The upload state.
 * @returns Its catalogue key.
 */
export function uploadStateLabelKey(state: UploadBarState): ProgressMessageKey {
  switch (state) {
    case 'ready':
      return 'progress.upload.ready';
    case 'uploading':
      return 'progress.upload.uploading';
    case 'paused':
      return 'progress.upload.paused';
    case 'done':
      return 'progress.upload.done';
    case 'failed':
      return 'progress.upload.failed';
  }
}

/**
 * One file's upload bar with percent, speed and state.
 *
 * @param props - Language, file, byte counts, speed and state.
 * @returns The upload bar.
 */
export function UploadProgressBar(props: UploadProgressBarProps) {
  const stateWord = translateProgress(props.language, uploadStateLabelKey(props.state));
  const percent = uploadPercent(props.bytesSent, props.totalBytes);
  const percentText = translateProgress(props.language, 'progress.percent', {
    percent: formatNumber(percent, props.language),
  });
  const ariaLabel = `${props.fileName}: ${stateWord}, ${percentText}`;
  return (
    <span data-testid="upload-progress-bar">
      <span>{props.fileName}: </span>
      <progress
        data-testid="upload-bar"
        value={props.bytesSent}
        max={Math.max(1, props.totalBytes)}
        aria-label={ariaLabel}
        aria-valuemin={0}
        aria-valuemax={Math.max(1, props.totalBytes)}
        aria-valuenow={props.bytesSent}
        aria-valuetext={ariaLabel}
      />{' '}
      <span data-testid="upload-percent-text">{percentText} </span>
      {props.state === 'uploading' && props.speedBytesPerSecond !== undefined ? (
        <span data-testid="upload-speed-text">
          {formatUploadSpeed(props.speedBytesPerSecond, props.language)}{' '}
        </span>
      ) : null}
      <span data-testid="upload-state-text">{stateWord}</span>
    </span>
  );
}
