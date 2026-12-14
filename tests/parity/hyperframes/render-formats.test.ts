import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FIXTURES_DIR, runHyperframes, withHeavyProcessGuards, withTempDir } from './support.js';

/**
 * Parity rows for the renderer contract: `--strict` refuses a
 * composition with a lint error, and the four layer output formats
 * (MP4, MOV ProRes 4444 with alpha, WebM VP9 with alpha, PNG
 * sequence) each render through the pinned HyperFrames CLI. The
 * layer render node (P5.09) is not on this branch yet, so these rows
 * drive the exact pinned CLI arguments Cutroom uses until it lands.
 */

describe('hyperframes parity: render --strict and output formats', () => {
  it('refuses a composition with a lint error under --strict', async () => {
    await withTempDir(async (workspaceDir) => {
      await withHeavyProcessGuards(async (runGuarded) => {
        const strictFail = join(FIXTURES_DIR, 'projects/strict-fail');
        const lint = await runHyperframes(runGuarded, ['lint', '--json', strictFail], 60_000);
        expect(lint.status).not.toBe(0);
        const rendered = await runHyperframes(
          runGuarded,
          [
            'render',
            strictFail,
            '--output',
            join(workspaceDir, 'strict-fail.mp4'),
            '--format',
            'mp4',
            '--quality',
            'draft',
            '--workers',
            '1',
            '--no-browser-gpu',
            '--strict',
          ],
          120_000,
        );
        expect(rendered.status).not.toBe(0);
        expect(existsSync(join(workspaceDir, 'strict-fail.mp4'))).toBe(false);
      });
    });
  }, 300_000);

  it('renders MP4, MOV ProRes 4444, WebM VP9 alpha and PNG sequence with --strict', async () => {
    await withTempDir(async (workspaceDir) => {
      await withHeavyProcessGuards(async (runGuarded) => {
        const project = join(FIXTURES_DIR, 'projects/render-min');
        const outputs = {
          mp4: join(workspaceDir, 'out.mp4'),
          mov: join(workspaceDir, 'out.mov'),
          webm: join(workspaceDir, 'out.webm'),
          png: join(workspaceDir, 'frames'),
        };
        const formats: { format: string; output: string }[] = [
          { format: 'mp4', output: outputs.mp4 },
          { format: 'mov', output: outputs.mov },
          { format: 'webm', output: outputs.webm },
          { format: 'png-sequence', output: outputs.png },
        ];
        for (const item of formats) {
          const rendered = await runHyperframes(
            runGuarded,
            [
              'render',
              project,
              '--output',
              item.output,
              '--format',
              item.format,
              '--quality',
              'draft',
              '--workers',
              '1',
              '--no-browser-gpu',
              '--strict',
            ],
            180_000,
          );
          expect(rendered.status, `${item.format}: ${rendered.stdout}\n${rendered.stderr}`).toBe(0);
        }
        expect(existsSync(outputs.mp4)).toBe(true);
        expect(existsSync(outputs.mov)).toBe(true);
        expect(existsSync(outputs.webm)).toBe(true);
        const frames = readdirSync(outputs.png).filter((name) => name.endsWith('.png'));
        expect(frames.length).toBeGreaterThanOrEqual(5);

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
