import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { FileLocks } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import { describe, expect, it } from 'vitest';

import {
  HEAD_TRACK_MAX_JUMP_PX,
  MatteHeadDocumentSchema,
  headTrackDocumentFromMatteHead,
} from '../src/head-track.js';
import {
  REFRAME_DEFAULT_BUTTON_COLUMN_SHARE,
  ReframeParamsSchema,
  ReframeWindowsDocumentSchema,
  createReframeNode,
} from '../src/reframe.js';
import type { ReframeParams } from '../src/reframe.js';

/**
 * Real-world reframe check (task P4.09, `@real`): reel 15's stored
 * head.json converts through the P4.08 head-track conversion, then the
 * reframe node plans the feed 4:5 and 3:4 windows. Every tracked face
 * point must sit inside both crops and clear of the right-hand button
 * column, with no CR-W3601. Scratch files stay under
 * `~/.cache/cutwright/real/p4-09-reframe/`.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15's assembled take, the reframe source picture. */
const takesPath = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/tmp/matte/takes.mp4',
);
/** Reel 15's stored matte head measurement. */
const studioHeadPath = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/tmp/matte/head.json',
);
/** Cache folder for this suite's scratch files. */
const outputRoot = join(homedir(), '.cache/cutwright/real/p4-09-reframe');
const locks = new FileLocks();
const jobTimeoutMs = 10 * 60_000;

describe('reframe on reel 15 (@real)', () => {
  it.skipIf(!existsSync(takesPath) || !existsSync(studioHeadPath))(
    'keeps the face inside the 4:5 and 3:4 crops on every tracked frame',
    async () => {
      const signal = AbortSignal.timeout(jobTimeoutMs);
      const heavyLock = await locks.acquireHeavy(signal);
      mkdirSync(outputRoot, { recursive: true });
      const directory = mkdtempSync(join(outputRoot, 'run-'));
      try {
        const probe = await probeMedia(takesPath, { signal });
        const sourceWidth = probe.width;
        const sourceHeight = probe.height;
        const frameRate = probe.frameRate;
        if (sourceWidth === null || sourceHeight === null || frameRate === null) {
          throw new Error(`The reel 15 take has no usable picture: ${takesPath}`);
        }
        expect(Number(probe.durationFrames)).toBeGreaterThan(0);

        // The stored measurement converts exactly as the P4.08 head
        // track node publishes it: shares of the 1080x1920 picture.
        const measured = MatteHeadDocumentSchema.parse(
          JSON.parse(readFileSync(studioHeadPath, 'utf8')) as unknown,
        );
        const track = headTrackDocumentFromMatteHead({
          document: measured,
          maxJumpPx: HEAD_TRACK_MAX_JUMP_PX,
          cutFrames: [],
        });
        expect(track.frames.length).toBeGreaterThan(0);

        const headTrackPath = join(directory, 'head-track.json');
        writeFileSync(headTrackPath, JSON.stringify(track), 'utf8');
        const assetFor = (key: string, type: Asset['type'], path: string): Asset => ({
          key,
          type,
          path,
          sha256: 'd'.repeat(64),
          bytes: 1,
          producedBy: { node: 'studio', kind: 'studio', kindVersion: '1', inputs: [] },
        });
        const findings: Finding[] = [];
        const params: ReframeParams = ReframeParamsSchema.parse({});
        const context: NodeContext<ReframeParams> = {
          params,
          inputs: {
            video: assetFor('reel15-take', 'video', takesPath),
            headTrack: assetFor('reel15-head-track', 'json', headTrackPath),
          },
          tmpDir: directory,
          outDir: join(directory, 'out'),
          rate: frameRate,
          log: {
            debug: () => undefined,
            info: () => undefined,
            warn: () => undefined,
            error: () => undefined,
          },
          signal,
          findings: {
            add: (item) => {
              findings.push(item);
            },
          },
          locks,
        };
        const { windows } = await createReframeNode().execute(context);
        expect(findings.filter((item) => item.code === 'CR-W3601')).toEqual([]);

        const document = ReframeWindowsDocumentSchema.parse(
          JSON.parse(readFileSync(windows.path, 'utf8')),
        );
        expect(document.source).toEqual({ width: sourceWidth, height: sourceHeight });
        const rightLimitShare = 1 - REFRAME_DEFAULT_BUTTON_COLUMN_SHARE;
        for (const preset of document.presets) {
          const rightLimitPx = rightLimitShare * preset.cropWidth;
          for (const tracked of track.frames) {
            const window = preset.frames[tracked.frame];
            expect(window).toBeDefined();
            if (window === undefined) {
              continue;
            }
            const faceXPx = tracked.x_share * sourceWidth;
            const faceYPx = tracked.y_share * sourceHeight;
            expect(faceXPx).toBeGreaterThanOrEqual(window.x);
            expect(faceXPx).toBeLessThan(window.x + window.width);
            expect(faceYPx).toBeGreaterThanOrEqual(window.y);
            expect(faceYPx).toBeLessThan(window.y + window.height);
            expect(faceXPx - window.x).toBeLessThanOrEqual(rightLimitPx);
          }
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
        await heavyLock.release();
      }
    },
    jobTimeoutMs + 10_000,
  );
});
