import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Finding code for every compile error: a spec the schema and the preset
 * accepted but the declared graphs cannot honour (an unknown source, an
 * empty segment range, a broken cue anchor). Each instance carries the
 * key path into `edit.yaml` that names the value to fix.
 */
export const COMPILE_ERROR_CODE = 'CR-E4601' as const;

/**
 * Story voice highpass cutoff in hertz (task P3.08): the Demo2 story
 * audio chain runs `highpass=f=80` on every shot (Studio build.py). This
 * is the voice-chain cutoff, not the preset music-bed highpass. Named
 * here because core cannot import `@cutroom/nodes`, where the node
 * carries the same value as its default: both spellings cite the same
 * build.py source so they cannot drift silently (task P3.08 review,
 * finding 9).
 */
export const STORY_VOICE_HIGHPASS_HZ = 80;

/**
 * Per-shot fade-in duration in seconds (task P3.08): the build.py
 * `afade=t=in:d=0.02` ending every story shot's start. See
 * {@link STORY_VOICE_HIGHPASS_HZ} for why the value is named in core.
 */
export const STORY_SHOT_FADE_IN_SECONDS = 0.02;

/**
 * Per-shot fade-out duration in seconds (task P3.08): the build.py
 * `afade=t=out:d=0.04` ending every story shot. See
 * {@link STORY_VOICE_HIGHPASS_HZ} for why the value is named in core.
 */
export const STORY_SHOT_FADE_OUT_SECONDS = 0.04;

/**
 * Loudness range of the story master in LU (task P3.08): the Studio
 * master form (`loudnorm I=-14:TP=-1.5:LRA=11`, reference mix rule)
 * the base story preset's `sound.master` loudness values pair with.
 * The preset carries no LRA key, so the compiler supplies this named
 * constant instead of a bare literal that could drift from the node
 * default (task P3.08 review, finding 9).
 */
export const STORY_MASTER_LOUDNESS_RANGE_LU = 11;

/**
 * Integrated-loudness bounds of the `audio-chain` node schema in LUFS:
 * the preset master fields are unbounded numbers, so compile refuses
 * values outside the range the node accepts instead of emitting
 * params that fail CR-E3003 after the upstream work (task P3.08
 * review, finding 5). These exported constants are the single
 * source: the node schema in `@cutroom/nodes` imports them instead
 * of respelling the literals (task P3.08 review round 2, finding 9).
 */
export const AUDIO_CHAIN_MIN_LUFS = -70;
export const AUDIO_CHAIN_MAX_LUFS = -5;

/**
 * True-peak bounds of the `audio-chain` node schema in dBTP; see
 * {@link AUDIO_CHAIN_MIN_LUFS} for why compile mirrors them.
 */
export const AUDIO_CHAIN_MIN_TRUE_PEAK_DB = -9;
export const AUDIO_CHAIN_MAX_TRUE_PEAK_DB = 0;

/**
 * Limiter ceiling bounds of the `audio-chain` node schema as a linear
 * gain; see {@link AUDIO_CHAIN_MIN_LUFS} for why compile mirrors them.
 */
export const AUDIO_CHAIN_MIN_LIMITER = 0.0625;
export const AUDIO_CHAIN_MAX_LIMITER = 1;

/**
 * Bed placement bounds of the `mix` node schema in loudness units
 * below the voice (audit #1, major 2): the preset `sound.bed`
 * fields are unbounded numbers, so compile refuses values the node
 * would reject instead of failing after the upstream work. The node
 * schema imports these, the `audio-chain` bounds precedent.
 */
export const MIX_MIN_UNDER_VOICE_LU = 0;
export const MIX_MAX_UNDER_VOICE_LU = 60;

/**
 * Upper bound of the `mix` bed highpass cutoff in hertz, the top of
 * the audible band; see {@link MIX_MIN_UNDER_VOICE_LU}.
 */
export const MIX_MAX_HIGHPASS_HZ = 20_000;

/**
 * Draft render defaults of task P8.08: the proxy height and the
 * draft and final x264 encode presets. Keep in step with
 * `DRAFT_DEFAULT_HEIGHT_PX`, `DRAFT_DEFAULT_ENCODE_PRESET` and
 * `FINAL_DEFAULT_ENCODE_PRESET` in `packages/render/src/profile.ts`
 * (and the defaults in `packages/nodes/src/encode.ts`): core must
 * mirror `resolveRenderProfile` here because `@cutroom/render`
 * depends on core, so core cannot import the resolver itself.
 */
export const RENDER_DRAFT_HEIGHT_PX = 720;
export const RENDER_DRAFT_DEFAULT_ENCODE_PRESET = 'veryfast';
export const RENDER_FINAL_DEFAULT_ENCODE_PRESET = 'slow';

/**
 * External asset key of the music bed the `mix` node lays under the
 * voice (audit #1, major 2): the real mix kind takes the bed on its
 * own `bed` audio port, so compiled plans declare this external for
 * it whenever a mix node is planned. The planned `music` kind still
 * passes the picture through on the video chain, so the bed cannot
 * come from its output yet; run wiring supplies the edit's
 * `sound.bed` file here when the mix kind is implemented.
 */
export const MUSIC_BED_ASSET_KEY = 'external:music-bed';

/**
 * External asset key of the overlay card image the `overlay` node's
 * `card` port reads (task P6.09 fix round, finding 3): run wiring
 * resolves the edit's `overlay.card` file here and hashes its bytes,
 * exactly like the music bed external above.
 */
export const OVERLAY_CARD_ASSET_KEY = 'external:overlay-card';

/**
 * ClearVoice model each `voice-enhance` engine runs (audit #1, major
 * 1): the preset names an engine from the engine registry, while the
 * node and its bridge tool take the ClearVoice model name. An engine
 * missing here refuses at compile time instead of reaching the node
 * as a param its strict schema rejects.
 */
export const VOICE_ENHANCE_ENGINE_MODELS: Readonly<Record<string, string>> = {
  mossformer2: 'MossFormer2_SE_48K',
};

/**
 * Preset devices the `voice-enhance` node can honour. The node
 * declares `gpu: 'required'` and its bridge takes no device, so the
 * executor's GPU lock places it; `auto` and `cuda` say the same, and
 * any other device would be silently ignored, so it refuses.
 */
export const VOICE_ENHANCE_DEVICES: ReadonlySet<string> = new Set(['auto', 'cuda']);

/**
 * Export-QA loudness tolerance in LU (task P3.09): the Studio gate
 * allows the finished loudness within 1 LU of the preset master
 * (`DEFAULT_LOUDNESS_TOLERANCE` in the legacy export QA tool).
 */
export const EXPORT_QA_LOUDNESS_TOLERANCE_LU = 1;

/**
 * Export-QA true-peak ceiling in dBTP (task P3.09): the Studio gate
 * refuses a finished true peak above -1 dBTP
 * (`DEFAULT_TRUE_PEAK_MAX`), leaving headroom above the -1.5 dBTP
 * master the audio chain targets for the AAC encode.
 */
export const EXPORT_QA_TRUE_PEAK_MAX_DB = -1;

/**
 * Options for {@link compile}.
 */
export interface CompileOptions {
  /**
   * Absolute folder holding `edit.yaml`; every relative path in the edit
   * (sources, script, choices, bed) resolves against it, so a compiled
   * plan never depends on the caller's working directory.
   */
  editDir: string;
  /**
   * The workspace the edit belongs to, when known. Compilation itself
   * needs only the edit folder; the workspace is carried for callers that
   * resolve presets and blocks against it before compiling.
   */
  workspace?: { paths: { presets: string; blocks: string } };
  /**
   * Absolute workspace folder, when known. The compose-layers and sfx
   * params need absolute block and sound-library folders; callers that
   * know the workspace root pass it here and compilation joins it with
   * the workspace `paths`.
   */
  workspaceDir?: string;
  /**
   * Absolute built-in `blocks/` folder of the Cutroom checkout, when
   * known, so compose-layers discovers the shipped blocks beside the
   * workspace blocks.
   */
  builtinBlocksDir?: string;
  /**
   * Absolute folder holding the caption fonts (`assets/fonts` of the
   * install), supplied by run wiring. Required to compile a preset
   * whose caption engine is `libass`: the compiler emits it into the
   * `encode-final` params, and refuses the compile instead of
   * emitting params the node would reject after upstream work
   * (task P3.08 review, finding 2). An empty or blank value counts
   * as missing (finding 5).
   */
  fontsDir?: string;
  /**
   * Sorted font-content manifest of `fontsDir` (file name to SHA-256),
   * computed by {@link fontManifestForDir} at the CLI boundary: the
   * libass burn keys on these hashes, so swapping a font file's bytes
   * misses the cache exactly like a params change.
   */
  fontsManifest?: Readonly<Record<string, string>>;
  /**
   * Render profile to compile for (task P8.08): `draft` renders the
   * reel `encode` node at proxy scale with the draft encode preset,
   * `final` at the preset size. Defaults to `final`, the behaviour
   * every caller had before profiles were wired through the CLI.
   */
  renderProfile?: 'draft' | 'final';
  /**
   * Loaded block manifests (plain JSON objects) the `cues` node
   * validates and times cues against, discovered by the CLI boundary
   * from the built-in and workspace blocks folders (task P6.09 fix
   * round, finding 1). Core cannot import the graphics discovery
   * code the manifests are parsed with, so callers that know the
   * blocks folders pass the loaded manifests here, the
   * `fontsManifest` precedent; the compiler emits them into the
   * cues params verbatim.
   */
  blockManifests?: readonly unknown[];
}

/**
 * Environment variable that replaces the install fonts folder
 * (`assets/fonts` of the checkout a command runs from, task P14.08
 * part c). An instance that fetches its fonts elsewhere points the
 * variable at that folder instead of the product assuming the
 * checkout layout.
 */
export const FONTS_DIR_ENV_VAR = 'CUTROOM_FONTS_DIR';

/**
 * Reads the fonts folder override from an environment map, treating
 * an unset, empty or whitespace-only `CUTROOM_FONTS_DIR` as no
 * override (task P14.08).
 *
 * @param env - Environment to read the override from.
 * @returns The trimmed override path, or undefined when unset.
 */
export function fontsDirFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const value = env[FONTS_DIR_ENV_VAR]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Resolves the effective install fonts folder: the
 * `CUTROOM_FONTS_DIR` override when set (made absolute), else
 * `assets/fonts` below the install root (task P14.08).
 *
 * @param repoRoot - Install root holding the default `assets/fonts`.
 * @param env - Environment to read the override from.
 * @returns The absolute fonts folder path.
 */
export function resolveFontsDir(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = fontsDirFromEnv(env);
  return override === undefined ? join(repoRoot, 'assets', 'fonts') : resolve(override);
}

/**
 * Computes the sorted font-content manifest of one fonts folder: every
 * regular file name mapped to the SHA-256 of its bytes. A missing
 * folder manifests as empty; callers check existence separately.
 *
 * @param fontsDir - Folder holding the caption fonts.
 * @returns File name to content hash, in sorted file order.
 */
export function fontManifestForDir(fontsDir: string): Record<string, string> {
  let entryNames: string[];
  try {
    entryNames = readdirSync(fontsDir);
  } catch {
    return {};
  }
  const manifest: Record<string, string> = {};
  for (const entryName of entryNames.sort()) {
    try {
      const entryBytes = readFileSync(join(fontsDir, entryName));
      manifest[entryName] = createHash('sha256').update(entryBytes).digest('hex');
    } catch {
      // A subdirectory or unreadable entry is not a font file; skip it.
    }
  }
  return manifest;
}
