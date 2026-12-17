import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError, frameRange, toFrame } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

import type { TimedCaptionGroup } from '../src/index.js';
import { buildAssScript, stripTrailingCaptionPunctuation } from '../src/index.js';

/**
 * Tests for `packages/text/src/ass.ts` (task P3.05, feature F-24): caption
 * groups become a libass (ASS) script in the preset band style, with RTL
 * base direction (Encoding -1, Studio commit 3100552) and trailing neutral
 * punctuation removed, and every valid Persian corpus line renders through
 * ffmpeg's `subtitles` filter with `fontsdir` to a golden still.
 *
 * The filter string is built here rather than through `@cutwright/media`:
 * `media` and `text` sit in the same package tier, so the direction rule
 * (architecture section 2) forbids `text` from importing it. The tmp paths
 * and the repo fonts path hold no filter-special characters, so the plain
 * `subtitles=<path>:fontsdir=<dir>` form is safe in this harness.
 */

/**
 * Repository root, from `packages/text/test/`.
 */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/**
 * Pinned ExtraBold Vazirmatn (preset weight 800), fetched by `setup.sh`
 * into the gitignored `assets/fonts/`; goldens must never be made with a
 * fallback font, because the fallback would silently change every pixel.
 */
const FONT_FILE = join(REPO_ROOT, 'assets', 'fonts', 'Vazirmatn-ExtraBold.ttf');
/**
 * Directory handed to ffmpeg as `fontsdir`, so libass resolves the ASS
 * font name from the pinned fonts exactly as a story render does.
 */
const FONTS_DIR = join(REPO_ROOT, 'assets', 'fonts');
/**
 * Golden stills for this suite (`tests/golden/ass/<case id>.png`).
 */
const GOLDEN_DIR = join(REPO_ROOT, 'tests', 'golden', 'ass');
/**
 * Browser-path golden floor from `plan/testing.md` section 3, reused here
 * because libass output can vary slightly across ffmpeg builds.
 */
const MIN_GOLDEN_PSNR_DB = 45;
/**
 * Golden still ceiling from `plan/testing.md` section 3.
 */
const MAX_GOLDEN_BYTES = 200_000;
/** Story rate used by every timed group in these tests (30 fps). */
const RATE_30 = { num: 30, den: 1 };

/**
 * One expected bidi run in `corpus.yaml`.
 */
const CorpusRunSchema = z.strictObject({
  dir: z.enum(['ltr', 'rtl']),
  text: z.string(),
  highlights: z
    .array(
      z.strictObject({
        text: z.string(),
        tone: z.string().optional(),
      }),
    )
    .optional(),
});

/**
 * One corpus case in `tests/fixtures/persian/corpus.yaml`, reduced to the
 * fields the ASS tests need.
 */
const CorpusCaseSchema = z.strictObject({
  id: z.string().min(1),
  text: z.string(),
  normalized: z.string(),
  digits: z.strictObject({
    persian: z.string(),
    latin: z.string(),
  }),
  highlight: z.string().optional(),
  highlightTone: z.string().optional(),
  runs: z.array(CorpusRunSchema).min(1),
  findings: z.array(z.string()),
});

/**
 * The whole corpus file.
 */
const CorpusSchema = z.strictObject({
  version: z.literal(1),
  cases: z.array(CorpusCaseSchema),
});

/**
 * Loads and validates the corpus fixture at the repository root.
 *
 * @returns The parsed corpus cases.
 * @throws When the file is missing or does not match the schema above.
 */
function loadCorpus(): z.infer<typeof CorpusCaseSchema>[] {
  const url = new URL('../../../tests/fixtures/persian/corpus.yaml', import.meta.url);
  const raw: unknown = parse(readFileSync(url, 'utf8'));
  return CorpusSchema.parse(raw).cases;
}

/**
 * Builds one timed caption group for the ASS tests.
 *
 * @param text - Display text of the group.
 * @param startFrame - First frame on screen.
 * @param endFrame - End-exclusive frame where the group stops showing.
 * @param highlights - Highlighted phrases inside `text`.
 * @returns The timed group.
 */
function timedGroup(
  text: string,
  startFrame: number,
  endFrame: number,
  highlights: TimedCaptionGroup['highlights'] = [],
): TimedCaptionGroup {
  return {
    segmentId: 'L01',
    startWordIndex: 0,
    wordCount: 1,
    text,
    highlights,
    range: frameRange(toFrame(startFrame), toFrame(endFrame)),
  };
}

/**
 * Asserts `body` throws a `CutwrightError` carrying code CR-E1001, returning
 * its message so tests can pin what it names. A try/catch keeps the caught
 * finding typed under the strict lint rules, like `caption-times.test.ts`.
 *
 * @param body - Call expected to throw.
 * @returns The finding message.
 */
function expectAssError(body: () => unknown): string {
  let caught: unknown;
  try {
    body();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CutwrightError);
  return (caught as CutwrightError).finding.message;
}

/**
 * Reads the Dialogue text fields out of a generated ASS script, in order.
 *
 * @param script - Generated ASS script text.
 * @returns One entry per event, the raw ASS text field.
 */
function dialogueTexts(script: string): string[] {
  return script
    .split('\n')
    .filter((line) => line.startsWith('Dialogue:'))
    .map((line) => line.split(',').slice(9).join(','));
}

/**
 * Removes ASS override blocks from an event text, leaving the visible
 * text (with `\N` hard breaks restored to newlines).
 *
 * @param assText - Raw ASS event text field.
 * @returns The visible text.
 */
function visibleAssText(assText: string): string {
  // The word joiner after a literal backslash is an invisible separator
  // in the script, never visible caption text, so it is not part of the
  // visible string either.
  // The LRI/PDI direction isolates around Latin runs are likewise
  // invisible script controls, never visible caption text.
  return assText
    .replaceAll(/\{[^}]*\}/g, '')
    .replaceAll(String.raw`\N`, '\n')
    .replaceAll('\u2060', '')
    .replaceAll('\u2066', '')
    .replaceAll('\u2069', '');
}

/**
 * Unit tests for ASS generation: script shape, style defaults and
 * overrides, frame-exact timestamps, trailing punctuation removal,
 * highlight colours, escaping and invalid input.
 */
describe('buildAssScript', () => {
  it('builds a band-style script with RTL base direction by default', () => {
    const script = buildAssScript([timedGroup('سلام دنیا', 0, 30)], RATE_30);
    expect(script).toContain('ScriptType: v4.00+');
    expect(script).toContain('WrapStyle: 0');
    expect(script).toContain('ScaledBorderAndShadow: yes');
    expect(script).toContain('PlayResX: 1080');
    expect(script).toContain('PlayResY: 1920');
    expect(script).toContain('Format: Name, Fontname,');
    const styleLine = script.split('\n').find((line) => line.startsWith('Style:'));
    expect(styleLine).toBeDefined();
    const fields = (styleLine ?? '').slice('Style: '.length).split(',');
    expect(fields[0]).toBe('Default');
    expect(fields[1]).toBe('Vazirmatn ExtraBold');
    expect(fields[2]).toBe('76');
    expect(fields[3]).toBe('&H00FFFFFF');
    expect(fields[4]).toBe('&H00FFFFFF');
    expect(fields[5]).toBe('&H24110C09');
    // Story 01 shadow is &H70000000; CSS alpha 8F converts to exactly that.
    expect(fields[6]).toBe('&H70000000');
    expect(fields[15]).toBe('3');
    expect(fields[16]).toBe('20');
    expect(fields[17]).toBe('6');
    expect(fields[18]).toBe('2');
    expect(fields[21]).toBe('165');
    expect(fields[22]).toBe('-1');
  });

  it('applies style overrides and converts colours to ASS BGR alpha form', () => {
    const script = buildAssScript([timedGroup('سلام دنیا', 0, 30)], RATE_30, {
      playResX: 720,
      playResY: 1280,
      style: {
        name: 'Above',
        fontName: 'Vazirmatn Black',
        fontSize: 92,
        primaryColour: '#ffffff',
        outlineColour: '#1B6288',
        alignment: 5,
        marginL: 90,
        marginR: 90,
        marginV: 0,
      },
    });
    expect(script).toContain('PlayResX: 720');
    expect(script).toContain('PlayResY: 1280');
    expect(script).toContain('Style: Above,Vazirmatn Black,92,&H00FFFFFF,');
    expect(script).toContain('&H0088621B');
    expect(script).toContain(',5,90,90,0,-1');
    expect(dialogueTexts(script)).toEqual(['سلام دنیا']);
  });

  it('defaults the secondary colour to the resolved primary colour', () => {
    const group = timedGroup('سلام دنیا', 0, 30);
    const customPrimary = buildAssScript([group], RATE_30, {
      style: { primaryColour: '#FF0000' },
    });
    const primaryFields = (
      customPrimary.split('\n').find((line) => line.startsWith('Style:')) ?? ''
    )
      .slice('Style: '.length)
      .split(',');
    expect(primaryFields[3]).toBe('&H000000FF');
    expect(primaryFields[4]).toBe('&H000000FF');

    const explicitSecondary = buildAssScript([group], RATE_30, {
      style: { primaryColour: '#FF0000', secondaryColour: '#00FF00' },
    });
    const secondaryFields = (
      explicitSecondary.split('\n').find((line) => line.startsWith('Style:')) ?? ''
    )
      .slice('Style: '.length)
      .split(',');
    expect(secondaryFields[3]).toBe('&H000000FF');
    expect(secondaryFields[4]).toBe('&H0000FF00');
  });

  it('formats frame times as ASS centisecond timestamps', () => {
    const script = buildAssScript(
      [timedGroup('یک', 0, 31), timedGroup('دو', 31, 90), timedGroup('سه', 90000, 90030)],
      RATE_30,
    );
    expect(script).toContain('Dialogue: 0,0:00:00.00,0:00:01.03,Default,');
    expect(script).toContain('Dialogue: 0,0:00:01.03,0:00:03.00,Default,');
    expect(script).toContain('Dialogue: 0,0:50:00.00,0:50:01.00,Default,');
  });

  it('places a cut boundary after the previous frame and at or before the next frame', () => {
    // At 30 fps frame 2 falls at 66.7 ms; rounding to nearest would put the
    // boundary at 70 ms and keep the old caption on frame 2. The chosen
    // boundary must land after frame 1 (33.3 ms) and at or before frame 2,
    // so frame 1 shows the first caption and frame 2 shows the second.
    const script = buildAssScript([timedGroup('یک', 0, 2), timedGroup('دو', 2, 4)], RATE_30);
    expect(script).toContain('Dialogue: 0,0:00:00.00,0:00:00.06,Default,');
    expect(script).toContain('Dialogue: 0,0:00:00.06,0:00:00.13,Default,');
    const firstFrameScript = buildAssScript(
      [timedGroup('یک', 0, 1), timedGroup('دو', 1, 2)],
      RATE_30,
    );
    expect(firstFrameScript).toContain('Dialogue: 0,0:00:00.00,0:00:00.03,Default,');
    expect(firstFrameScript).toContain('Dialogue: 0,0:00:00.03,0:00:00.06,Default,');
  });

  it('rejects a frame boundary no centisecond timestamp can represent', () => {
    // At 240 fps one frame is about 0.42 centiseconds, so no centisecond
    // timestamp sits after frame 0 (0 ms) and at or before frame 1 (4.2 ms).
    const message = expectAssError(() =>
      buildAssScript([timedGroup('یک', 0, 1)], { num: 240, den: 1 }),
    );
    expect(message).toContain('centisecond');
  });

  it('strips trailing neutral punctuation by default and keeps internal marks', () => {
    const script = buildAssScript(
      [
        timedGroup('این جمله است.', 0, 30),
        timedGroup('چه خوب!', 30, 60),
        timedGroup('آماده‌ای؟', 60, 90),
        timedGroup('من گفتم hello.', 90, 120),
        timedGroup('سیاوش، دستیار تخصصی تو', 120, 150),
      ],
      RATE_30,
    );
    expect(dialogueTexts(script)).toEqual([
      'این جمله است',
      'چه خوب',
      'آماده‌ای',
      'من گفتم \u2066hello\u2069',
      'سیاوش، دستیار تخصصی تو',
    ]);
  });

  it('keeps trailing punctuation when stripping is turned off', () => {
    const script = buildAssScript([timedGroup('این جمله است.', 0, 30)], RATE_30, {
      style: { stripTrailingPunctuation: false },
    });
    expect(dialogueTexts(script)).toEqual(['این جمله است.']);
  });

  it('colours a highlighted phrase and restores the primary colour after it', () => {
    const text = 'من skill Superpowers را دوست دارم';
    const script = buildAssScript(
      [timedGroup(text, 0, 30, [{ text: 'Superpowers', tone: 'blue' }])],
      RATE_30,
    );
    const [eventText] = dialogueTexts(script);
    // The whole Latin run is direction-isolated (LRI/PDI) so libass keeps
    // the highlight segment in the run's own order, like the DOM <bdi>.
    expect(eventText).toBe(
      'من \u2066skill {\\c&HFFC87E&}Superpowers\u2069{\\c&HFFFFFF&} را دوست دارم',
    );
    expect(visibleAssText(eventText ?? '')).toBe(text);
  });

  it('restores the primary colour when a highlight ends the text', () => {
    const text = 'من skill Superpowers';
    const script = buildAssScript(
      [timedGroup(text, 0, 30, [{ text: 'Superpowers', tone: 'blue' }])],
      RATE_30,
    );
    expect(dialogueTexts(script)).toEqual([
      'من \u2066skill {\\c&HFFC87E&}Superpowers\u2069{\\c&HFFFFFF&}',
    ]);
  });

  it('parses shorthand and alpha CSS colours into ASS form', () => {
    const script = buildAssScript([timedGroup('سلام دنیا', 0, 30)], RATE_30, {
      style: { primaryColour: '#fff', outlineColour: '#090c11db' },
    });
    expect(script).toContain('&H00FFFFFF');
    expect(script).toContain('&H24110C09');
  });

  it('emits no colour tag for a highlight without a tone', () => {
    const text = 'من hard code را دارم';
    const script = buildAssScript([timedGroup(text, 0, 30, [{ text: 'hard code' }])], RATE_30);
    expect(dialogueTexts(script)).toEqual(['من \u2066hard code\u2069 را دارم']);
    expect(visibleAssText(dialogueTexts(script)[0] ?? '')).toBe(text);
  });

  it('isolates each bidi Latin run so a ZWNJ suffix stays beside its word', () => {
    // bidiRuns splits "agent" and "plan" into separate runs because the
    // ZWNJ suffix belongs to plan; isolating each run keeps libass from
    // merging them into one run and parking the suffix beside agent.
    const text = 'یه agent plan\u200Cت رو';
    const script = buildAssScript([timedGroup(text, 0, 30)], RATE_30);
    const [eventText] = dialogueTexts(script);
    expect(eventText).toBe('یه \u2066agent\u2069 \u2066plan\u2069\u200Cت رو');
    expect(visibleAssText(eventText ?? '')).toBe(text);
  });

  it('keeps overlapping highlights deterministic without changing the text', () => {
    const text = 'نسخه قدیمی جدید صفحه';
    const script = buildAssScript(
      [
        timedGroup(text, 0, 30, [
          { text: 'قدیمی جدید', tone: 'bad' },
          { text: 'جدید', tone: 'blue' },
        ]),
      ],
      RATE_30,
    );
    const [eventText] = dialogueTexts(script);
    // The narrowest toned highlight covering a segment wins, so only
    // جدید is blue inside the wider bad-coloured phrase.
    expect(eventText).toBe('نسخه {\\c&H7A7AFF&}قدیمی {\\c&HFFC87E&}جدید{\\c&HFFFFFF&} صفحه');
    expect(visibleAssText(eventText ?? '')).toBe(text);
  });

  it('colours successive occurrences of an identical highlighted phrase', () => {
    const text = 'من Docker و Docker دارم';
    const script = buildAssScript(
      [
        timedGroup(text, 0, 30, [
          { text: 'Docker', tone: 'blue' },
          { text: 'Docker', tone: 'blue' },
        ]),
      ],
      RATE_30,
    );
    expect(dialogueTexts(script)).toEqual([
      'من {\\c&HFFC87E&}\u2066Docker\u2069{\\c&HFFFFFF&} و {\\c&HFFC87E&}\u2066Docker\u2069{\\c&HFFFFFF&} دارم',
    ]);
  });

  it('rejects a second identical highlight with no second occurrence', () => {
    const text = 'من Docker دارم';
    const message = expectAssError(() =>
      buildAssScript(
        [
          timedGroup(text, 0, 30, [
            { text: 'Docker', tone: 'blue' },
            { text: 'Docker', tone: 'blue' },
          ]),
        ],
        RATE_30,
      ),
    );
    expect(message).toContain('Docker');
  });

  it('escapes newlines and braces so caption text cannot become overrides', () => {
    const script = buildAssScript([timedGroup('خط اول\n{tag} دوم', 0, 30)], RATE_30);
    expect(dialogueTexts(script)).toEqual([`خط اول\\N\\{\u2066tag\u2069\\} دوم`]);
  });

  it('keeps literal backslash sequences from becoming libass breaks and spaces', () => {
    // Verified against ffmpeg libass renders: a bare \N, \n or \h in the
    // event is a hard break, a soft break or a hard space, and doubling
    // the backslash still leaves the second pair special. A word joiner
    // between the backslash and the letter renders the visible text as
    // written, which is the single backslash these expectations pin.
    const wordJoiner = '\u2060';
    const script = buildAssScript(
      [
        timedGroup(String.raw`مسیر C:\New است`, 0, 30),
        timedGroup(String.raw`کد \n در متن`, 30, 60),
        timedGroup(String.raw`فاصله \h اینجا`, 60, 90),
        timedGroup(String.raw`نام A\B است`, 90, 120),
      ],
      RATE_30,
    );
    // Tokens joined only by `:\` or `\` punctuation merge into one bidi
    // run (C:\New, A\B), so the isolate wraps the whole merged run and
    // the original backslash escaping inside it is unchanged.
    expect(dialogueTexts(script)).toEqual([
      `مسیر \u2066C:\\${wordJoiner}New\u2069 است`,
      `کد \\${wordJoiner}\u2066n\u2069 در متن`,
      `فاصله \\${wordJoiner}\u2066h\u2069 اینجا`,
      `نام \u2066A\\B\u2069 است`,
    ]);
  });

  it('keeps a trailing backslash from escaping the next colour tag', () => {
    // The segment before the highlight ends in a backslash; without the
    // separator the printed tag becomes a literal brace in libass.
    const wordJoiner = '\u2060';
    const text = String.raw`من C:\Superpowers`;
    const script = buildAssScript(
      [timedGroup(text, 0, 30, [{ text: 'Superpowers', tone: 'blue' }])],
      RATE_30,
    );
    const [eventText] = dialogueTexts(script);
    // C:\Superpowers is one merged bidi run, so one isolate wraps it
    // all; the word joiner still guards the backslash before the tag.
    expect(eventText).toBe(
      `من \u2066C:\\${wordJoiner}{\\c&HFFC87E&}Superpowers\u2069{\\c&HFFFFFF&}`,
    );
    expect(visibleAssText(eventText ?? '')).toBe(text);
  });

  it('turns carriage returns into hard breaks without splitting the script line', () => {
    const script = buildAssScript(
      [timedGroup('خط اول\r\nخط دوم', 0, 30), timedGroup('الف\rب', 30, 60)],
      RATE_30,
    );
    expect(dialogueTexts(script)).toEqual([String.raw`خط اول\Nخط دوم`, String.raw`الف\Nب`]);
  });

  it('guards a backslash at the very end of the caption text', () => {
    const wordJoiner = '\u2060';
    const script = buildAssScript([timedGroup('انتها\\', 0, 30)], RATE_30);
    expect(dialogueTexts(script)).toEqual([`انتها\\${wordJoiner}`]);
  });

  it('builds a style-only script for no groups', () => {
    const script = buildAssScript([], RATE_30);
    expect(script).toContain('Style: Default,');
    expect(dialogueTexts(script)).toEqual([]);
    expect(script.endsWith('\n')).toBe(true);
  });

  it('clips a highlight that ends in stripped trailing punctuation', () => {
    // The phrase ends in the period that stripping removes; resolving it
    // against the original text and clipping the span to the retained text
    // colours دنیا without the period instead of rejecting the highlight.
    const script = buildAssScript(
      [timedGroup('سلام دنیا.', 0, 30, [{ text: 'دنیا.', tone: 'blue' }])],
      RATE_30,
    );
    const [eventText] = dialogueTexts(script);
    expect(eventText).toBe('سلام {\\c&HFFC87E&}دنیا{\\c&HFFFFFF&}');
    expect(visibleAssText(eventText ?? '')).toBe('سلام دنیا');
  });

  it('drops a highlight that lies wholly in stripped trailing punctuation', () => {
    const script = buildAssScript(
      [timedGroup('سلام دنیا.', 0, 30, [{ text: '.', tone: 'blue' }])],
      RATE_30,
    );
    expect(dialogueTexts(script)).toEqual(['سلام دنیا']);
  });

  it('rejects a highlight phrase that is not in the caption text', () => {
    const message = expectAssError(() =>
      buildAssScript(
        [timedGroup('سلام دنیا.', 0, 30, [{ text: 'خداحافظ', tone: 'blue' }])],
        RATE_30,
      ),
    );
    expect(message).toContain('خداحافظ');
  });

  it('rejects an empty highlight phrase', () => {
    const message = expectAssError(() =>
      buildAssScript([timedGroup('سلام دنیا', 0, 30, [{ text: '', tone: 'blue' }])], RATE_30),
    );
    expect(message).toContain('empty');
  });

  it('rejects a highlight tone with no colour', () => {
    const message = expectAssError(() =>
      buildAssScript([timedGroup('سلام دنیا', 0, 30, [{ text: 'دنیا', tone: 'neon' }])], RATE_30),
    );
    expect(message).toContain('neon');
  });

  it('rejects empty text and text that is only trailing punctuation', () => {
    expectAssError(() => buildAssScript([timedGroup('', 0, 30)], RATE_30));
    expectAssError(() => buildAssScript([timedGroup('...', 0, 30)], RATE_30));
    expectAssError(() => buildAssScript([timedGroup('   ', 0, 30)], RATE_30));
  });

  it('rejects an empty or inverted group range', () => {
    expectAssError(() => buildAssScript([timedGroup('سلام', 30, 30)], RATE_30));
  });

  it('accepts the meaningful ASS encodings -1, 0 and 1', () => {
    const group = timedGroup('سلام دنیا', 0, 30);
    for (const encoding of [-1, 0, 1] as const) {
      const script = buildAssScript([group], RATE_30, { style: { encoding } });
      expect(script).toContain(`,165,${String(encoding)}`);
    }
  });

  it('rejects invalid style values', () => {
    const group = timedGroup('سلام دنیا', 0, 30);
    expect(
      expectAssError(() => buildAssScript([group], RATE_30, { style: { fontSize: 0 } })),
    ).toContain('fontSize');
    expect(
      expectAssError(() => buildAssScript([group], RATE_30, { style: { outline: -1 } })),
    ).toContain('outline');
    expect(
      expectAssError(() => buildAssScript([group], RATE_30, { style: { marginV: -5 } })),
    ).toContain('marginV');
    expect(
      expectAssError(() => buildAssScript([group], RATE_30, { style: { alignment: 10 } })),
    ).toContain('alignment');
    expect(
      expectAssError(() =>
        buildAssScript([group], RATE_30, {
          style: { borderStyle: 2 as never },
        }),
      ),
    ).toContain('borderStyle');
    expect(
      expectAssError(() => buildAssScript([group], RATE_30, { style: { primaryColour: 'red' } })),
    ).toContain('primaryColour');
    expect(
      expectAssError(() => buildAssScript([group], RATE_30, { style: { encoding: 7 as never } })),
    ).toContain('encoding');
    expect(expectAssError(() => buildAssScript([group], RATE_30, { playResX: 0 }))).toContain(
      'playResX',
    );
    expect(
      expectAssError(() => buildAssScript([group], RATE_30, { title: 'دو خط\nعنوان' })),
    ).toContain('title');
    expect(
      expectAssError(() => buildAssScript([group], RATE_30, { style: { name: 'a,b' } })),
    ).toContain('name');
  });
});

/**
 * Unit tests for the trailing-punctuation rule on its own.
 */
describe('stripTrailingCaptionPunctuation', () => {
  it('removes a trailing run of neutral punctuation', () => {
    expect(stripTrailingCaptionPunctuation('این جمله است.')).toBe('این جمله است');
    expect(stripTrailingCaptionPunctuation('چه خوب!!')).toBe('چه خوب');
    expect(stripTrailingCaptionPunctuation('سلام دنیا')).toBe('سلام دنیا');
    expect(stripTrailingCaptionPunctuation('...')).toBe('');
  });
});

/**
 * Corpus coverage: every valid line builds an event whose visible text is
 * the normalised line with trailing neutral punctuation removed. Lines
 * with an error finding (thousands separator, em or en dash) never reach
 * a caption renderer and are skipped, as in the P3.06 DOM tests.
 */
describe('corpus lines in ASS', () => {
  const cases = loadCorpus();
  const validCases = cases.filter(
    (corpusCase) => !corpusCase.findings.some((code) => code.startsWith('CR-E')),
  );

  it('skips exactly the lint-error lines', () => {
    expect(validCases.length).toBe(cases.length - 4);
    expect(validCases.length).toBeGreaterThan(0);
  });

  it.each(validCases)('case $id becomes one RTL event', (corpusCase) => {
    const highlights =
      corpusCase.highlight === undefined
        ? []
        : [
            {
              text: corpusCase.highlight,
              ...(corpusCase.highlightTone === undefined ? {} : { tone: corpusCase.highlightTone }),
            },
          ];
    const script = buildAssScript([timedGroup(corpusCase.normalized, 0, 30, highlights)], RATE_30);
    expect(script).toContain(',165,-1');
    const [eventText] = dialogueTexts(script);
    expect(eventText).toBeDefined();
    expect(visibleAssText(eventText ?? '')).toBe(
      stripTrailingCaptionPunctuation(corpusCase.normalized),
    );
  });
});

/**
 * Runs ffmpeg with the `subtitles` filter and the pinned fonts directory.
 *
 * @param assPath - Generated ASS script for one corpus line.
 * @param outPng - Still to write.
 * @throws When ffmpeg fails, with its stderr tail.
 */
function renderStill(assPath: string, outPng: string): void {
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=black:size=1080x1920:duration=0.1:rate=1',
      '-vf',
      `subtitles=${assPath}:fontsdir=${FONTS_DIR}`,
      '-frames:v',
      '1',
      outPng,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg subtitles render failed for ${assPath}:\n${result.stderr}`);
  }
}

/**
 * Average PSNR in dB between two PNG stills, from the ffmpeg `psnr`
 * filter summary (`average:` value; `inf` when identical). Mirrors the
 * P3.06 story-captions golden harness.
 *
 * @param first - First still path.
 * @param second - Second still path.
 * @returns The average PSNR, or Infinity when identical.
 * @throws When ffmpeg cannot compare the stills.
 */
function psnrAverageDb(first: string, second: string): number {
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-i',
      first,
      '-i',
      second,
      '-filter_complex',
      '[0:v][1:v]psnr',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  let average: string | undefined;
  for (const match of output.matchAll(/average:([0-9.]+|inf)/g)) {
    average = match[1];
  }
  if (average === undefined) {
    throw new Error(`ffmpeg psnr produced no summary for ${first} vs ${second}:\n${output}`);
  }
  return average === 'inf' ? Number.POSITIVE_INFINITY : Number.parseFloat(average);
}

/**
 * Horizontal pixel bounds of one exact-ish colour in a rendered still,
 * from its raw RGB24 bytes through ffmpeg. Anti-aliased edge pixels fall
 * outside the tolerance; glyph interiors land on the style colour.
 */
interface ColourBounds {
  /** Leftmost matching pixel column. */
  minX: number;
  /** Rightmost matching pixel column. */
  maxX: number;
  /** Number of matching pixels. */
  count: number;
}

/**
 * Finds the horizontal bounds of a colour in a PNG still.
 *
 * @param pngPath - Rendered still to inspect.
 * @param width - Still width in pixels, for column arithmetic.
 * @param colour - Target RGB colour.
 * @returns The bounds and matching pixel count, or undefined when the
 *   colour never appears.
 * @throws When ffmpeg cannot decode the still.
 */
function colourPixelBounds(
  pngPath: string,
  width: number,
  colour: readonly [number, number, number],
): ColourBounds | undefined {
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      pngPath,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg raw decode failed for ${pngPath}:\n${result.stderr.toString()}`);
  }
  const pixels: Buffer = result.stdout;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let count = 0;
  for (let index = 0; index + 2 < pixels.length; index += 3) {
    if (
      Math.abs((pixels[index] ?? 0) - colour[0]) > 48 ||
      Math.abs((pixels[index + 1] ?? 0) - colour[1]) > 48 ||
      Math.abs((pixels[index + 2] ?? 0) - colour[2]) > 48
    ) {
      continue;
    }
    const column = Math.floor(index / 3) % width;
    minX = Math.min(minX, column);
    maxX = Math.max(maxX, column);
    count += 1;
  }
  return count === 0 ? undefined : { minX, maxX, count };
}

/**
 * Renders a short 30 fps clip through libass to numbered PNG frames
 * (`frame-1.png` is video frame 0), for frame-boundary checks.
 *
 * @param assPath - Generated ASS script.
 * @param framePattern - ffmpeg image2 output pattern.
 * @param frameCount - Number of video frames to render.
 * @throws When ffmpeg fails, with its stderr tail.
 */
function renderVideoFrames(assPath: string, framePattern: string, frameCount: number): void {
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=black:size=540x960:duration=0.2:rate=30',
      '-vf',
      `subtitles=${assPath}:fontsdir=${FONTS_DIR}`,
      '-frames:v',
      String(frameCount),
      framePattern,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg subtitles clip render failed for ${assPath}:\n${result.stderr}`);
  }
}

/**
 * Whether this run should regenerate goldens instead of comparing them.
 *
 * @returns True when CUTWRIGHT_UPDATE_GOLDEN=1 or --update-golden was passed.
 */
function updateGoldensRequested(): boolean {
  return process.env.CUTWRIGHT_UPDATE_GOLDEN === '1' || process.argv.includes('--update-golden');
}

/**
 * Scratch folder and rendered still per corpus case id, filled by
 * `beforeAll` and removed afterwards.
 */
let scratchRoot: string | undefined;
/**
 * Rendered still per corpus case id, filled by `beforeAll`.
 */
let renderedStills: Map<string, string> | undefined;

/**
 * Golden still tests: every valid corpus line renders through libass to
 * the still in `tests/golden/ass/` at PSNR at least 45 dB. Regenerate
 * with `CUTWRIGHT_UPDATE_GOLDEN=1` and say why in the ledger.
 */
describe('ASS golden stills', () => {
  const validCases = loadCorpus().filter(
    (corpusCase) => !corpusCase.findings.some((code) => code.startsWith('CR-E')),
  );

  beforeAll(() => {
    if (!existsSync(FONT_FILE)) {
      throw new Error(
        'Vazirmatn-ExtraBold.ttf is missing from assets/fonts; run bash setup.sh ' +
          '(or bash setup.sh --fonts-only) before making ASS caption goldens.',
      );
    }
    scratchRoot = mkdtempSync(join(tmpdir(), 'cutwright-ass-golden-'));
    renderedStills = new Map<string, string>();
    for (const corpusCase of validCases) {
      const highlights =
        corpusCase.highlight === undefined
          ? []
          : [
              {
                text: corpusCase.highlight,
                ...(corpusCase.highlightTone === undefined
                  ? {}
                  : { tone: corpusCase.highlightTone }),
              },
            ];
      const script = buildAssScript(
        [timedGroup(corpusCase.normalized, 0, 30, highlights)],
        RATE_30,
      );
      const assPath = join(scratchRoot, `${corpusCase.id}.ass`);
      writeFileSync(assPath, script, 'utf8');
      const stillPath = join(scratchRoot, `${corpusCase.id}.png`);
      renderStill(assPath, stillPath);
      renderedStills.set(corpusCase.id, stillPath);
    }
  }, 300_000);

  afterAll(() => {
    if (scratchRoot !== undefined) {
      rmSync(scratchRoot, { recursive: true, force: true });
      scratchRoot = undefined;
    }
  });

  it('renders every valid corpus line to its golden still', () => {
    if (renderedStills === undefined) {
      throw new Error('Golden stills were not rendered.');
    }
    const update = updateGoldensRequested();
    mkdirSync(GOLDEN_DIR, { recursive: true });
    for (const corpusCase of validCases) {
      const rendered = renderedStills.get(corpusCase.id);
      if (rendered === undefined) {
        throw new Error(`No rendered still for corpus case ${corpusCase.id}.`);
      }
      const golden = join(GOLDEN_DIR, `${corpusCase.id}.png`);
      if (update) {
        copyFileSync(rendered, golden);
      }
      expect(existsSync(golden), `missing golden still for ${corpusCase.id}`).toBe(true);
      const goldenBytes = statSync(golden).size;
      expect(goldenBytes, `golden ${corpusCase.id} size`).toBeLessThan(MAX_GOLDEN_BYTES);
      expect(goldenBytes).toBeGreaterThan(0);
      const psnr = psnrAverageDb(rendered, golden);
      expect(psnr, `golden ${corpusCase.id} PSNR`).toBeGreaterThanOrEqual(MIN_GOLDEN_PSNR_DB);
    }
  }, 300_000);

  it('switches the caption on frame 2 of a rendered 30 fps clip', () => {
    // Both sides of the cut, measured in pixels: the first group is blue
    // and the second brand-yellow, so frame 1 (33 ms) must be blue and
    // frame 2 (67 ms) must already be brand, never blue again.
    const blue: readonly [number, number, number] = [0x7e, 0xc8, 0xff];
    const brand: readonly [number, number, number] = [0xff, 0xd1, 0x66];
    const scratch = mkdtempSync(join(tmpdir(), 'cutwright-ass-cut-'));
    try {
      const script = buildAssScript(
        [
          timedGroup('اول', 0, 2, [{ text: 'اول', tone: 'blue' }]),
          timedGroup('دوم', 2, 4, [{ text: 'دوم', tone: 'brand' }]),
        ],
        RATE_30,
        {
          playResX: 540,
          playResY: 960,
          style: { fontSize: 54, outline: 10, marginL: 45, marginR: 45, marginV: 82 },
        },
      );
      const assPath = join(scratch, 'cut.ass');
      writeFileSync(assPath, script, 'utf8');
      renderVideoFrames(assPath, join(scratch, 'frame-%d.png'), 5);
      const frame1Blue = colourPixelBounds(join(scratch, 'frame-2.png'), 540, blue);
      const frame1Brand = colourPixelBounds(join(scratch, 'frame-2.png'), 540, brand);
      expect(frame1Blue?.count ?? 0).toBeGreaterThan(100);
      expect(frame1Brand?.count ?? 0).toBe(0);
      const frame2Blue = colourPixelBounds(join(scratch, 'frame-3.png'), 540, blue);
      const frame2Brand = colourPixelBounds(join(scratch, 'frame-3.png'), 540, brand);
      expect(frame2Brand?.count ?? 0).toBeGreaterThan(100);
      expect(frame2Blue?.count ?? 0).toBe(0);
      const frame4Any =
        (colourPixelBounds(join(scratch, 'frame-5.png'), 540, blue)?.count ?? 0) +
        (colourPixelBounds(join(scratch, 'frame-5.png'), 540, brand)?.count ?? 0);
      expect(frame4Any).toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 180_000);

  it('places the ZWNJ suffix beside plan in the rendered still', () => {
    // agent is safe-green, plan is blue and the suffix itself is brand, so
    // pixel columns prove the suffix sits immediately left of plan (its
    // attached word in the RTL line), not beside agent at the far end.
    const safe: readonly [number, number, number] = [0x71, 0xe3, 0x9b];
    const blue: readonly [number, number, number] = [0x7e, 0xc8, 0xff];
    const brand: readonly [number, number, number] = [0xff, 0xd1, 0x66];
    const scratch = mkdtempSync(join(tmpdir(), 'cutwright-ass-suffix-'));
    try {
      const text = 'یه agent plan\u200Cت رو';
      const script = buildAssScript(
        [
          timedGroup(text, 0, 30, [
            { text: 'agent', tone: 'safe' },
            { text: 'plan', tone: 'blue' },
            { text: '\u200Cت', tone: 'brand' },
          ]),
        ],
        RATE_30,
      );
      const assPath = join(scratch, 'suffix.ass');
      writeFileSync(assPath, script, 'utf8');
      const stillPath = join(scratch, 'suffix.png');
      renderStill(assPath, stillPath);
      const agentBounds = colourPixelBounds(stillPath, 1080, safe);
      const planBounds = colourPixelBounds(stillPath, 1080, blue);
      const suffixBounds = colourPixelBounds(stillPath, 1080, brand);
      expect(agentBounds?.count ?? 0).toBeGreaterThan(0);
      expect(planBounds?.count ?? 0).toBeGreaterThan(0);
      expect(suffixBounds?.count ?? 0).toBeGreaterThan(0);
      if (agentBounds === undefined || planBounds === undefined || suffixBounds === undefined) {
        throw new Error('A coloured word is missing from the suffix still.');
      }
      // Reading right to left: یه, agent, plan, suffix, رو. The suffix
      // must touch plan's left edge, with plan between suffix and agent.
      expect(suffixBounds.maxX).toBeLessThan(planBounds.minX);
      expect(planBounds.maxX).toBeLessThan(agentBounds.minX);
      expect(planBounds.minX - suffixBounds.maxX).toBeLessThan(60);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 180_000);
});
