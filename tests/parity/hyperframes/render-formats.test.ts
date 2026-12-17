import { cpSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CutwrightError, toFrame } from '../../../packages/core/src/index.js';
import { encodeMedia } from '../../../packages/media/src/index.js';
import {
  buildLayerRenderArgs,
  createSystemHyperframesRunner,
  renderLayer,
} from '../../../packages/render/src/index.js';
import type { LayerRenderFormat } from '../../../packages/render/src/index.js';

import { FIXTURES_DIR, withHeavyProcessGuards, withTempDir } from './support.js';

/**
 * Parity rows for the renderer contract: `--strict` refuses a
 * composition with a lint error, and the four output formats (MP4,
 * MOV ProRes 4444 with alpha, WebM VP9 with alpha, PNG sequence) each
 * render through Cutwright's layer render path (P5.09): the pre-render
 * check, the strict render args, transparent layer output and
 * Cutwright's encoder for the final MP4.
 */

/**
 * Copies one committed fixture project into the temp workspace.
 * HyperFrames writes run state (`.hyperframes/`) into the project
 * folder it renders, so rendering a committed fixture in place would
 * dirty the checkout with machine-local paths on every run.
 *
 * @param fixtureRelativePath - Fixture project folder under `fixtures/projects`.
 * @param workspaceDir - Temp workspace folder receiving the copy.
 * @returns The copied project folder path.
 */
function copyFixtureProject(fixtureRelativePath: string, workspaceDir: string): string {
  const destination = join(workspaceDir, fixtureRelativePath.replaceAll('/', '-'));
  cpSync(join(FIXTURES_DIR, 'projects', fixtureRelativePath), destination, { recursive: true });
  return destination;
}

describe('hyperframes parity: render --strict and output formats', () => {
  it('refuses a composition with a lint error under --strict', async () => {
    await withTempDir(async (workspaceDir) => {
      await withHeavyProcessGuards(async () => {
        const strictFail = copyFixtureProject('strict-fail', workspaceDir);
        const outputPath = join(workspaceDir, 'strict-fail.mov');
        const error = await renderLayer({
          projectDir: strictFail,
          layer: 'front',
          outputPath,
          spoolDir: join(workspaceDir, 'spool'),
          totalFrames: 6,
          rate: { num: 30, den: 1 },
          format: 'prores4444',
          workers: 1,
          runner: createSystemHyperframesRunner(),
          timeoutMs: 120_000,
          memoryMb: 2048,
        }).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(CutwrightError);
        if (error instanceof CutwrightError) {
          // The pre-render HyperFrames check rejects the broken
          // composition before Cutwright starts the strict render.
          expect(error.finding.code).toBe('CR-E6202');
        }
        expect(existsSync(outputPath)).toBe(false);

        // Cutwright's layer render arguments keep --strict on for every
        // supported layer output format.
        const formats: readonly LayerRenderFormat[] = ['prores4444', 'webm-alpha', 'png-sequence'];
        for (const format of formats) {
          const args = buildLayerRenderArgs({
            projectDir: strictFail,
            outputPath,
            format,
            workers: 1,
            rate: { num: 30, den: 1 },
            framesCacheDir: join(workspaceDir, 'frames-cache'),
          });
          expect(args, `${format} render args include --strict`).toContain('--strict');
        }
      });
    });
  }, 300_000);

  it('renders MP4, MOV ProRes 4444, WebM VP9 alpha and PNG sequence with --strict', async () => {
    await withTempDir(async (workspaceDir) => {
      await withHeavyProcessGuards(async (runGuarded) => {
        const project = copyFixtureProject('render-min', workspaceDir);
        const rate = { num: 30, den: 1 };
        const totalFrames = 6;
        const runner = createSystemHyperframesRunner();
        const outputs = {
          mp4: join(workspaceDir, 'out.mp4'),
          mov: join(workspaceDir, 'out.mov'),
          webm: join(workspaceDir, 'out.webm'),
          png: join(workspaceDir, 'frames'),
        };

        const movResult = await renderLayer({
          projectDir: project,
          layer: 'front',
          outputPath: outputs.mov,
          spoolDir: join(workspaceDir, 'spool-mov'),
          totalFrames,
          rate,
          format: 'prores4444',
          workers: 1,
          runner,
          timeoutMs: 180_000,
          memoryMb: 2048,
        });
        expect(movResult.format).toBe('prores4444');
        expect(movResult.framesRendered).toBe(totalFrames);

        const webmResult = await renderLayer({
          projectDir: project,
          layer: 'front',
          outputPath: outputs.webm,
          spoolDir: join(workspaceDir, 'spool-webm'),
          totalFrames,
          rate,
          format: 'webm-alpha',
          workers: 1,
          runner,
          timeoutMs: 180_000,
          memoryMb: 2048,
        });
        expect(webmResult.format).toBe('webm-alpha');
        expect(webmResult.framesRendered).toBe(totalFrames);

        const pngResult = await renderLayer({
          projectDir: project,
          layer: 'front',
          outputPath: outputs.png,
          spoolDir: join(workspaceDir, 'spool-png'),
          totalFrames,
          rate,
          format: 'png-sequence',
          workers: 1,
          runner,
          timeoutMs: 180_000,
          memoryMb: 2048,
        });
        expect(pngResult.format).toBe('png-sequence');
        expect(pngResult.framesRendered).toBe(totalFrames);

        // PNG sequence is produced by Cutwright's layer render; the
        // delivery MP4 is Cutwright's own encode of the rendered layer.
        const frames = readdirSync(outputs.png).filter((name) => name.endsWith('.png'));
        expect(frames.length).toBe(totalFrames);
        const encoded = await encodeMedia({
          inputPath: outputs.mov,
          outputPath: outputs.mp4,
          preset: 'master',
          frameCount: toFrame(totalFrames),
          frameRate: rate,
          memoryMb: 2048,
        });
        expect(encoded.actualFrameCount).toBe(totalFrames);

        expect(existsSync(outputs.mp4)).toBe(true);
        expect(existsSync(outputs.mov)).toBe(true);
        expect(existsSync(outputs.webm)).toBe(true);

        const probeCodec = async (file: string): Promise<string> => {
          const result = await runGuarded(
            'ffprobe',
            [
              '-v',
              'error',
              '-select_streams',
              'v:0',
              '-show_entries',
              'stream=codec_name,pix_fmt:stream_tags=alpha_mode',
              '-of',
              'default=nw=1',
              file,
            ],
            { timeoutMs: 60_000, memoryMb: 512 },
          );
          return result.stdout;
        };
        expect(await probeCodec(outputs.mp4)).toContain('codec_name=h264');
        const movProbe = await probeCodec(outputs.mov);
        expect(movProbe).toContain('codec_name=prores');
        expect(movProbe).toMatch(/pix_fmt=yuva/);
        const webmProbe = await probeCodec(outputs.webm);
        expect(webmProbe).toContain('codec_name=vp9');
        expect(webmProbe).toMatch(/ALPHA_MODE=1|alpha_mode=1|pix_fmt=yuva/);
      });
    });
  }, 600_000);
});
