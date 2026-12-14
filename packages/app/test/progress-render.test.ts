import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  EditProgressBar,
  LayerProgressPanel,
  ProgressBar,
  StationProgressBar,
  UploadProgressBar,
} from '../src/progress/index.js';
import type { ProgressSnapshot } from '../src/progress/index.js';

/**
 * Server-rendered progress bars (task P10.11): the determinate bar
 * with done of total and ETA, the indeterminate bar with elapsed
 * time, every state word, and the screen-reader label that carries
 * the same facts. Layer panel, station strip bar, edit card bar
 * and upload bar render from the same snapshots.
 */

const RUNNING: ProgressSnapshot = {
  key: 'job-1:captions',
  jobId: 'job-1',
  editId: 'edit-1',
  stationId: 'station-captions',
  node: 'render-layer',
  stage: 'rendering',
  layer: 'captions',
  state: 'running',
  done: 120,
  total: 480,
  unit: 'frames',
  rate: 30,
  etaSeconds: 120,
  startedAtMs: 1_000,
  updatedAtMs: 2_000,
};

describe('ProgressBar render', () => {
  it('announces a determinate bar with done of total, ETA and state to screen readers', () => {
    const html = renderToStaticMarkup(
      createElement(ProgressBar, {
        label: 'Captions',
        language: 'en',
        state: 'running',
        done: 120,
        total: 480,
        unit: 'frames',
        etaSeconds: 120,
        elapsedSeconds: 61,
      }),
    );
    expect(html).toContain('value="120"');
    expect(html).toContain('max="480"');
    expect(html).toContain('120 of 480 frames');
    expect(html).toContain('about 2 minutes left');
    expect(html).toContain('Running');
    expect(html).toContain(
      'aria-label="Captions: Running, 25%, 120 of 480 frames, about 2 minutes left"',
    );
    expect(html).toContain('aria-valuenow="120"');
    expect(html).toContain('aria-valuemax="480"');
  });

  it('renders an indeterminate bar with elapsed time and no value', () => {
    const html = renderToStaticMarkup(
      createElement(ProgressBar, {
        label: 'Matte',
        language: 'en',
        state: 'running',
        elapsedSeconds: 120,
      }),
    );
    expect(html).not.toContain('value=');
    expect(html).toContain('2 minutes elapsed');
    // The elapsed words are visibly rendered, not only in ARIA.
    expect(html).toContain('data-testid="progress-summary">2 minutes elapsed');
    expect(html).toContain('aria-valuetext="Running, 2 minutes elapsed"');
  });

  it('renders queued, done, failed and cancelled states in words', () => {
    for (const [state, word] of [
      ['queued', 'Queued'],
      ['done', 'Done'],
      ['failed', 'Failed'],
      ['cancelled', 'Cancelled'],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(ProgressBar, { label: 'Base', language: 'en', state }),
      );
      expect(html).toContain(word);
    }
    const done = renderToStaticMarkup(
      createElement(ProgressBar, { label: 'Base', language: 'en', state: 'done' }),
    );
    expect(done).toContain('value="1"');
    expect(done).toContain('max="1"');
  });

  it('renders in Persian with Persian digits and state words', () => {
    const html = renderToStaticMarkup(
      createElement(ProgressBar, {
        label: 'زیرنویس‌ها',
        language: 'fa',
        state: 'running',
        done: 120,
        total: 480,
        unit: 'frames',
        etaSeconds: 120,
      }),
    );
    expect(html).toContain('۱۲۰ از ۴۸۰ فریم');
    expect(html).toContain('در حال اجرا');
    expect(html).not.toContain('—');
    expect(html).not.toContain('–');
  });
});

describe('LayerProgressPanel render', () => {
  it('shows one bar per layer in draft order from initial snapshots', () => {
    const base: ProgressSnapshot = {
      ...RUNNING,
      key: 'job-1:base',
      layer: 'base',
      node: 'base',
      done: 480,
    };
    const html = renderToStaticMarkup(
      createElement(LayerProgressPanel, {
        language: 'en',
        initialSnapshots: [RUNNING, base],
        stationId: 'station-captions',
        nowMs: 62_000,
      }),
    );
    expect(html).toContain('Draft progress');
    expect(html).toContain('Captions');
    expect(html).toContain('Base');
    expect(html.indexOf('Base')).toBeLessThan(html.indexOf('Captions'));
    expect(html).toContain('data-layer="base"');
    expect(html).toContain('data-layer="captions"');
  });

  it('advances layer bars from stream events without a reload source change', () => {
    const html = renderToStaticMarkup(
      createElement(LayerProgressPanel, {
        language: 'en',
        streamEvents: [
          JSON.stringify({
            type: 'progress',
            job: 'job-1',
            edit: 'edit-1',
            station: 'station-captions',
            node: 'render-layer',
            stage: 'rendering',
            layer: 'captions',
            done: 360,
            total: 480,
            unit: 'frames',
          }),
        ],
        nowMs: 62_000,
      }),
    );
    expect(html).toContain('value="360"');
    expect(html).toContain('360 of 480 frames');
  });

  it('shows the empty words when no progress exists yet', () => {
    const html = renderToStaticMarkup(createElement(LayerProgressPanel, { language: 'en' }));
    expect(html).toContain('No progress yet.');
  });
});

describe('station and edit aggregate bars', () => {
  it('renders a station strip bar from the station snapshots', () => {
    const html = renderToStaticMarkup(
      createElement(StationProgressBar, {
        language: 'en',
        label: 'Captions',
        stationId: 'station-captions',
        snapshots: [RUNNING],
      }),
    );
    expect(html).toContain('data-testid="station-progress"');
    expect(html).toContain('120 of 480 frames');
  });

  it('renders a mixed-unit aggregate as percent only with no invented counts', () => {
    const secondsSnapshot: ProgressSnapshot = {
      ...RUNNING,
      key: 'job-1:base',
      layer: 'base',
      node: 'base',
      done: 360,
      total: 480,
      unit: 'seconds',
    };
    const html = renderToStaticMarkup(
      createElement(StationProgressBar, {
        language: 'en',
        label: 'Captions',
        stationId: 'station-captions',
        snapshots: [RUNNING, secondsSnapshot],
      }),
    );
    // Mean of 25% and 75% over a hundred, never "50 of 100".
    expect(html).toContain('value="50"');
    expect(html).toContain('max="100"');
    expect(html).toContain('data-testid="progress-summary">50%');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).not.toContain('of 100');
  });

  it('renders nothing for a station with no snapshots', () => {
    const html = renderToStaticMarkup(
      createElement(StationProgressBar, {
        language: 'en',
        label: 'Captions',
        stationId: 'station-look',
        snapshots: [RUNNING],
      }),
    );
    expect(html).toBe('');
  });

  it('renders an edit card bar across the whole line', () => {
    const html = renderToStaticMarkup(
      createElement(EditProgressBar, {
        language: 'en',
        label: 'Reel 15',
        editId: 'edit-1',
        snapshots: [RUNNING],
      }),
    );
    expect(html).toContain('data-testid="edit-progress"');
    expect(html).toContain('Reel 15');
  });
});

describe('UploadProgressBar render', () => {
  it('shows percent, speed and the upload state', () => {
    const html = renderToStaticMarkup(
      createElement(UploadProgressBar, {
        language: 'en',
        fileName: 'take-01.mp4',
        bytesSent: 512,
        totalBytes: 1024,
        speedBytesPerSecond: 1536,
        state: 'uploading',
      }),
    );
    expect(html).toContain('take-01.mp4');
    expect(html).toContain('value="512"');
    expect(html).toContain('50%');
    expect(html).toContain('1.5 KB/s');
    expect(html).toContain('Uploading');
    expect(html).toContain('aria-label="take-01.mp4: Uploading, 50%"');
  });

  it('reads paused and done uploads in Persian', () => {
    const paused = renderToStaticMarkup(
      createElement(UploadProgressBar, {
        language: 'fa',
        fileName: 'take-01.mp4',
        bytesSent: 0,
        totalBytes: 1024,
        state: 'paused',
      }),
    );
    expect(paused).toContain('متوقف شده');
    const done = renderToStaticMarkup(
      createElement(UploadProgressBar, {
        language: 'fa',
        fileName: 'take-01.mp4',
        bytesSent: 1024,
        totalBytes: 1024,
        state: 'done',
      }),
    );
    expect(done).toContain('تمام شده');
    expect(done).toContain('۱۰۰%');
  });
});
