import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

import { z } from 'zod';

import type { CueAt, Edit, Preset, Segment } from '@cutroom/schema';

import { CutroomError, finding } from './findings.js';
import {
  GRAPH_KIND_NOT_IMPLEMENTED_CODE,
  buildPlan,
  outputAssetKey,
  topologicalOrder,
  safeFilesystemName,
} from './graph.js';
import type { AnyNodeKind, ExternalAsset, NodeKind, NodeSpec, Plan, PortType } from './graph.js';
import { CompletePresetSchema } from './preset.js';
import type { Resolved } from './preset.js';
import { NodeKindRegistry } from './registry.js';
import {
  RATE_23_976,
  RATE_29_97,
  RATE_59_94,
  frameToSeconds,
  secondsToFrame,
  toFrame,
} from './time.js';
import type { Frame, Rate } from './time.js';
import { compileReelShape } from './compile/reel.js';
import { compileStoryShape } from './compile/story.js';
import type { CompileShapeEntry } from './compile/story.js';

export { compileReelShape } from './compile/reel.js';
export { compileStoryShape } from './compile/story.js';
export type { CompileShapeEntry } from './compile/story.js';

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
const STORY_VOICE_HIGHPASS_HZ = 80;

/**
 * Per-shot fade-in duration in seconds (task P3.08): the build.py
 * `afade=t=in:d=0.02` ending every story shot's start. See
 * {@link STORY_VOICE_HIGHPASS_HZ} for why the value is named in core.
 */
const STORY_SHOT_FADE_IN_SECONDS = 0.02;

/**
 * Per-shot fade-out duration in seconds (task P3.08): the build.py
 * `afade=t=out:d=0.04` ending every story shot. See
 * {@link STORY_VOICE_HIGHPASS_HZ} for why the value is named in core.
 */
const STORY_SHOT_FADE_OUT_SECONDS = 0.04;

/**
 * Loudness range of the story master in LU (task P3.08): the Studio
 * master form (`loudnorm I=-14:TP=-1.5:LRA=11`, reference mix rule)
 * the base story preset's `sound.master` loudness values pair with.
 * The preset carries no LRA key, so the compiler supplies this named
 * constant instead of a bare literal that could drift from the node
 * default (task P3.08 review, finding 9).
 */
const STORY_MASTER_LOUDNESS_RANGE_LU = 11;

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
const RENDER_DRAFT_HEIGHT_PX = 720;
const RENDER_DRAFT_DEFAULT_ENCODE_PRESET = 'veryfast';
const RENDER_FINAL_DEFAULT_ENCODE_PRESET = 'slow';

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
const VOICE_ENHANCE_ENGINE_MODELS: Readonly<Record<string, string>> = {
  mossformer2: 'MossFormer2_SE_48K',
};

/**
 * Preset devices the `voice-enhance` node can honour. The node
 * declares `gpu: 'required'` and its bridge takes no device, so the
 * executor's GPU lock places it; `auto` and `cuda` say the same, and
 * any other device would be silently ignored, so it refuses.
 */
const VOICE_ENHANCE_DEVICES: ReadonlySet<string> = new Set(['auto', 'cuda']);

/**
 * Export-QA loudness tolerance in LU (task P3.09): the Studio gate
 * allows the finished loudness within 1 LU of the preset master
 * (`DEFAULT_LOUDNESS_TOLERANCE` in the legacy export QA tool).
 */
const EXPORT_QA_LOUDNESS_TOLERANCE_LU = 1;

/**
 * Export-QA true-peak ceiling in dBTP (task P3.09): the Studio gate
 * refuses a finished true peak above -1 dBTP
 * (`DEFAULT_TRUE_PEAK_MAX`), leaving headroom above the -1.5 dBTP
 * master the audio chain targets for the AAC encode.
 */
const EXPORT_QA_TRUE_PEAK_MAX_DB = -1;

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

/**
 * A complete resolved preset: the value {@link CompletePresetSchema}
 * accepts, with every section present (ruling LA-1). The compiler works
 * in this shape internally so node params never re-check sections that
 * preset resolution already proved complete.
 */
type CompletePreset = z.infer<typeof CompletePresetSchema>;

/**
 * Builds a `CR-E4601` compile error at one key path of `edit.yaml`.
 *
 * @param message - What is wrong, naming the offending value.
 * @param hint - The exact fix.
 * @param keyPath - Key path into `edit.yaml`, for example `segments[1].source`.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
function compileError(
  message: string,
  hint: string,
  keyPath: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(
    finding(COMPILE_ERROR_CODE, { message, hint, data, location: { keyPath } }),
  );
}

/**
 * Builds the planned-kind refusal: `CR-E4401` naming the kind, thrown by
 * every planned kind's `execute` so a run stops at the first node whose
 * task has not landed instead of inventing partial work.
 *
 * @param kind - Node kind name that is planned but not implemented.
 * @returns The error to throw.
 */
function plannedKindError(kind: string): CutroomError {
  return new CutroomError(
    finding(GRAPH_KIND_NOT_IMPLEMENTED_CODE, {
      message: `Node kind "${kind}" is planned but not implemented yet.`,
      hint: `Implement node kind "${kind}" in its own task before running this plan.`,
      data: { kind },
    }),
  );
}

/**
 * The port contract of one planned kind: its single input and output
 * port names and types, keyed by kind name. The compiler chains nodes by
 * these ports, so one table keeps the declared graphs and their wiring
 * in step; the real (P2 to P6) kinds may widen a port, but v0 keeps one
 * in and one out per kind so every plan is a valid chain. The real
 * `match-takes` (`words`+`audio` in, `takes`+`scores` out) and `picks`
 * (`takes` in, `choices` out) ports are not wired here yet: the P3.09
 * multi-port table below still carries them as pass-through `words`
 * kinds until a task wires their real ports. Memory and
 * machine-guard values here are provisional v0 declarations (section 9
 * of `architecture.md`); each kind's own task replaces them with
 * measured budgets when it implements the kind.
 */
interface PlannedKindPorts {
  /** Input ports by name (task P3.09: kinds declare every real input). */
  inputs: Readonly<Record<string, PortType>>;
  /** Optional input ports a plan may wire or omit (task P4.05). */
  optionalInputs?: Readonly<Record<string, PortType>> | undefined;
  /** Output ports by name (task P3.09: kinds declare every real output). */
  outputs: Readonly<Record<string, PortType>>;
  /** Heavy machine-guard declaration for the executor. */
  heavy?: boolean;
  /** GPU requirement for the executor. */
  gpu?: 'required' | 'optional';
  /** Per-process memory budget in megabytes. */
  memoryMb: number;
  /** True when the kind decodes 4K streams (architecture section 9). */
  decodes4k?: boolean;
  /** True when the run stops at this kind for a human. */
  humanGate?: boolean;
}

/**
 * The provisional port table of every architecture section 5 kind.
 * Task P3.09 rewired the kinds with real nodes to their real ports
 * (ingest, transcribe, align, cut-plan, punch, captions, audio-chain,
 * encode-final, export-qa), so a compiled plan executes those kinds
 * instead of stopping at the provisional single-chain shape. Kinds
 * without a real node yet stay pass-through placeholders on the video
 * chain: the story/reel picture flows through them unchanged until
 * their own tasks widen the ports.
 */
const PLANNED_KIND_PORTS: Record<string, PlannedKindPorts> = {
  ingest: {
    inputs: { source: 'video' },
    outputs: { video: 'video', sources: 'json' },
    memoryMb: 4096,
    heavy: true,
    decodes4k: true,
  },
  proxy: {
    inputs: { video: 'video' },
    outputs: { video: 'video' },
    memoryMb: 512,
  },
  transcribe: {
    inputs: { audio: 'audio' },
    outputs: { transcript: 'words' },
    memoryMb: 16_384,
    heavy: true,
    gpu: 'optional',
  },
  align: {
    inputs: { audio: 'audio', transcript: 'words' },
    outputs: { words: 'words' },
    memoryMb: 16_384,
    heavy: true,
    gpu: 'optional',
  },
  // The match-takes and picks entries mirror the real P4.01/P4.02
  // kinds (packages/nodes/src/{match-takes,picks}.ts): takes matching
  // reads both aligned words and the source audio, and the human gate
  // validates the saved choices against the takes report.
  'match-takes': {
    inputs: { words: 'words', audio: 'audio' },
    outputs: { takes: 'report', scores: 'json' },
    memoryMb: 512,
  },
  picks: {
    inputs: { takes: 'report' },
    outputs: { choices: 'json' },
    memoryMb: 256,
    humanGate: true,
  },
  'cut-plan': {
    // The `gate` words input carries the alignment words (fix round,
    // finding 4): the cut work must not start until the human gate
    // after alignment has passed, so `wireChain` adds an ordering
    // edge from `picks` to `cut-plan` whenever the gate is planned.
    inputs: { video: 'video', gate: 'words' },
    outputs: { timeline: 'timeline', report: 'report' },
    memoryMb: 512,
    heavy: true,
  },
  'cut-reel': {
    inputs: { timeline: 'timeline' },
    outputs: { video: 'video' },
    memoryMb: 1024,
    heavy: true,
    decodes4k: true,
  },
  punch: {
    // The measured cut-plan `timeline` input lets punch derive its
    // shots from measured edges instead of the declared tiling (fix
    // round, finding 6), exactly as audio-chain does.
    inputs: { video: 'video', headTrack: 'json', timeline: 'timeline' },
    outputs: { video: 'video' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
  },
  // The voice tools mirror the real P8.11 kinds: both consume the cut
  // audio asset and emit the cleaned/enhanced audio asset.
  'voice-clean': {
    inputs: { audio: 'audio' },
    outputs: { cleaned: 'audio' },
    memoryMb: 16_384,
    heavy: true,
  },
  'voice-enhance': {
    inputs: { audio: 'audio' },
    outputs: { enhanced: 'audio' },
    memoryMb: 8192,
    heavy: true,
    gpu: 'required',
  },
  // The tighten entry mirrors the real P4.04 kind: it reads the cut
  // video, measured timeline and aligned words, and writes the
  // tightened voice audio, words and timeline.
  tighten: {
    inputs: { video: 'video', timeline: 'timeline', words: 'words' },
    outputs: { voice: 'audio', words: 'words', timeline: 'timeline' },
    memoryMb: 512,
    heavy: true,
  },
  // The planned grade entry mirrors the real grade node's declared
  // resources (2048 MB, heavy, one 4K decoder, no GPU) so a plan made
  // before the kind lands budgets the executor the same way; the
  // node's own declaration in packages/nodes/src/grade.ts is the
  // measured one and wins once the kind is registered.
  grade: {
    // The implemented grade node's real ports (packages/nodes):
    // compiled grade specs must validate against the real registry,
    // so the planned entry mirrors them exactly, optional matte
    // included; no compiled plan wires the matte yet (P4.07/P4.08).
    inputs: { video: 'video' },
    optionalInputs: { matte: 'matte' },
    outputs: { graded: 'video' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
  },
  // The finish entry mirrors the real finish node's ports and
  // resources (task P6.11, packages/nodes/src/finish.ts: 2048 MB,
  // heavy, one 4K decoder, CPU only), so a compiled finish validates
  // against the run registry that registers the real kind.
  finish: {
    inputs: { video: 'video' },
    outputs: { video: 'video' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
  },
  // The base entry mirrors the real P4.07 kind: graded picture plus
  // camera rows (and optional alpha matte) in, the warped base video
  // out, heavy with one 4K decoder at the three-child 6144 MB cap.
  base: {
    inputs: { video: 'video', camera: 'json' },
    optionalInputs: { alpha: 'matte' },
    outputs: { base: 'video' },
    memoryMb: 6144,
    heavy: true,
    decodes4k: true,
  },
  // The matte entry mirrors the real P4.08 kind: video in, the person
  // alpha matte out.
  matte: {
    inputs: { video: 'video' },
    outputs: { matte: 'matte' },
    memoryMb: 4096,
    heavy: true,
    decodes4k: true,
    // The mattehq tool takes the shared GPU lock itself, so the
    // planned entry must not add an executor GPU lock too: the executor
    // lock is non-reentrant and would deadlock against the tool's.
  },
  'head-track': {
    inputs: { video: 'video' },
    // The `head` JSON output is what camera and reframe consume (task
    // P8.09); the video pass-through keeps the declared chain wired.
    outputs: { video: 'video', head: 'json' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
    // The matte tool's head operation is CPU-only and takes no GPU
    // lock; declaring GPU here would serialize it with real GPU work.
  },
  // The camera and reframe entries mirror the real P4.06/P4.09 kinds:
  // camera reads the tightened timeline and head JSON to write camera
  // rows, and reframe reads the picture and head JSON to write crop
  // windows.
  camera: {
    inputs: { timeline: 'timeline', headTrack: 'json' },
    optionalInputs: { takes: 'json' },
    outputs: { camera: 'json' },
    memoryMb: 1024,
  },
  reframe: {
    inputs: { video: 'video', headTrack: 'json' },
    outputs: { windows: 'json' },
    memoryMb: 1024,
  },
  captions: {
    inputs: { words: 'words', timeline: 'timeline' },
    outputs: { captionsAss: 'captions' },
    memoryMb: 512,
  },
  // The overlay entry mirrors the real P3.03 kind: picture plus the
  // card image in, the picture with the card out.
  overlay: {
    inputs: { video: 'video', card: 'image' },
    outputs: { video: 'video' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
  },
  // The cue and compose entries mirror the real P5.03/P5.04 kinds:
  // cues resolves against the captions asset, and compose-layers
  // generates one composition per graphics layer from cues and
  // captions. A libass story skips the compose chain entirely (see
  // `declaredShape`).
  cues: {
    inputs: { captions: 'captions' },
    outputs: { cues: 'cues' },
    memoryMb: 512,
  },
  'compose-layers': {
    inputs: { cues: 'cues', captions: 'captions' },
    outputs: {
      back: 'composition',
      front: 'composition',
      wall: 'composition',
      full: 'composition',
    },
    memoryMb: 512,
  },
  // The render-layer entry mirrors the real P5.09/P8.08 kind: one
  // composition (or optional profile video) in, a rendered video out.
  'render-layer': {
    inputs: { composition: 'composition' },
    optionalInputs: { video: 'video' },
    outputs: { video: 'video' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
  },
  // The composite entry mirrors the real P6.01 kind: one base video
  // plus the optional layer and matte sockets, heavy with the single
  // 4K decoder slot at 2048 MB.
  composite: {
    inputs: { video: 'video' },
    optionalInputs: {
      back: 'video',
      matte: 'matte',
      wall: 'video',
      occluder: 'matte',
      front: 'video',
      full: 'video',
    },
    outputs: { video: 'video' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
  },
  // The music entry mirrors the real P6.02 kind: it reads the music
  // source on its audio port and writes the prepared bed plus its
  // beat hits as a side branch feeding mix, never the picture chain.
  music: {
    inputs: { audio: 'audio' },
    outputs: { bed: 'audio', hits: 'json' },
    memoryMb: 2048,
    heavy: true,
  },
  sfx: {
    inputs: { video: 'video' },
    // The optional voice port mirrors the real kind (finding 2):
    // compiled plans wire the processed voice track here because
    // the picture chain carries no audio to mix effects onto.
    optionalInputs: { voice: 'audio' },
    outputs: { video: 'video' },
    memoryMb: 512,
  },
  // The mix and loudness entries mirror the real kinds' ports and
  // resources (audit #1, major 2; packages/nodes/src/mix.ts and
  // loudness.ts): mix takes the music bed on its own `bed` audio
  // port, loudness writes its report beside the video, and both are
  // heavy at 1024 MB, so a plan made now budgets the executor the
  // way the registered kinds will.
  mix: {
    inputs: { video: 'video', bed: 'audio' },
    outputs: { video: 'video' },
    memoryMb: 1024,
    heavy: true,
  },
  loudness: {
    inputs: { video: 'video' },
    outputs: { video: 'video', report: 'json' },
    memoryMb: 1024,
    heavy: true,
  },
  encode: {
    inputs: { video: 'video' },
    optionalInputs: { windows: 'json' },
    outputs: { video: 'video' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
  },
  // The story finish kinds carry their real ports (task P3.09): the
  // audio chain takes the picture plus the measured cut-plan timeline,
  // and the final encode takes the picture plus the captions node's
  // ASS asset.
  'audio-chain': {
    inputs: { video: 'video', timeline: 'timeline' },
    outputs: { video: 'video' },
    memoryMb: 1024,
    heavy: true,
  },
  'encode-final': {
    inputs: { video: 'video', captionsAss: 'captions' },
    outputs: { video: 'video' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
  },
  chapters: {
    inputs: { video: 'video' },
    outputs: { video: 'video', chapters: 'json' },
    memoryMb: 512,
  },
  thumbnail: {
    inputs: { video: 'video' },
    outputs: { thumbnail: 'image' },
    memoryMb: 1024,
    heavy: true,
    decodes4k: true,
  },
  'export-qa': {
    inputs: { video: 'video' },
    outputs: { report: 'report' },
    memoryMb: 512,
    heavy: true,
    decodes4k: true,
  },
  'cue-qa': {
    inputs: { report: 'report' },
    outputs: { report: 'report' },
    memoryMb: 512,
  },
  stills: {
    inputs: { report: 'report' },
    outputs: { image: 'image' },
    memoryMb: 1024,
  },
  'contact-sheet': {
    inputs: { image: 'image' },
    outputs: { image: 'image' },
    memoryMb: 512,
  },
  cover: {
    inputs: { image: 'image' },
    outputs: { image: 'image' },
    memoryMb: 512,
  },
  'review-pack': {
    inputs: { image: 'image' },
    outputs: { report: 'report' },
    memoryMb: 512,
  },
};

/** Kind names in architecture section 5 order, as declared graphs use them. */
const PLANNED_KIND_ORDER = Object.freeze([
  'ingest',
  'proxy',
  'transcribe',
  'align',
  'match-takes',
  'picks',
  'cut-plan',
  'cut-reel',
  'punch',
  'voice-clean',
  'voice-enhance',
  'tighten',
  'grade',
  'finish',
  'base',
  'matte',
  'head-track',
  'camera',
  'reframe',
  'captions',
  'overlay',
  'cues',
  'compose-layers',
  'render-layer',
  'composite',
  'music',
  'sfx',
  'mix',
  'loudness',
  'encode',
  'audio-chain',
  'encode-final',
  'chapters',
  'thumbnail',
  'export-qa',
  'cue-qa',
  'stills',
  'contact-sheet',
  'cover',
  'review-pack',
] as const);

/**
 * Returns the provisional port contract of one kind, or throws a plain
 * internal error: the table above is written against this same kind
 * list, so a miss is a bug in this file, never user input.
 *
 * @param kind - Section 5 kind name.
 * @returns The kind's port contract.
 */
function plannedPorts(kind: string): PlannedKindPorts {
  const ports = PLANNED_KIND_PORTS[kind];
  if (ports === undefined) {
    throw new Error(`internal error: no planned ports for kind "${kind}"`);
  }
  return ports;
}

/**
 * Builds one planned registry entry: a kind at version `0` whose
 * `execute` always refuses with `CR-E4401`, so the executor stops at the
 * first unimplemented node instead of fabricating output.
 *
 * @param kind - Section 5 kind name.
 * @param ports - Provisional port contract from {@link PLANNED_KIND_PORTS}.
 * @returns The typed planned kind.
 */
function plannedKind(
  kind: string,
  ports: PlannedKindPorts,
): NodeKind<Record<string, unknown>, Record<string, PortType>> {
  const resources: NodeKind<unknown, Record<string, PortType>>['resources'] = {
    memoryMb: ports.memoryMb,
    ...(ports.heavy === true ? { heavy: true } : {}),
    ...(ports.gpu === undefined ? {} : { gpu: ports.gpu }),
    ...(ports.decodes4k === true ? { decoders4k: 1 } : {}),
  };
  return {
    kind,
    version: '0',
    params: z.record(z.string(), z.unknown()),
    inputs: { ...ports.inputs },
    ...(ports.optionalInputs === undefined ? {} : { optionalInputs: { ...ports.optionalInputs } }),
    outputs: { ...ports.outputs },
    resources,
    deterministic: true,
    ...(ports.humanGate === true
      ? {
          humanGate: true,
          // The picks gate's file is the choices file its params name:
          // the executor stops only while it is missing and hashes it
          // into the gate's cache key once it appears.
          humanGateFile: (params: Record<string, unknown>): string | undefined =>
            typeof params.choicesPath === 'string' ? params.choicesPath : undefined,
        }
      : {}),
    execute: () => Promise.reject(plannedKindError(kind)),
  };
}

/**
 * External asset key of the dummy punch head track (task P3.09): the
 * punch kind always wires its `headTrack` json port, and compiled
 * plans declare this external asset for it. Run wiring supplies the
 * dummy file (a centre head track); shots anchor on the centre, so
 * the file is never read.
 */
export const HEAD_TRACK_ASSET_KEY = 'external:head-track';

/**
 * External asset key of one source's audio for transcription and
 * alignment (task P3.09): the bridge tools decode any media container
 * through ffmpeg themselves, so run wiring points this asset at the
 * source file. Declared per source id so multi-source edits keep
 * their per-source audio apart.
 *
 * @param sourceId - Footage source id, such as `A`.
 * @returns The external asset key for that source's audio.
 */
export function sourceAudioAssetKey(sourceId: string): string {
  return `external:audio:${sourceId}`;
}

/**
 * Hashes an external asset key into its declared content hash: compile
 * reads no files, so the declaration carries a stable stand-in hash
 * and run wiring substitutes the real file hash at execution.
 *
 * @param key - External asset key.
 * @returns A 64 character lowercase hex SHA-256.
 */
function externalAssetKeyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/**
 * Every architecture section 5 kind registered as `planned` (version
 * `0`): the compiler references kinds by name, and until each kind's own
 * task (P2 to P6) implements it, executing it stops the run with
 * `CR-E4401` naming the missing kind. Registration order is the section
 * 5 order, so `list()` output is stable across machines.
 */
export const plannedNodeKinds: readonly AnyNodeKind[] = PLANNED_KIND_ORDER.map((kind) =>
  plannedKind(kind, plannedPorts(kind)),
);

/** The registry every compiled plan is validated against. */
export const plannedRegistry: NodeKindRegistry = new NodeKindRegistry(plannedNodeKinds);

/**
 * Writes a key path from its segments in the style of `Location.keyPath`
 * (architecture section 4): dot separated keys with bracketed list
 * indexes, for example `format.fps`.
 *
 * @param segments - Object keys and list indexes from the root.
 * @returns The joined key path, empty for the document root.
 */
function joinKeyPath(segments: readonly PropertyKey[]): string {
  let keyPath = '';
  for (const segment of segments) {
    if (typeof segment === 'number') {
      keyPath += `[${String(segment)}]`;
    } else {
      keyPath += keyPath === '' ? String(segment) : `.${String(segment)}`;
    }
  }
  return keyPath;
}

/**
 * Guards the resolved preset at the compile boundary and returns it as a
 * {@link CompletePreset}: a preset another layer resolved is re-checked
 * here because a missing or invalid section is an edit-level problem the
 * user must see as one `CR-E4601` finding naming the section, not a
 * crash deep in a params builder (quality section 1 allows this
 * boundary check because the preset crosses into the compiler). The
 * creator check stays separate because the completeness schema leaves
 * `creator` optional for base presets while an edit compile needs it
 * (ruling LA-1).
 *
 * @param value - Resolved preset value to guard.
 * @returns The complete preset.
 * @throws {CutroomError} `CR-E4601` when the preset is incomplete or
 *   invalid, or carries no creator identity.
 */
function requireCompletePreset(value: unknown): CompletePreset {
  const parsed = CompletePresetSchema.safeParse(value);
  if (!parsed.success) {
    const keyPaths: string[] = [];
    for (const issue of parsed.error.issues) {
      if (issue.code === 'unrecognized_keys') {
        for (const key of issue.keys) {
          keyPaths.push(joinKeyPath([...issue.path, key]));
        }
      } else {
        keyPaths.push(joinKeyPath(issue.path));
      }
    }
    const uniqueKeyPaths = [...new Set(keyPaths)];
    const listed = uniqueKeyPaths.map((keyPath) => `"${keyPath}"`).join(', ');
    const firstKeyPath = uniqueKeyPaths[0];
    throw compileError(
      `Resolved preset is incomplete or invalid at ${listed}.`,
      'Resolve the preset from complete base and creator layers, or fix the layer that sets the reported key.',
      firstKeyPath === undefined || firstKeyPath === '' ? 'preset' : firstKeyPath,
      { keyPaths: uniqueKeyPaths },
    );
  }
  if (parsed.data.creator === undefined) {
    throw compileError(
      'Resolved preset has no creator identity.',
      'Set creator.id in the creator preset before compiling this edit.',
      'creator',
      {},
    );
  }
  return parsed.data;
}

/**
 * Derives the rational timeline rate from the preset `format.fps`.
 *
 * The NTSC aliases map to their exact constants first (29.97 to
 * 30000/1001, 23.976 to 24000/1001, 59.94 to 60000/1001), because the
 * general decimal reading would name a different rate over long
 * spans (at 2997/100, frame 30000 falls a frame early). Integer fps
 * keeps `fps/1`; any other hundredth or thousandth decimal reads
 * exactly in that unit. Anything else is a compile error at
 * `format.fps`; the completeness check has already proved `fps` is a
 * positive number, so only rates no rational below can name exactly
 * are rejected here.
 *
 * @param fps - Frame rate from the complete preset, in frames per second.
 * @returns The rational frame rate.
 * @throws {CutroomError} `CR-E4601` at `format.fps` when fps is unusable.
 */
export function rateFromFps(fps: number): Rate {
  const ntscAliases: readonly { thousandths: number; rate: Rate }[] = [
    { thousandths: 29_970, rate: RATE_29_97 },
    { thousandths: 23_976, rate: RATE_23_976 },
    { thousandths: 59_940, rate: RATE_59_94 },
  ];
  const roundedThousandths = Math.round(fps * 1000);
  if (Math.abs(fps * 1000 - roundedThousandths) <= 1e-6) {
    for (const alias of ntscAliases) {
      if (roundedThousandths === alias.thousandths) {
        return { num: alias.rate.num, den: alias.rate.den };
      }
    }
  }
  const hundredths = Math.round(fps * 100);
  if (hundredths > 0 && Math.abs(fps * 100 - hundredths) <= 1e-6) {
    return hundredths % 100 === 0
      ? { num: hundredths / 100, den: 1 }
      : { num: hundredths, den: 100 };
  }
  const thousandths = Math.round(fps * 1000);
  if (thousandths > 0 && Math.abs(fps * 1000 - thousandths) <= 1e-6) {
    return { num: thousandths, den: 1000 };
  }
  throw compileError(
    `Preset format.fps ${String(fps)} is not a whole, hundredth or thousandth frame rate.`,
    'Use a frame rate such as 30, 29.97 or 23.976 in format.fps.',
    'format.fps',
    { fps },
  );
}

/**
 * Resolves one edit path against the edit folder: absolute paths pass
 * through unchanged, relative paths join the edit directory, so a plan
 * never depends on the caller's working directory.
 *
 * @param editDir - Absolute folder holding `edit.yaml`.
 * @param path - Path as written in the edit.
 * @returns The resolved absolute path.
 */
function resolveEditPath(editDir: string, path: string): string {
  return isAbsolute(path) ? path : join(editDir, path);
}

/**
 * Declares the external asset key of one source: the SHA-256 of the
 * path as written in `edit.yaml`. The key only has to name the ingest
 * input inside one plan, and hashing the written path keeps compilation
 * free of filesystem reads while staying stable across machines that
 * check out the same edit.
 *
 * @param pathAsWritten - Source path exactly as the edit writes it.
 * @returns A 64 character lowercase hex SHA-256.
 */
export function sourceAssetKey(pathAsWritten: string): string {
  return createHash('sha256').update(pathAsWritten).digest('hex');
}

/**
 * Validates the edit sources and returns them keyed by id: an empty
 * list, a duplicate id, or a blank path would make every later node
 * ambiguous, so each is a compile error at its own key path.
 *
 * @param edit - Edit spec to read sources from.
 * @returns Sources by id, keyed in edit order.
 * @throws {CutroomError} `CR-E4601` at `sources`, `sources[i].id` or
 *   `sources[i].path`.
 */
function indexSources(edit: Edit): Map<string, { id: string; path: string }> {
  if (edit.sources.length === 0) {
    throw compileError(
      'Edit has no sources.',
      'Add at least one source with an id and a path to edit.yaml.',
      'sources',
      {},
    );
  }
  const byId = new Map<string, { id: string; path: string }>();
  edit.sources.forEach((source, index) => {
    if (source.id.trim() === '') {
      throw compileError(
        `Source ${String(index)} has an empty id.`,
        'Give every source a non-empty id.',
        `sources[${String(index)}].id`,
        { index },
      );
    }
    if (byId.has(source.id)) {
      throw compileError(
        `Source id "${source.id}" appears twice.`,
        'Give every source a unique id.',
        `sources[${String(index)}].id`,
        { source: source.id },
      );
    }
    if (source.path.trim() === '') {
      throw compileError(
        `Source "${source.id}" has an empty path.`,
        `Set the path of source "${source.id}" to its footage file.`,
        `sources[${String(index)}].path`,
        { source: source.id },
      );
    }
    byId.set(source.id, { id: source.id, path: source.path });
  });
  return byId;
}

/**
 * One compiled camera shot: a frame span boundary plus the layout and
 * zoom the edit asked for.
 */
interface CompiledShot {
  /** Converted start frame in source time (ceil of `at`). */
  startFrame: Frame;
  /** Camera layout id from the preset, when the shot changes it. */
  layout?: 'F' | 'S';
  /** Zoom ratio, when the shot changes it. */
  zoom?: number;
}

/**
 * One compiled segment in frame space: the source-frame span, the
 * segment's source-time skips in frames, and its camera shots.
 */
interface CompiledSegment {
  /** Segment id, as written in `edit.yaml`. */
  id: string;
  /** Footage source id this segment is cut from. */
  source: string;
  /** Converted start frame in source time (ceil of `in`). */
  startFrame: Frame;
  /** Converted end frame in source time (floor of `out`, exclusive). */
  endFrame: Frame;
  /** Skip at the segment start, in frames. */
  skipBeforeFrames: Frame;
  /** Skip at the segment end, in frames. */
  skipAfterFrames: Frame;
  /** Whether this is a setup segment, when the edit sets it. */
  setup?: boolean;
  /** Tempo multiplier of the segment, when the edit sets one. */
  atempo?: number;
  /** Expected span in frames, when the edit records one to proof against. */
  expectFrames?: { startFrame: Frame; endFrame: Frame };
  /** Camera shots in source-time order, converted once. */
  shots: CompiledShot[];
}

/**
 * Converts one segment's source-time span to frames once: `in` rounds
 * up (ceil) and `out` rounds down (floor), the caption rule of task
 * P1.02, so the compiled span never claims a frame the source seconds
 * did not cover. An empty compiled span is a compile error at `out`.
 * This function runs long because segment, shot and skip conversions
 * share the one rate and the one key-path wording, so splitting it
 * would repeat both.
 *
 * @param segment - One edit segment in source seconds.
 * @param rate - Timeline rate from the preset.
 * @param index - Segment position in `edit.yaml`, for key paths.
 * @returns The segment in frame space.
 * @throws {CutroomError} `CR-E4601` at the segment's `out` when the span
 *   compiles empty, or at `in`/`out` when seconds are invalid.
 */
function compileSegment(segment: Segment, rate: Rate, index: number): CompiledSegment {
  const keyPath = `segments[${String(index)}]`;
  let startFrame: Frame;
  let endFrame: Frame;
  try {
    startFrame = secondsToFrame(segment.in, rate, 'ceil');
    endFrame = secondsToFrame(segment.out, rate, 'floor');
  } catch (error) {
    if (error instanceof CutroomError) {
      throw compileError(
        `Segment "${segment.id}" has an invalid time: ${error.finding.message}`,
        'Set the segment in and out to source seconds, with out after in.',
        `${keyPath}.in`,
        { segment: segment.id },
      );
    }
    throw error;
  }
  if (endFrame <= startFrame) {
    throw compileError(
      `Segment "${segment.id}" has no frames: in ${String(segment.in)} s and out ${String(segment.out)} s compile to frames ${String(startFrame)} to ${String(endFrame)} at this rate.`,
      'Widen the segment so it spans at least one frame at the preset frame rate.',
      `${keyPath}.out`,
      { segment: segment.id, startFrame, endFrame },
    );
  }
  const shots = (segment.shots ?? []).map((shot, shotIndex) => {
    let shotFrame: Frame;
    try {
      shotFrame = secondsToFrame(shot.at, rate, 'ceil');
    } catch (error) {
      if (error instanceof CutroomError) {
        throw compileError(
          `Shot ${String(shotIndex)} of segment "${segment.id}" has an invalid time: ${error.finding.message}`,
          'Set the shot at to source seconds inside its segment.',
          `${keyPath}.shots[${String(shotIndex)}].at`,
          { segment: segment.id, shotIndex },
        );
      }
      throw error;
    }
    if (shotFrame < startFrame || shotFrame >= endFrame) {
      throw compileError(
        `Shot ${String(shotIndex)} of segment "${segment.id}" starts at ${String(shot.at)} s, outside the segment span.`,
        'Move the shot start inside its segment.',
        `${keyPath}.shots[${String(shotIndex)}].at`,
        { segment: segment.id, shotIndex },
      );
    }
    return {
      startFrame: shotFrame,
      ...(shot.layout === undefined ? {} : { layout: shot.layout }),
      ...(shot.zoom === undefined ? {} : { zoom: shot.zoom }),
    } satisfies CompiledShot;
  });
  // Declared shots must strictly increase in frame space (task P3.08
  // review, finding 4): an unsorted list, or two shot times that ceil
  // to the same frame, would make the story audio chain tile a
  // zero-length or negative span and only fail mid-run. Refuse here,
  // at the offending shot, so declaredAudioShots can trust the order.
  for (let shotIndex = 1; shotIndex < shots.length; shotIndex += 1) {
    const previousShot = shots[shotIndex - 1];
    const shot = shots[shotIndex];
    if (previousShot === undefined || shot === undefined) {
      continue;
    }
    if (shot.startFrame <= previousShot.startFrame) {
      throw compileError(
        `Shot ${String(shotIndex)} of segment "${segment.id}" does not start after the previous shot: shots must be listed in source-time order and compile to distinct frames.`,
        'List the segment shots in increasing time order, and space them at least one frame apart at the preset frame rate.',
        `${keyPath}.shots[${String(shotIndex)}].at`,
        {
          segment: segment.id,
          shotIndex,
          startFrame: shot.startFrame,
          previousStartFrame: previousShot.startFrame,
        },
      );
    }
  }
  return {
    id: segment.id,
    source: segment.source,
    startFrame,
    endFrame,
    skipBeforeFrames:
      segment.skip_before_s === undefined
        ? toFrame(0)
        : secondsToFrame(segment.skip_before_s, rate, 'nearest'),
    skipAfterFrames:
      segment.skip_after_s === undefined
        ? toFrame(0)
        : secondsToFrame(segment.skip_after_s, rate, 'nearest'),
    ...(segment.setup === undefined ? {} : { setup: segment.setup }),
    ...(segment.atempo === undefined ? {} : { atempo: segment.atempo }),
    ...(segment.expect === undefined
      ? {}
      : {
          expectFrames: {
            startFrame: secondsToFrame(segment.expect.in, rate, 'ceil'),
            endFrame: secondsToFrame(segment.expect.out, rate, 'floor'),
          },
        }),
    shots,
  };
}

/**
 * One cue or sound-effect anchor in frame space: a seconds anchor has
 * become a `frame` anchor, every other anchor kind passes through.
 */
interface CompiledAnchor {
  /** Spoken word the anchor lands on, for a word anchor. */
  word?: string;
  /** Segment id the anchor lands in or on, for word and segment anchors. */
  segment?: string;
  /** Zero-based occurrence of a repeated word, for a word anchor. */
  occurrence?: number;
  /** Whether a segment anchor means the segment end. */
  segmentEnd?: boolean;
  /** Absolute timeline frame, for a frame or converted seconds anchor. */
  frame?: number;
  /** Named marker the anchor lands on, for a marker anchor. */
  marker?: string;
}

/**
 * Converts one anchor's seconds (when it carries any) to a frame once,
 * so no node param keeps a seconds time (constitution C3).
 *
 * @param at - Anchor as written in the edit.
 * @param rate - Timeline rate from the preset.
 * @returns The anchor in frame space.
 */
function compileAnchor(at: CueAt, rate: Rate): CompiledAnchor {
  const compiled: CompiledAnchor = {
    ...(at.word === undefined ? {} : { word: at.word }),
    ...(at.segment === undefined ? {} : { segment: at.segment }),
    ...(at.occurrence === undefined ? {} : { occurrence: at.occurrence }),
    ...(at.segmentEnd === undefined ? {} : { segmentEnd: at.segmentEnd }),
    ...(at.marker === undefined ? {} : { marker: at.marker }),
  };
  if (at.frame !== undefined) {
    compiled.frame = at.frame;
  } else if (at.seconds !== undefined) {
    compiled.frame = secondsToFrame(at.seconds, rate, 'nearest');
  }
  return compiled;
}

/**
 * Validates one anchor the compiler must honour: a segment anchor (or a
 * word anchor, which names its segment too) naming an unknown segment,
 * and a marker anchor naming an unknown marker, are compile errors at
 * their own key paths. Frame and seconds anchors need no lookup.
 *
 * @param at - Anchor to validate.
 * @param keyPathPrefix - Key path of the anchor, for example `cues[0].at`.
 * @param segmentIds - Segment ids the edit declares.
 * @param markerNames - Marker names the edit declares.
 * @throws {CutroomError} `CR-E4601` at `${keyPathPrefix}.segment` or
 *   `${keyPathPrefix}.marker`.
 */
function validateAnchor(
  at: CueAt,
  keyPathPrefix: string,
  segmentIds: ReadonlySet<string>,
  markerNames: ReadonlySet<string>,
): void {
  if (at.segment !== undefined && !segmentIds.has(at.segment)) {
    throw compileError(
      `Anchor names unknown segment "${at.segment}".`,
      'Anchor to a segment id from the edit segments list.',
      `${keyPathPrefix}.segment`,
      { segment: at.segment },
    );
  }
  if (at.marker !== undefined && !markerNames.has(at.marker)) {
    throw compileError(
      `Anchor names unknown marker "${at.marker}".`,
      'Anchor to a marker name from the edit markers list, or add the marker.',
      `${keyPathPrefix}.marker`,
      { marker: at.marker },
    );
  }
}

/**
 * Validates every cue and sound-effect anchor of an edit.
 *
 * @param edit - Edit spec to validate.
 * @param segmentIds - Segment ids the edit declares.
 * @throws {CutroomError} `CR-E4601` at the offending anchor's key path.
 */
function validateAnchors(edit: Edit, segmentIds: ReadonlySet<string>): void {
  const markerNames = new Set((edit.markers ?? []).map((marker) => marker.name));
  (edit.cues ?? []).forEach((cue, cueIndex) => {
    // A disabled cue renders nothing, so its anchor is not validated:
    // toggling a cue off must not keep a stale anchor failing the compile.
    if (cue.enabled === false) {
      return;
    }
    validateAnchor(cue.at, `cues[${String(cueIndex)}].at`, segmentIds, markerNames);
  });
  (edit.sound?.sfx ?? []).forEach((effect, effectIndex) => {
    validateAnchor(effect.at, `sound.sfx[${String(effectIndex)}].at`, segmentIds, markerNames);
  });
}

/**
 * Converts one preset duration pair `[min, max]` seconds to frames once
 * at the timeline rate (nearest, ties to even), so node params carry
 * frames and never seconds (constitution C3).
 *
 * @param pair - `[min, max]` seconds from the preset.
 * @param rate - Timeline rate.
 * @returns The pair in frames as plain numbers.
 */
function durationPairToFrames(
  pair: readonly [number, number],
  rate: Rate,
): { minFrames: number; maxFrames: number } {
  return {
    minFrames: secondsToFrame(pair[0], rate, 'nearest'),
    maxFrames: secondsToFrame(pair[1], rate, 'nearest'),
  };
}

/**
 * Converts one preset duration in seconds to frames once at the
 * timeline rate (nearest, ties to even).
 *
 * @param seconds - Duration in seconds from the preset.
 * @param rate - Timeline rate.
 * @returns The duration in frames as a plain number.
 */
function durationToFrames(seconds: number, rate: Rate): number {
  return secondsToFrame(seconds, rate, 'nearest');
}

/**
 * Validates the declared per-shot spans of a story (task P3.08
 * review, finding 3): the timeline is the concatenation of the
 * declared segment spans (skips trimmed), and each declared camera
 * shot inside a segment starts a new span, so every shot of the
 * edit must be able to hold the per-shot fade in and fade out. The
 * audio spans themselves are not emitted (task P3.08 fix round):
 * measured cut-plan edges supersede declared boundaries at run
 * time, and the audio-chain node recomputes spans from the measured
 * timeline (its `declaredShots` blueprint below). The declared
 * tiling survives as the compile-time fade-fit proof, mirroring
 * the node's refusal before any upstream work runs, and (task
 * P3.09) as the punch node's shot spans with their declared zooms.
 * Shots at or
 * outside a trimmed segment edge collapse into that segment's span
 * for the same reason.
 *
 * @param compiledSegments - Segments already converted to frames.
 *   Their shots are strictly increasing by construction:
 *   `compileSegment` refuses unsorted or same-frame shots (task P3.08
 *   review, finding 4), so the boundaries below always tile.
 * @param rate - Timeline rate, for the fade-fit check below.
 * @returns Shot spans tiling the declared timeline from frame 0.
 * @throws {CutroomError} `CR-E4601` at `segments[i]` when a segment's
 *   skips trim it to nothing, and at the boundary that starts a span
 *   (`segments[i]` or `segments[i].shots[j].at`) when the span cannot
 *   hold both per-shot fades, mirroring the node's `resolveShots`
 *   refusal at compile time instead of after the upstream work
 *   (task P3.08 review, finding 5).
 */
function declaredAudioShots(
  compiledSegments: readonly CompiledSegment[],
  rate: Rate,
): { startFrame: number; endFrame: number; zoom?: number }[] {
  const shots: { startFrame: number; endFrame: number; zoom?: number }[] = [];
  let timelineFrame = 0;
  compiledSegments.forEach((segment, segmentIndex) => {
    const effectiveStartFrame = segment.startFrame + segment.skipBeforeFrames;
    const effectiveEndFrame = segment.endFrame - segment.skipAfterFrames;
    if (effectiveEndFrame <= effectiveStartFrame) {
      throw compileError(
        `Segment "${segment.id}" trims to no frames once its skips are applied.`,
        'Reduce the segment skip_before_s or skip_after_s so the segment keeps at least one frame.',
        `segments[${String(segmentIndex)}]`,
        { segment: segment.id },
      );
    }
    // Each boundary carries the key path of the edit value that starts
    // the following span, so a fade-fit refusal names the shot to fix,
    // plus that shot's zoom (task P3.09): the same tiling feeds the
    // punch params, whose spans carry the declared per-shot zoom. A
    // shot starting exactly at the trimmed segment head zooms the
    // segment's first span.
    const headShot = segment.shots.find((shot) => shot.startFrame === effectiveStartFrame);
    const boundaries: { frame: number; keyPath: string; zoom?: number }[] = [
      {
        frame: effectiveStartFrame,
        keyPath: `segments[${String(segmentIndex)}]`,
        ...(headShot?.zoom === undefined ? {} : { zoom: headShot.zoom }),
      },
    ];
    segment.shots.forEach((shot, shotIndex) => {
      if (shot.startFrame > effectiveStartFrame && shot.startFrame < effectiveEndFrame) {
        boundaries.push({
          frame: shot.startFrame,
          keyPath: `segments[${String(segmentIndex)}].shots[${String(shotIndex)}].at`,
          ...(shot.zoom === undefined ? {} : { zoom: shot.zoom }),
        });
      }
    });
    boundaries.push({
      frame: effectiveEndFrame,
      keyPath: `segments[${String(segmentIndex)}].out`,
    });
    for (let boundaryIndex = 0; boundaryIndex + 1 < boundaries.length; boundaryIndex += 1) {
      const startBoundary = boundaries[boundaryIndex] ?? {
        frame: effectiveStartFrame,
        keyPath: `segments[${String(segmentIndex)}]`,
      };
      const endBoundary = boundaries[boundaryIndex + 1] ?? {
        frame: effectiveEndFrame,
        keyPath: `segments[${String(segmentIndex)}].out`,
      };
      const spanStartFrame = startBoundary.frame - effectiveStartFrame;
      const spanEndFrame = endBoundary.frame - effectiveStartFrame;
      // The node refuses a shot shorter than its two fades combined
      // (the fades would overlap on the same audio); refuse here at
      // the span's starting key path for the same reason.
      const spanSeconds = frameToSeconds(toFrame(spanEndFrame - spanStartFrame), rate);
      if (STORY_SHOT_FADE_IN_SECONDS + STORY_SHOT_FADE_OUT_SECONDS > spanSeconds) {
        throw compileError(
          `Shot span of ${String(spanEndFrame - spanStartFrame)} frames (${String(spanSeconds)} s) in segment "${segment.id}" cannot hold the ${String(STORY_SHOT_FADE_IN_SECONDS)} s fade in and ${String(STORY_SHOT_FADE_OUT_SECONDS)} s fade out.`,
          'Lengthen the shot, or remove the shot boundary that starts this span.',
          startBoundary.keyPath,
          {
            segment: segment.id,
            startFrame: startBoundary.frame,
            endFrame: endBoundary.frame,
            shotSeconds: spanSeconds,
            fadeInSeconds: STORY_SHOT_FADE_IN_SECONDS,
            fadeOutSeconds: STORY_SHOT_FADE_OUT_SECONDS,
          },
        );
      }
      shots.push({
        startFrame: timelineFrame + spanStartFrame,
        endFrame: timelineFrame + spanEndFrame,
        ...(startBoundary.zoom === undefined ? {} : { zoom: startBoundary.zoom }),
      });
    }
    timelineFrame += effectiveEndFrame - effectiveStartFrame;
  });
  return shots;
}

/**
 * Builds the declared camera-shot blueprint the story audio chain
 * carries into the node (task P3.08 fix round, finding 3): every
 * declared shot as its segment id plus its SOURCE start frame, in
 * edit order. The node maps each blueprint entry onto the measured
 * cut-plan timeline, so measured edges - not this declared list -
 * decide the timeline spans it fades.
 *
 * @param compiledSegments - Segments already converted to frames.
 * @returns Blueprint entries in declared order.
 */
function declaredShotBlueprint(
  compiledSegments: readonly CompiledSegment[],
): { segmentId: string; startFrame: number }[] {
  return compiledSegments.flatMap((segment) =>
    segment.shots.map((shot) => ({
      segmentId: segment.id,
      startFrame: shot.startFrame,
    })),
  );
}

/**
 * Builds the declared camera-shot blueprint the punch node carries
 * (fix round, finding 6): every declared shot as its segment id, its
 * SOURCE start frame and its zoom. The node maps each blueprint entry
 * onto the measured cut-plan timeline, so measured segment edges, not
 * this declared list, decide the spans it punches; the declared
 * tiling would refuse `CR-E3003` against the cut input's measured
 * last frame on real footage.
 *
 * @param compiledSegments - Segments already converted to frames.
 * @returns Blueprint entries in declared order, zoom defaulted to 1.
 */
function declaredPunchBlueprint(
  compiledSegments: readonly CompiledSegment[],
): { segmentId: string; startFrame: number; zoom: number }[] {
  // A segment that declares no shots is one plain shot at zoom 1 from
  // its start, so a reel without punch-ins still compiles a blueprint
  // the punch kind accepts (it refuses an empty one).
  return compiledSegments.flatMap((segment) =>
    segment.shots.length === 0
      ? [{ segmentId: segment.id, startFrame: segment.startFrame, zoom: 1 }]
      : segment.shots.map((shot) => ({
          segmentId: segment.id,
          startFrame: shot.startFrame,
          zoom: shot.zoom ?? 1,
        })),
  );
}

/**
 * Everything a node params builder reads.
 */
interface NodeParamsContext {
  /** Edit spec being compiled. */
  edit: Edit;
  /** Complete resolved preset. */
  preset: CompletePreset;
  /** Timeline rate derived from the preset. */
  rate: Rate;
  /** Folder paths in the edit resolve against. */
  editDir: string;
  /** Segments already converted to frames. */
  compiledSegments: CompiledSegment[];
  /** Footage source id, for a per-source node. */
  sourceId?: string;
  /** Resolved absolute source path, for a per-source node. */
  resolvedSourcePath?: string;
  /** Resolved absolute source path per source id, for segment params. */
  sourcePathsById: ReadonlyMap<string, string>;
  /** Caption fonts folder from run wiring, for a libass final encode. */
  fontsDir?: string;
  /** Sorted font-content manifest of `fontsDir`, for the encode cache key. */
  fontsManifest?: Readonly<Record<string, string>>;
  /** Render profile chosen by the caller, for the `encode` params. */
  renderProfile?: 'draft' | 'final';
  /** Absolute workspace folder, when known, for block and sound paths. */
  workspaceDir?: string;
  /** Workspace-relative blocks folder from the workspace paths. */
  workspaceBlocksPath?: string;
  /** Absolute built-in blocks folder, when known, for compose-layers. */
  builtinBlocksDir?: string;
  /** Loaded block manifests for the cues params, from {@link CompileOptions}. */
  blockManifests?: readonly unknown[];
  /**
   * Per-key-path preset layer origins from the resolved preset, so a
   * value a creator or edit layer set can be told apart from the same
   * value the base preset carries (fix round, findings 3 and 7).
   */
  presetOrigin: Readonly<Record<string, string>>;
}

/**
 * Tests whether one preset key path was set by a layer beyond the base
 * preset: the base layers are named `base` or `base/<kind>`, while a
 * creator preset layer carries the preset name and edit overrides carry
 * `edit`. A value the base preset itself carries is the v0 expectation a
 * warning covers; a value set beyond the base is an explicit request the
 * compiler must honour or refuse (fix round, findings 3 and 7).
 *
 * @param presetOrigin - Per-key-path layer origins of the resolved preset.
 * @param keyPath - Key path to test, such as `camera.anchor`.
 * @returns True when a non-base layer set the key path.
 */
function originBeyondBase(
  presetOrigin: Readonly<Record<string, string>>,
  keyPath: string,
): boolean {
  const origin = presetOrigin[keyPath];
  return origin !== undefined && origin !== 'base' && !origin.startsWith('base/');
}

/**
 * Reads one numeric engine parameter from a preset `nodes.<kind>` record,
 * under any of its accepted spellings (the node params use camelCase, a
 * preset layer may write snake_case). A value that is not a finite number
 * reads as unset, so the node params take their schema defaults instead
 * of carrying preset text into a strict integer param.
 *
 * @param entry - The preset `nodes.<kind>` record, possibly empty.
 * @param keys - Spellings to try, in preference order.
 * @returns The first numeric value found, or undefined.
 */
function nodeEngineNumberParam(
  entry: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value: unknown = entry[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

/**
 * Rounds a pixel count to the nearest even number, at least 2:
 * yuv420p pictures need even sides. Mirrors the same rounding in
 * `resolveRenderProfile` (`packages/render/src/profile.ts`); keep in
 * step with it.
 *
 * @param pixels - Pixel count to round.
 * @returns The nearest even pixel count.
 */
function roundToEvenPixels(pixels: number): number {
  return Math.max(2, Math.round(pixels / 2) * 2);
}

/**
 * Resolves the `encode` node params of one render profile (task
 * P8.08, audit #5b M4), matching `EncodeParamsSchema` in
 * `packages/nodes/src/encode.ts`: a draft scales the preset format
 * down to the preset draft height (720 px when unset, never up),
 * a final keeps the preset size, and each profile takes its x264
 * encode preset from the preset `render` section or the profile
 * default. This mirrors `resolveRenderProfile(profile, format,
 * preset.render)` in `packages/render/src/profile.ts` because core
 * cannot import that package (render depends on core).
 *
 * @param profile - Render profile chosen by the caller.
 * @param format - Preset format size in pixels.
 * @param renderPreset - Preset `render` section, when set.
 * @returns Params the `encode` node schema accepts unchanged.
 */
function resolveProfileEncodeParams(
  profile: 'draft' | 'final',
  format: { width: number; height: number },
  renderPreset: CompletePreset['render'],
): { profile: 'draft' | 'final'; width: number; height: number; encodePreset: string } {
  if (profile === 'draft') {
    const draftHeightPx = renderPreset?.draft?.height ?? RENDER_DRAFT_HEIGHT_PX;
    const size =
      format.height <= draftHeightPx
        ? { width: format.width, height: format.height }
        : {
            width: roundToEvenPixels(format.width * (draftHeightPx / format.height)),
            height: roundToEvenPixels(format.height * (draftHeightPx / format.height)),
          };
    return {
      profile,
      width: size.width,
      height: size.height,
      encodePreset: renderPreset?.draft?.encode ?? RENDER_DRAFT_DEFAULT_ENCODE_PRESET,
    };
  }
  return {
    profile,
    width: format.width,
    height: format.height,
    encodePreset: renderPreset?.final?.encode ?? RENDER_FINAL_DEFAULT_ENCODE_PRESET,
  };
}

/**
 * Builds the params of one node from the edit and the resolved preset:
 * every preset value the kind needs, in frame space where it is a time,
 * and every edit path resolved against the edit folder. Params are
 * plain JSON data, ready for canonical cache keys. This switch runs
 * long because each planned kind declares its v0 params in exactly one
 * place here, next to the port table that wires it.
 *
 * @param kind - Node kind.
 * @param context - Everything a params builder reads.
 * @returns The node's params.
 */
/**
 * Computes the declared timeline length in frames from the compiled
 * segments: each segment's declared span after its head and tail skips.
 * The music build needs the target reel duration so the bed loops whole
 * bars to the timeline instead of stopping at its picked section, and
 * the matte range needs a nonzero end frame at compile time before the
 * measured edges exist.
 *
 * @param compiledSegments - Segments already converted to frames.
 * @returns Total declared timeline frames, at least one.
 */
function compiledTimelineFrames(compiledSegments: readonly CompiledSegment[]): number {
  let frames = 0;
  for (const segment of compiledSegments) {
    const span =
      segment.endFrame - segment.startFrame - segment.skipBeforeFrames - segment.skipAfterFrames;
    frames += Math.max(0, span);
  }
  return Math.max(1, frames);
}

/**
 * Refuses a music bed section whose end is not after its start at
 * compile time (task P6.09 fix round, finding 4): the edit schema
 * accepts any seconds pair, and the music node schema would reject the
 * inverted range only after all upstream work. The error carries the
 * `sound.bed.section` key path so lint and run point at the edit line.
 *
 * @param edit - Edit spec being compiled.
 * @throws {CutroomError} `CR-E4601` at `sound.bed.section` when the
 *   section is zero-length or reversed.
 */
function validateBedSection(edit: Edit): void {
  const section = edit.sound?.bed?.section;
  if (section === undefined) {
    return;
  }
  if (section[1] <= section[0]) {
    throw compileError(
      `Music bed section [${String(section[0])}, ${String(section[1])}] must end after it starts.`,
      'Set sound.bed.section to a [from, to] pair in seconds with the second value larger than the first.',
      'sound.bed.section',
      { section, reason: 'bed-section-inverted' },
    );
  }
}

function nodeParams(kind: string, context: NodeParamsContext): Record<string, unknown> {
  const { edit, preset, rate, editDir, compiledSegments, sourcePathsById } = context;
  const {
    cut,
    transcribe,
    sound,
    matte,
    captions,
    graphics,
    review,
    grade,
    camera,
    format,
    render,
  } = preset;
  const master = sound.master;
  const bed = sound.bed;
  const firstSourceId = edit.sources[0]?.id ?? '';
  const firstSourcePath = edit.sources[0]?.path ?? '';
  const totalTimelineFrames = compiledTimelineFrames(compiledSegments);
  const timelineSeconds = frameToSeconds(toFrame(totalTimelineFrames), rate);
  const workspaceBlocksDir =
    context.workspaceDir === undefined || context.workspaceBlocksPath === undefined
      ? undefined
      : join(context.workspaceDir, context.workspaceBlocksPath);
  const sfxLibraryDir =
    context.workspaceDir === undefined ? 'sound/sfx' : join(context.workspaceDir, 'sound', 'sfx');
  const timelineSegmentSpans: { id: string; startFrame: number; endFrame: number }[] = [];
  let spanCursor = 0;
  for (const segment of compiledSegments) {
    const span =
      segment.endFrame - segment.startFrame - segment.skipBeforeFrames - segment.skipAfterFrames;
    const frames = Math.max(1, span);
    timelineSegmentSpans.push({
      id: segment.id,
      startFrame: spanCursor,
      endFrame: spanCursor + frames,
    });
    spanCursor += frames;
  }

  const segmentParams = compiledSegments.map((segment) => ({
    id: segment.id,
    source: segment.source,
    // Resolved per-segment source file (task P3.08 review, finding
    // 4): cut-plan measures each segment's own file instead of
    // falling back to one video input for every source.
    sourcePath: sourcePathsById.get(segment.source) ?? '',
    startFrame: segment.startFrame,
    endFrame: segment.endFrame,
    skipBeforeFrames: segment.skipBeforeFrames,
    skipAfterFrames: segment.skipAfterFrames,
    ...(segment.setup === undefined ? {} : { setup: segment.setup }),
    ...(segment.atempo === undefined ? {} : { atempo: segment.atempo }),
    ...(segment.expectFrames === undefined ? {} : { expectFrames: segment.expectFrames }),
    shots: segment.shots.map((shot) => ({
      startFrame: shot.startFrame,
      ...(shot.layout === undefined ? {} : { layout: shot.layout }),
      ...(shot.zoom === undefined ? {} : { zoom: shot.zoom }),
    })),
  }));
  const rateParam = { num: rate.num, den: rate.den };

  switch (kind) {
    case 'ingest':
      return {
        sourceId: context.sourceId ?? '',
        path: context.resolvedSourcePath ?? '',
        rate: rateParam,
      };
    case 'transcribe':
      // Only the keys the transcribe kind's strict params accept: the
      // preset's `align` switch shapes the graph (declaredShape), and
      // the script reaches match-takes, so neither belongs here. The
      // P3 gate's story run (RW-7) failed CR-E4307 on these extras.
      return {
        engine: transcribe.engine,
        ...(transcribe.model === undefined ? {} : { model: transcribe.model }),
      };
    case 'align':
      // The align kind's strict params take no timeline rate (the P3
      // gate's story run failed CR-E4307 on it); defaults apply.
      return {};
    case 'match-takes': {
      // Real match-takes params (task P6.09 fix round, finding 1): the
      // node refuses to write takes.yaml without the presentation
      // fields, so they are derived from the edit itself (title, a
      // filename-safe draft key, the first source and the script path).
      // Picks resolves the proxy relative to reelRoot, so the source
      // path stays edit-relative.
      const titleKey =
        edit.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'edit';
      return {
        ...(edit.script === undefined ? {} : { scriptPath: resolveEditPath(editDir, edit.script) }),
        takes: edit.takes === undefined ? { from: 'auto' } : { from: edit.takes.from },
        title: edit.title,
        key: titleKey,
        source: firstSourcePath,
        proxy: firstSourcePath,
        transcript: edit.script ?? firstSourcePath,
      };
    }
    case 'picks':
      return {
        choicesPath:
          edit.choices === undefined
            ? resolveEditPath(editDir, 'edit/choices.json')
            : resolveEditPath(editDir, edit.choices),
        // The takes asset reaches the gate from the executor's
        // work/cache layout, so the reel the document's proxy
        // resolves against is passed explicitly (the folder the
        // edit's relative paths already resolve against).
        reelRoot: editDir,
      };
    case 'cut-plan':
      return {
        rate: rateParam,
        segments: segmentParams,
        cut: {
          gap: durationPairToFrames(cut.gap_s, rate),
          chapterGap: durationPairToFrames(cut.chapter_gap_s, rate),
          // Handles and the silence minimum travel in seconds,
          // unchanged from the preset (Codex review finding 3): the
          // planner subtracts handles before its final floor/ceil and
          // the minimum is the `silencedetect` threshold itself, so
          // quantizing either here would move measured edges.
          handleInSeconds: cut.handle_in_s,
          handleOutSeconds: cut.handle_out_s,
          silenceDb: cut.silence_db,
          silenceMinSeconds: cut.silence_min_s,
          joinFadeFrames: durationToFrames(cut.join_fade_s, rate),
          setupAtempo: cut.setup_atempo,
        },
      };
    case 'cut-reel':
      return { rate: rateParam, segments: segmentParams.map((segment) => segment.id) };
    case 'punch':
      // Real punch params (fix round, finding 6): the declared
      // camera-shot blueprint (segment, source start, zoom) plus the
      // preset output size. The node derives timeline shots from the
      // measured cut-plan timeline wired to its `timeline` input, so
      // measured edges supersede this blueprint exactly as they do
      // for audio-chain. The declared tiling still runs as a proof
      // (segments trimming to nothing refuse here at compile time).
      // Anchors stay centre: the edit schema carries no per-shot
      // anchor, and the preset `camera.anchor` head path needs a head
      // track no node produces yet. A camera anchor or layout set
      // beyond the base preset is an explicit request this compiler
      // cannot honour yet, so it refuses here instead of silently
      // centre-framing (fix round, finding 7); the base preset's own
      // anchor compiles and `run` warns CR-W4309 under it.
      const layoutsRequestedBeyondBase = Object.keys(context.presetOrigin).some(
        (keyPath) =>
          (keyPath === 'camera.layouts' || keyPath.startsWith('camera.layouts.')) &&
          originBeyondBase(context.presetOrigin, keyPath),
      );
      if (camera.anchor !== 'centre' && originBeyondBase(context.presetOrigin, 'camera.anchor')) {
        throw compileError(
          `Camera anchor "${camera.anchor}" is set in the preset, but compiled punch anchors on the centre until the head-track work lands.`,
          'Set camera.anchor to centre in the preset, or remove the anchor so the base default applies.',
          'camera.anchor',
          { anchor: camera.anchor, reason: 'camera-anchor-not-centre' },
        );
      }
      if (Object.keys(camera.layouts).length > 0 && layoutsRequestedBeyondBase) {
        throw compileError(
          'Camera layouts are set in the preset, but compiled punch ignores layouts until the camera work lands.',
          'Clear camera.layouts in the preset, or remove the layouts so the base defaults apply.',
          'camera.layouts',
          { layouts: Object.keys(camera.layouts), reason: 'camera-layouts-unsupported' },
        );
      }
      declaredAudioShots(compiledSegments, rate);
      return {
        rate: rateParam,
        outputWidth: format.width,
        outputHeight: format.height,
        pixelFormat: 'yuv420p',
        declaredShots: declaredPunchBlueprint(compiledSegments),
      };
    case 'voice-clean':
      // The real voice-clean node's strict params carry only its loudnorm
      // switch; the preset clean engine is resolved into the node's
      // existing implementation, so no unknown `engine` key reaches it.
      return { loudnorm: false };
    case 'voice-enhance': {
      // Enhancement is off unless the preset names its engine (task
      // P8.11): declaredShape only plans this node when `preset.nodes`
      // carries an engine for it, so a miss here is an internal bug.
      const enhanceChoice = preset.nodes?.['voice-enhance'];
      if (enhanceChoice?.engine === undefined) {
        throw new Error('internal error: voice-enhance planned without a preset engine');
      }
      // The node's strict params take only the ClearVoice model (audit
      // #1, major 1), so the engine maps to its model here and every
      // preset choice the node cannot honour refuses instead of being
      // dropped or failing CR-E4307 at run time.
      const model = VOICE_ENHANCE_ENGINE_MODELS[enhanceChoice.engine];
      if (model === undefined) {
        throw compileError(
          `Voice-enhance engine "${enhanceChoice.engine}" has no model the voice-enhance node can run.`,
          `Set nodes.voice-enhance.engine in the preset to one of: ${Object.keys(VOICE_ENHANCE_ENGINE_MODELS).join(', ')}.`,
          'nodes.voice-enhance.engine',
          { engine: enhanceChoice.engine, reason: 'voice-enhance-engine-unknown' },
        );
      }
      if (enhanceChoice.device !== undefined && !VOICE_ENHANCE_DEVICES.has(enhanceChoice.device)) {
        throw compileError(
          `Voice-enhance device "${enhanceChoice.device}" is set in the preset, but the voice-enhance node runs on the GPU only.`,
          'Set nodes.voice-enhance.device to auto or cuda in the preset, or remove it.',
          'nodes.voice-enhance.device',
          { device: enhanceChoice.device, reason: 'voice-enhance-device-unsupported' },
        );
      }
      const unsupportedKeys = Object.keys(enhanceChoice).filter(
        (key) => key !== 'engine' && key !== 'device',
      );
      if (unsupportedKeys.length > 0) {
        throw compileError(
          `Voice-enhance engine parameters ${unsupportedKeys.join(', ')} are set in the preset, but the voice-enhance node takes none.`,
          'Remove these keys from nodes.voice-enhance in the preset; only engine and device apply.',
          `nodes.voice-enhance.${unsupportedKeys[0] ?? ''}`,
          { keys: unsupportedKeys, reason: 'voice-enhance-params-unsupported' },
        );
      }
      return { model };
    }
    case 'tighten':
      // Real tighten params (task P6.09 fix round, finding 1): preset
      // gap ranges, chapter gaps, setup tempo, join fade, silence
      // threshold, per-segment blueprint extras and source-second
      // markers, so the tighten node shrinks real speech spans instead
      // of falling back to its schema defaults.
      return {
        rate: rateParam,
        gapFrames: durationPairToFrames(cut.gap_s, rate),
        chapterGapFrames: durationPairToFrames(cut.chapter_gap_s, rate),
        setupAtempo: cut.setup_atempo,
        joinFadeSeconds: cut.join_fade_s,
        silenceDb: cut.silence_db,
        silenceMinSeconds: cut.silence_min_s,
        segments: compiledSegments.map((segment) => ({
          id: segment.id,
          ...(segment.setup === undefined ? {} : { setup: segment.setup }),
          ...(segment.atempo === undefined ? {} : { atempo: segment.atempo }),
          shots: segment.shots.map((shot) => ({
            startFrame: shot.startFrame,
            ...(shot.layout === undefined ? {} : { layout: shot.layout }),
            ...(shot.zoom === undefined ? {} : { zoom: shot.zoom }),
          })),
        })),
        markers: (edit.markers ?? []).map((marker) => ({
          name: marker.name,
          atSeconds: marker.at,
        })),
      };
    case 'grade': {
      // Pass through only the numeric look keys the resolved preset
      // actually sets: an absent key must keep the grade node's own
      // default (neutral look, default skin range) instead of
      // arriving as an explicit undefined the node schema would
      // reject, and a set key reaches the node unchanged.
      //
      // A preset may set only one skin bound; the other side inherits
      // the grade node's default range (0.15 to 0.75, mirrored in
      // packages/nodes/src/grade.ts). A lone bound past the opposite
      // default passes the preset refine (which only compares two
      // bounds the preset itself set) and would fail late against
      // the node schema, so the effective range is checked here,
      // where compile errors belong.
      const effectiveSkinLumaMin = grade.skin_luma_min ?? 0.15;
      const effectiveSkinLumaMax = grade.skin_luma_max ?? 0.75;
      if (effectiveSkinLumaMin > effectiveSkinLumaMax) {
        const loneBoundIsMin =
          grade.skin_luma_min !== undefined && grade.skin_luma_max === undefined;
        throw compileError(
          `Preset grade skin range ${String(effectiveSkinLumaMin)} to ${String(effectiveSkinLumaMax)} is inverted against the grade node defaults.`,
          loneBoundIsMin
            ? 'Set grade.skin_luma_min at or below 0.75, or set grade.skin_luma_max above it, in the preset.'
            : 'Set grade.skin_luma_max at or above 0.15, or set grade.skin_luma_min below it, in the preset.',
          loneBoundIsMin ? 'grade.skin_luma_min' : 'grade.skin_luma_max',
          { skinLumaMin: effectiveSkinLumaMin, skinLumaMax: effectiveSkinLumaMax },
        );
      }
      return {
        input: grade.input,
        // A relative preset lut resolves against the edit folder,
        // like sources, script and choices: CompileOptions carries
        // no preset file location, and a verbatim relative path
        // would be read against the bridge process cwd instead.
        lut: grade.lut === null ? null : resolveEditPath(editDir, grade.lut),
        look: grade.look,
        skinCheck: grade.skin_check,
        ...(grade.saturation === undefined ? {} : { saturation: grade.saturation }),
        ...(grade.s_curve_gain === undefined ? {} : { sCurveGain: grade.s_curve_gain }),
        ...(grade.warm_skin === undefined ? {} : { warmSkin: grade.warm_skin }),
        ...(grade.exposure_stops === undefined ? {} : { exposureStops: grade.exposure_stops }),
        ...(grade.denoise === undefined ? {} : { denoise: grade.denoise }),
        ...(grade.skin_luma_min === undefined ? {} : { skinLumaMin: grade.skin_luma_min }),
        ...(grade.skin_luma_max === undefined ? {} : { skinLumaMax: grade.skin_luma_max }),
        ...(grade.skin_region === undefined ? {} : { skinRegion: grade.skin_region }),
      };
    }
    case 'finish': {
      // Pass through only the look.finish keys the resolved preset
      // sets (snake_case preset keys to the node's camelCase params),
      // exactly as for grade: an absent key keeps the finish node's
      // own default (that treatment off), and declaredShape plans this
      // node only when at least one key is set.
      const finish = preset.look?.finish ?? {};
      return {
        ...(finish.grain_strength === undefined ? {} : { grainStrength: finish.grain_strength }),
        ...(finish.grain_seed === undefined ? {} : { grainSeed: finish.grain_seed }),
        ...(finish.vignette_strength === undefined
          ? {}
          : { vignetteStrength: finish.vignette_strength }),
        ...(finish.sharpen_amount === undefined ? {} : { sharpenAmount: finish.sharpen_amount }),
        ...(finish.halation_strength === undefined
          ? {}
          : { halationStrength: finish.halation_strength }),
        ...(finish.halation_radius_px === undefined
          ? {}
          : { halationRadiusPx: finish.halation_radius_px }),
        ...(finish.blur_region === undefined ? {} : { blurRegion: finish.blur_region }),
        ...(finish.blur_sigma_px === undefined ? {} : { blurSigmaPx: finish.blur_sigma_px }),
        ...(finish.blur_feather_px === undefined ? {} : { blurFeatherPx: finish.blur_feather_px }),
      };
    }
    case 'base':
      // The base node reads the preset final render profile (P8.08):
      // the final x264 preset rides into encodePreset while the output
      // size stays the preset format.
      return {
        format: {
          width: format.width,
          height: format.height,
          fps: rate.num / rate.den,
        },
        profile: 'final',
        ...(render?.final?.encode === undefined ? {} : { encodePreset: render.final.encode }),
      };
    case 'matte':
      // Real matte params (task P6.09 fix round, finding 1): preset
      // engine/edge values plus the planned range the node requires.
      // The declared timeline span is the compile-time range; P8.06
      // narrows it once cue ranges are planned.
      return {
        enabled: matte.enabled,
        engine: matte.engine,
        device: matte.device,
        allowCpuFallback: true,
        erodePx: matte.erode_px,
        featherPx: matte.feather_px,
        rate: rateParam,
        sourceId: firstSourceId,
        startFrame: 0,
        endFrame: totalTimelineFrames,
      };
    case 'head-track': {
      // Only the keys the head-track kind's strict params accept (task
      // P8.09): the preset `nodes.head-track` engine and its sample and
      // smoothing parameters map across, the device stays with engine
      // resolution, and every omitted key takes the schema default, so a
      // compiled plan always parses against the kind registry.
      const headTrackEntry: Readonly<Record<string, unknown>> = preset.nodes?.['head-track'] ?? {};
      const headTrackParams: Record<string, unknown> = {};
      const engine: unknown = headTrackEntry.engine;
      if (engine === 'mediapipe-face' || engine === 'matte-head') {
        headTrackParams.engine = engine;
      }
      const sampleEvery = nodeEngineNumberParam(headTrackEntry, ['sampleEvery', 'sample_every']);
      if (sampleEvery !== undefined) {
        headTrackParams.sampleEvery = sampleEvery;
      }
      const smoothingWindow = nodeEngineNumberParam(headTrackEntry, [
        'smoothingWindow',
        'smoothing_window',
      ]);
      if (smoothingWindow !== undefined) {
        headTrackParams.smoothingWindow = smoothingWindow;
      }
      return headTrackParams;
    }
    case 'camera':
      return {
        rate: rateParam,
        layouts: camera.layouts,
        drift: {
          rate: camera.drift.rate,
          cap: camera.drift.cap,
        },
        anchor: camera.anchor,
      };
    case 'reframe':
      // The real reframe schema accepts the default feed 4:5 and 3:4
      // preset windows; the export preset list is wired once the
      // exports manifest is readable from core.
      return {};
    case 'captions': {
      // Real captions params (fix round, findings 4 and 13): the node
      // chunks the words of `wordsSourceId` (the first source; the
      // words port carries one asset, wired from the picks output
      // when the takes gate runs) against the measured timeline clips
      // named by this segment blueprint, and burns libass captions
      // from the preset style. `position` is an open preset record:
      // the numeric geometry keys the ASS generator understands
      // travel, anything else refuses here at its preset key path
      // instead of silently rendering band defaults. A libass engine
      // supports only the `band` style today, so any other style
      // refuses at compile rather than after the upstream work.
      if (captions.engine === 'libass' && captions.style !== 'band') {
        throw compileError(
          `Caption style "${captions.style}" is not supported by the libass engine.`,
          'Set captions.style to band in the preset, or switch captions.engine to hyperframes.',
          'captions.style',
          { style: captions.style, engine: captions.engine },
        );
      }
      const captionPosition: Record<string, number> = {};
      for (const [positionKey, positionValue] of Object.entries(captions.position)) {
        if (
          positionKey !== 'marginV' &&
          positionKey !== 'marginL' &&
          positionKey !== 'marginR' &&
          positionKey !== 'alignment'
        ) {
          throw compileError(
            `Caption position setting "${positionKey}" is not supported.`,
            'Remove the setting from captions.position in the preset; supported settings are marginV, marginL, marginR and alignment.',
            `captions.position.${positionKey}`,
            { positionKey },
          );
        }
        if (
          typeof positionValue !== 'number' ||
          !Number.isInteger(positionValue) ||
          positionValue < 0 ||
          (positionKey === 'alignment' && (positionValue < 1 || positionValue > 9))
        ) {
          throw compileError(
            `Caption position setting "${positionKey}" must be a whole number (${positionKey === 'alignment' ? 'from 1 to 9' : 'at least 0'}).`,
            `Set captions.position.${positionKey} in the preset to a whole number.`,
            `captions.position.${positionKey}`,
            { positionKey, value: positionValue },
          );
        }
        captionPosition[positionKey] = positionValue;
      }
      const firstSourceId = edit.sources[0]?.id ?? '';
      // The words port carries one asset, wired from the first source
      // only (fix round, finding 6): a segment from any other source
      // would lose its words at the captions node after transcription
      // and alignment already ran, so refuse here, where lint sees it.
      const mismatchedSegment = compiledSegments.find(
        (segment) => segment.source !== firstSourceId,
      );
      if (mismatchedSegment !== undefined) {
        throw compileError(
          `Segment "${mismatchedSegment.id}" comes from source "${mismatchedSegment.source}", but the captions words are wired from source "${firstSourceId}".`,
          'Caption one source per run until per-source words wiring lands: split the edit by source, or keep every segment on the first source.',
          'segments',
          {
            segmentId: mismatchedSegment.id,
            sourceId: mismatchedSegment.source,
            wordsSourceId: firstSourceId,
            reason: 'words-source-mismatch',
          },
        );
      }
      // Caption overrides naming a segment the edit does not declare
      // would be silently dropped by the chunker (fix round, finding
      // 9): refuse here naming them, instead of replacing hand-written
      // captions with auto chunking under a typo'd id.
      const declaredSegmentIds = new Set(compiledSegments.map((segment) => segment.id));
      const unknownOverrideSegmentIds = Object.keys(edit.captions?.overrides ?? {}).filter(
        (segmentId) => !declaredSegmentIds.has(segmentId),
      );
      if (unknownOverrideSegmentIds.length > 0) {
        throw compileError(
          `Caption overrides name unknown segment(s): ${unknownOverrideSegmentIds.join(', ')}.`,
          'Fix the segment id in captions.overrides in edit.yaml, or remove the override.',
          'captions.overrides',
          {
            unknownSegmentIds: unknownOverrideSegmentIds,
            reason: 'caption-override-unknown-segment',
          },
        );
      }
      return {
        rate: rateParam,
        engine: captions.engine,
        style: captions.style,
        font: captions.font,
        weight: captions.weight,
        words: captions.words,
        width: format.width,
        height: format.height,
        ...captionPosition,
        ...(captions.highlights === undefined ? {} : { highlights: captions.highlights }),
        digits: preset.language.digits,
        overrides: edit.captions?.overrides ?? {},
        title: edit.title,
        wordsSourceId: firstSourceId,
        segments: compiledSegments.map((segment) => ({
          id: segment.id,
          sourceId: segment.source,
          sourceStartFrame: segment.startFrame,
          sourceEndFrame: segment.endFrame,
        })),
      };
    }
    case 'overlay': {
      // Real overlay params (finding 3): the edit's `overlay` block
      // carries the card window in output-timeline seconds (the
      // compiler converts once, constitution C3) and its pixel
      // geometry; the card image itself arrives on the wired
      // external asset, never as a param path. An end at or before
      // the start would show the card nowhere, so it refuses here
      // at `overlay` instead of after the picture work.
      const overlay = edit.overlay;
      if (overlay === undefined) {
        throw new Error('internal error: overlay planned without an edit overlay block');
      }
      const startFrame = secondsToFrame(overlay.start_s ?? 0, rate, 'nearest');
      const endFrame =
        overlay.end_s === undefined
          ? totalTimelineFrames
          : secondsToFrame(overlay.end_s, rate, 'nearest');
      if (endFrame <= startFrame) {
        throw compileError(
          `Overlay window must end after it starts; got ${String(overlay.start_s ?? 0)} to ${String(overlay.end_s)} seconds.`,
          'Set overlay.end_s to a second after overlay.start_s in edit.yaml.',
          'overlay',
          { startFrame, endFrame, reason: 'overlay-window-inverted' },
        );
      }
      return {
        startFrame,
        endFrame,
        ...(overlay.x === undefined ? {} : { x: overlay.x }),
        ...(overlay.y === undefined ? {} : { y: overlay.y }),
        ...(overlay.width === undefined ? {} : { width: overlay.width }),
        ...(overlay.height === undefined ? {} : { height: overlay.height }),
      };
    }
    case 'cues':
      return {
        cues: (edit.cues ?? [])
          .filter((cue) => cue.enabled !== false)
          .map((cue) => ({
            block: cue.block,
            at: compileAnchor(cue.at, rate),
            layer: cue.layer,
            ...(cue.vars === undefined ? {} : { vars: cue.vars }),
            ...(cue.effects === undefined ? {} : { effects: cue.effects }),
          })),
        markers: (edit.markers ?? []).map((marker) => ({
          name: marker.name,
          frame: secondsToFrame(marker.at, rate, 'nearest'),
        })),
        rate: rateParam,
        palette: graphics.palette,
        safeZone: graphics.safe_zone,
        // Loaded block manifests from run wiring (finding 1): the
        // cues node resolves every cue against them and refuses
        // with `missing-manifests` when a compiled plan carries
        // none, so a caller that knows the blocks folders must
        // supply them (see {@link CompileOptions.blockManifests}).
        ...(context.blockManifests === undefined || context.blockManifests.length === 0
          ? {}
          : { manifests: context.blockManifests }),
      };
    case 'compose-layers':
      return {
        blocks: graphics.blocks,
        palette: graphics.palette,
        width: format.width,
        height: format.height,
        rate: rateParam,
        totalFrames: totalTimelineFrames,
        // Markers ride in params (finding 1): blocks may anchor to
        // them, and compile time knows their frames. The timeline
        // segments, words and caption groups themselves arrive at
        // run time in the captions asset the node reads.
        markers: (edit.markers ?? []).map((marker) => ({
          name: marker.name,
          frame: secondsToFrame(marker.at, rate, 'nearest'),
        })),
        ...(context.fontsDir === undefined ? {} : { fontsDir: context.fontsDir }),
        ...(context.builtinBlocksDir === undefined
          ? {}
          : { builtinBlocksDir: context.builtinBlocksDir }),
        ...(workspaceBlocksDir === undefined ? {} : { workspaceBlocksDir }),
      };
    case 'render-layer':
      // One execution renders one layer; the declared front layer
      // carries the caption/graphics picture over the base unless a
      // later layer plan expands the other three.
      return { layer: 'front', rate: rateParam };
    case 'composite':
      return { rate: rateParam };
    case 'music': {
      // Real music params (task P6.09): the P6.02 node takes the picked
      // section in source seconds (it crosses the bridge edge to the
      // Python tool), stamps the edit frame rate for its hit frames, and
      // receives the compiled timeline duration so the bed loops whole
      // bars to the reel instead of ending mid-reel (fix round, finding
      // 3); the source audio arrives on its wired audio port.
      const bedSection = edit.sound?.bed?.section;
      return {
        fps: rate.num / rate.den,
        durationSeconds: timelineSeconds,
        ...(bedSection === undefined
          ? {}
          : { sectionStartSeconds: bedSection[0], sectionEndSeconds: bedSection[1] }),
      };
    }
    case 'sfx':
      return {
        sfx: (edit.sound?.sfx ?? []).map((effect) => ({
          at: compileAnchor(effect.at, rate),
          sound: effect.sound,
          gainDb: effect.gain_db,
        })),
        libraryDir: sfxLibraryDir,
        segments: timelineSegmentSpans,
        markers: (edit.markers ?? []).map((marker) => ({
          name: marker.name,
          frame: secondsToFrame(marker.at, rate, 'nearest'),
        })),
      };
    case 'audio-chain': {
      // The story voice chain values of task P3.08 (highpass 80 Hz,
      // per-shot fades 0.02 s in and 0.04 s out) are node defaults, not
      // preset keys: the preset `sound.bed.highpass_hz` is the music
      // bed EQ, a different filter. The loudness master and limiter
      // ceiling come from the preset. Shot spans are NOT tiled here:
      // the compiler emits the declared camera-shot blueprint and
      // the node recomputes spans from the measured cut-plan
      // timeline when run wiring wires its `timeline` input (task
      // P3.08 fix round, finding 3). The declared tiling still runs
      // as the fade-fit proof below, refusing spans too short for
      // the fades at compile time.
      //
      // The preset master fields are unbounded numbers, but the node
      // schema bounds them: refuse out-of-range values here at their
      // `sound.master.*` key paths instead of failing after the
      // upstream work (task P3.08 review, finding 5).
      const masterBounds: readonly {
        value: number;
        min: number;
        max: number;
        keyPath: string;
        unit: string;
      }[] = [
        {
          value: master.lufs,
          min: AUDIO_CHAIN_MIN_LUFS,
          max: AUDIO_CHAIN_MAX_LUFS,
          keyPath: 'sound.master.lufs',
          unit: 'LUFS',
        },
        {
          value: master.true_peak,
          min: AUDIO_CHAIN_MIN_TRUE_PEAK_DB,
          max: AUDIO_CHAIN_MAX_TRUE_PEAK_DB,
          keyPath: 'sound.master.true_peak',
          unit: 'dBTP',
        },
        {
          value: master.limiter,
          min: AUDIO_CHAIN_MIN_LIMITER,
          max: AUDIO_CHAIN_MAX_LIMITER,
          keyPath: 'sound.master.limiter',
          unit: 'linear gain',
        },
      ];
      for (const bound of masterBounds) {
        if (bound.value < bound.min || bound.value > bound.max) {
          throw compileError(
            `Preset master value ${String(bound.value)} (${bound.unit}) at ${bound.keyPath} is outside the audio-chain range ${String(bound.min)}..${String(bound.max)}.`,
            `Set ${bound.keyPath} in the preset to a value between ${String(bound.min)} and ${String(bound.max)}.`,
            bound.keyPath,
            { value: bound.value, min: bound.min, max: bound.max },
          );
        }
      }
      // Fade-fit proof on the declared tiling (see the case comment):
      // throws CR-E4601 for a trim-to-nothing segment or a span too
      // short for both fades; the spans themselves are superseded by
      // the measured timeline at run time.
      declaredAudioShots(compiledSegments, rate);
      return {
        rate: rateParam,
        highpassHz: STORY_VOICE_HIGHPASS_HZ,
        fadeInSeconds: STORY_SHOT_FADE_IN_SECONDS,
        fadeOutSeconds: STORY_SHOT_FADE_OUT_SECONDS,
        loudness: {
          integratedLufs: master.lufs,
          truePeakDb: master.true_peak,
          loudnessRange: STORY_MASTER_LOUDNESS_RANGE_LU,
        },
        limiter: { limit: master.limiter },
        declaredShots: declaredShotBlueprint(compiledSegments),
      };
    }
    case 'mix': {
      // The real mix params (audit #1, major 2): the preset bed block
      // places the bed under the voice. The preset numbers are
      // unbounded, so values the node schema refuses stop here. No
      // preset or edit key carries bed EQ bands, dips or bed fades
      // yet, so the bands and dips are explicitly empty and the fades
      // stay off rather than inventing values.
      const bedBounds = [
        {
          value: bed.under_voice_lu,
          min: MIX_MIN_UNDER_VOICE_LU,
          max: MIX_MAX_UNDER_VOICE_LU,
          keyPath: 'sound.bed.under_voice_lu',
          unit: 'LU',
        },
        {
          value: bed.highpass_hz,
          min: 0,
          max: MIX_MAX_HIGHPASS_HZ,
          keyPath: 'sound.bed.highpass_hz',
          unit: 'Hz',
        },
      ];
      for (const bound of bedBounds) {
        if (!Number.isFinite(bound.value) || bound.value < bound.min || bound.value > bound.max) {
          throw compileError(
            `Preset bed value ${String(bound.value)} (${bound.unit}) at ${bound.keyPath} is outside the mix range ${String(bound.min)}..${String(bound.max)}.`,
            `Set ${bound.keyPath} in the preset to a value between ${String(bound.min)} and ${String(bound.max)}.`,
            bound.keyPath,
            { value: bound.value, min: bound.min, max: bound.max },
          );
        }
      }
      return {
        underVoiceLu: bed.under_voice_lu,
        highpassHz: bed.highpass_hz,
        eqBands: [],
        dips: [],
      };
    }
    case 'loudness':
      return {
        master: {
          lufs: master.lufs,
          truePeakDb: master.true_peak,
          limiter: master.limiter,
        },
      };
    case 'encode': {
      // Profile params the real `encode` kind accepts (audit #5b
      // M4, unified with P6.05 export publishing under R-25): the
      // chosen profile resolved against the preset format and
      // `render` section, plus final export preset/publishing params
      // whenever a final edit declares explicit `export` entries.
      const profile = context.renderProfile ?? 'final';
      const baseParams = resolveProfileEncodeParams(
        profile,
        { width: format.width, height: format.height },
        preset.render,
      );
      const requestedExports = (edit.export ?? []).map((entry) =>
        typeof entry === 'string' ? entry : entry.preset,
      );
      if (profile === 'final' && requestedExports.length > 0) {
        const folderSlug = basename(editDir);
        const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(folderSlug) ? folderSlug : 'edit';
        return {
          ...baseParams,
          format: format.export,
          exports: requestedExports,
          slug,
          rendersDir: join(editDir, 'renders'),
        };
      }
      return baseParams;
    }
    case 'encode-final': {
      // Fail early (constitution C4): an export profile the node does
      // not implement, or a libass engine without the fonts directory
      // run wiring must pass, refuses the compile here instead of
      // failing CR-E3003 after all upstream work (finding 2 and 6).
      if (format.export !== 'story' && format.export !== 'reel' && format.export !== 'youtube') {
        throw compileError(
          `Export profile "${format.export}" is not implemented by the final encode.`,
          'Set format.export to story, reel or youtube in the preset.',
          'format.export',
          { exportProfile: format.export },
        );
      }
      // A blank fontsDir is missing, not a folder (finding 5): the
      // node schema refuses empty strings, so emitting one here would
      // only defer the failure to after the upstream work.
      if (
        captions.engine === 'libass' &&
        (context.fontsDir === undefined || context.fontsDir.trim() === '')
      ) {
        throw compileError(
          'The libass caption engine needs a fonts directory to burn captions at the final encode.',
          'Run the edit through cutroom lint or plan, which pass the install assets/fonts folder automatically, or set captions.engine to hyperframes in the preset.',
          'captions.engine',
          { captionsEngine: captions.engine },
        );
      }
      return {
        profile: format.export,
        width: format.width,
        height: format.height,
        rate: rateParam,
        captionsEngine: captions.engine,
        ...(captions.engine === 'libass' ? { fontsDir: context.fontsDir } : {}),
        ...(captions.engine === 'libass' && context.fontsManifest !== undefined
          ? { fontsManifest: context.fontsManifest }
          : {}),
      };
    }
    case 'chapters': {
      if (edit.chapters === undefined) {
        throw compileError(
          'Chapters are enabled but the edit has no chapters.',
          'Add a chapters list starting at 0 seconds, or set youtube.chapters_enabled to false.',
          'chapters',
          {},
        );
      }
      const chapters = edit.chapters.map(({ title, at }) => ({
        title,
        startFrame: secondsToFrame(at, rate, 'nearest'),
      }));
      const overlapIndex = chapters.findIndex(
        (chapter, index) => chapter.startFrame === chapters[index - 1]?.startFrame,
      );
      if (overlapIndex !== -1) {
        throw compileError(
          `Chapters ${String(overlapIndex)} and ${String(overlapIndex + 1)} start on the same frame.`,
          'Space the chapter starts so each rounds to a different frame at the preset frame rate.',
          'chapters',
          { chapterIndex: overlapIndex },
        );
      }
      return { chapters };
    }
    case 'thumbnail': {
      const youtube = preset.youtube;
      // Presets without a YouTube section use the thumbnail node's defaults.
      return youtube === undefined
        ? {}
        : {
            width: youtube.thumbnail_width,
            height: youtube.thumbnail_height,
            atFrame: secondsToFrame(youtube.thumbnail_at_s, rate, 'nearest'),
          };
    }
    case 'export-qa':
      // Flat real-node params (task P3.09), mirroring the Python
      // export_qa request model: the delivery size and rate from the
      // preset format, and the Studio gate tolerances above.
      return {
        width: format.width,
        height: format.height,
        fps: rate.num / rate.den,
        loudness: master.lufs,
        loudnessTolerance: EXPORT_QA_LOUDNESS_TOLERANCE_LU,
        truePeakMaxDb: EXPORT_QA_TRUE_PEAK_MAX_DB,
      };
    case 'cue-qa':
      return { rate: rateParam };
    case 'stills':
      return { stills: review.stills };
    case 'contact-sheet':
      return { stills: review.stills };
    case 'cover':
      return { format: format.export };
    case 'review-pack':
      return { critic: review.critic, stills: review.stills };
    default:
      return { rate: rateParam };
  }
}

/**
 * One declared shape entry expanded to a concrete node: a templated id
 * has become one id per source, carrying the source it belongs to.
 */
interface ConcreteNode {
  /** Concrete node id, with every template expanded. */
  id: string;
  /** Node kind registered for this node. */
  kind: string;
  /** Footage source id, for a per-source node. */
  sourceId?: string;
}

/**
 * Expands declared shape entries to concrete nodes: `source-A` becomes
 * `source-<sourceId>` once per footage source, in edit order. A
 * non-templated id stays as itself.
 *
 * @param entries - Declared shape entries in graph order.
 * @param sourceIds - Source ids in edit order.
 * @returns Concrete nodes in declared order.
 */
function expandEntries(
  entries: readonly CompileShapeEntry[],
  sourceIds: readonly string[],
): ConcreteNode[] {
  const concrete: ConcreteNode[] = [];
  for (const entry of entries) {
    if (!entry.id.includes('source-A')) {
      concrete.push({ id: entry.id, kind: entry.kind });
    } else {
      for (const sourceId of sourceIds) {
        concrete.push({
          // The node id is a filesystem segment for the executor, so
          // the source id rides encoded (injective, separator-free);
          // the raw id still reaches params through `sourceId`.
          id: entry.id.replaceAll('source-A', `source-${safeFilesystemName(sourceId)}`),
          kind: entry.kind,
          sourceId,
        });
      }
    }
  }
  return concrete;
}

/**
 * Wires expanded shape entries into node specs (task P3.09 multi-input
 * wiring): kinds with real nodes wire every declared input to its
 * producer's output ({@link outputAssetKey}, ruling LA-7) or to a
 * declared external asset - per-source audio for transcription and
 * alignment, the dummy head track for punch - while kinds still
 * planned wire their single input to the chain predecessor's output
 * of the matching type. Per-source entries chain within their own
 * source, then the single chain continues from the last per-source
 * node. This helper runs long because the special wirings and the
 * predecessor bookkeeping differ per kind, so splitting it would
 * duplicate the wiring below.
 *
 * @param entries - Declared shape entries in order.
 * @param sourcesById - Sources by id.
 * @param sourceIds - Source ids in edit order.
 * @param context - Params context shared by every node.
 * @returns Node specs in declared order, plus ordering edges that keep
 *   each source terminal and the YouTube thumbnail reachable from
 *   downstream targets without adding an input port.
 */
function wireChain(
  entries: readonly CompileShapeEntry[],
  sourcesById: ReadonlyMap<string, { id: string; path: string }>,
  sourceIds: readonly string[],
  context: Omit<NodeParamsContext, 'sourceId' | 'resolvedSourcePath'>,
): { nodes: NodeSpec<unknown>[]; orderingEdges: [from: string, to: string][] } {
  const nodes: NodeSpec<unknown>[] = [];
  const orderingEdges: [from: string, to: string][] = [];
  const expandedEntries = expandEntries(entries, sourceIds);
  const firstSourceId = sourceIds[0] ?? '';
  // Precompute every concrete node id by kind so cross-branch inputs
  // (music feeds mix, head-track feeds camera, tighten voice feeds the
  // voice tools) can be wired in one pass regardless of table order.
  const nodeIdByKind = new Map<string, string>();
  for (const concrete of expandedEntries) {
    if (!nodeIdByKind.has(concrete.kind)) {
      nodeIdByKind.set(concrete.kind, concrete.id);
    }
  }
  const ingestBySourceId = new Map<string, string>();
  const transcribeBySourceId = new Map<string, string>();
  const alignBySourceId = new Map<string, string>();
  for (const concrete of expandedEntries) {
    if (concrete.sourceId === undefined) {
      continue;
    }
    if (concrete.kind === 'ingest') {
      ingestBySourceId.set(concrete.sourceId, concrete.id);
    } else if (concrete.kind === 'transcribe') {
      transcribeBySourceId.set(concrete.sourceId, concrete.id);
    } else if (concrete.kind === 'align') {
      alignBySourceId.set(concrete.sourceId, concrete.id);
    }
  }
  const firstSourceNodeId = (kind: string): string | undefined =>
    expandedEntries.find(
      (concrete) => concrete.kind === kind && concrete.sourceId === firstSourceId,
    )?.id ?? nodeIdByKind.get(kind);

  /**
   * Keys one earlier node's output port, failing as an internal error
   * when the declared shape did not produce that node first.
   */
  const outputOf = (nodeId: string | undefined, outputPort: string, consumerId: string): string => {
    if (nodeId === undefined) {
      throw new Error(
        `internal error: node "${consumerId}" needs an earlier node producing output "${outputPort}"`,
      );
    }
    return outputAssetKey(nodeId, outputPort);
  };

  /** Keys one kind's output port in the precomputed id map. */
  const kindOutput = (kind: string, outputPort: string, consumerId: string): string =>
    outputOf(nodeIdByKind.get(kind), outputPort, consumerId);

  /** The first source's aligned words (or transcript when align is off). */
  const wordsOutput = (consumerId: string): string => {
    const alignId = firstSourceNodeId('align');
    if (alignId !== undefined) {
      return outputAssetKey(alignId, 'words');
    }
    return outputOf(
      firstSourceNodeId('transcribe') ?? transcribeBySourceId.get(firstSourceId),
      'transcript',
      consumerId,
    );
  };

  /** The picture output after compositing (or the base when absent). */
  const pictureOutput = (consumerId: string): string =>
    nodeIdByKind.has('composite')
      ? kindOutput('composite', 'video', consumerId)
      : nodeIdByKind.has('overlay')
        ? kindOutput('overlay', 'video', consumerId)
        : kindOutput('base', 'base', consumerId);

  const templateExportName = context.preset.format.export;
  const needsReframeWindows = (context.edit.export ?? []).some((entry) => {
    const exportName = typeof entry === 'string' ? entry : entry.preset;
    return exportName !== templateExportName;
  });

  for (const concrete of expandedEntries) {
    const source = concrete.sourceId === undefined ? undefined : sourcesById.get(concrete.sourceId);
    if (concrete.sourceId !== undefined && source === undefined) {
      throw new Error(
        `internal error: expanded node "${concrete.id}" names unknown source "${concrete.sourceId}"`,
      );
    }
    const resolvedSourcePath =
      source === undefined ? undefined : resolveEditPath(context.editDir, source.path);
    const params = nodeParams(concrete.kind, {
      ...context,
      ...(concrete.sourceId === undefined ? {} : { sourceId: concrete.sourceId }),
      ...(resolvedSourcePath === undefined ? {} : { resolvedSourcePath }),
    });
    const inputs: Record<string, string> = {};
    switch (concrete.kind) {
      case 'ingest': {
        if (source === undefined) {
          throw new Error(`internal error: ingest node "${concrete.id}" has no source`);
        }
        inputs.source = sourceAssetKey(source.path);
        break;
      }
      case 'transcribe':
        inputs.audio = sourceAudioAssetKey(concrete.sourceId ?? firstSourceId);
        break;
      case 'align':
        inputs.audio = sourceAudioAssetKey(concrete.sourceId ?? firstSourceId);
        inputs.transcript = outputOf(
          transcribeBySourceId.get(concrete.sourceId ?? firstSourceId),
          'transcript',
          concrete.id,
        );
        break;
      case 'match-takes':
        inputs.words = wordsOutput(concrete.id);
        inputs.audio = sourceAudioAssetKey(firstSourceId);
        break;
      case 'picks':
        inputs.takes = kindOutput('match-takes', 'takes', concrete.id);
        break;
      case 'cut-plan':
        inputs.video = outputOf(ingestBySourceId.get(firstSourceId), 'video', concrete.id);
        inputs.gate = wordsOutput(concrete.id);
        // Keep every additional source in the target ancestry even
        // though the single gate port carries only the first source's
        // words: each other source's terminal align/transcribe node
        // orders before the shared cut plan.
        for (const sourceId of sourceIds) {
          if (sourceId === firstSourceId) {
            continue;
          }
          const terminalId = alignBySourceId.get(sourceId) ?? transcribeBySourceId.get(sourceId);
          if (terminalId !== undefined) {
            orderingEdges.push([terminalId, concrete.id]);
          }
        }
        break;
      case 'cut-reel':
        inputs.timeline = kindOutput('cut-plan', 'timeline', concrete.id);
        break;
      case 'punch':
        inputs.video = kindOutput('cut-reel', 'video', concrete.id);
        inputs.headTrack = HEAD_TRACK_ASSET_KEY;
        inputs.timeline = kindOutput('cut-plan', 'timeline', concrete.id);
        break;
      case 'tighten':
        inputs.video = kindOutput('punch', 'video', concrete.id);
        inputs.timeline = kindOutput('cut-plan', 'timeline', concrete.id);
        inputs.words = wordsOutput(concrete.id);
        break;
      case 'voice-clean':
        inputs.audio = kindOutput('tighten', 'voice', concrete.id);
        break;
      case 'voice-enhance':
        inputs.audio = kindOutput('voice-clean', 'cleaned', concrete.id);
        break;
      case 'grade':
        inputs.video = kindOutput('punch', 'video', concrete.id);
        break;
      case 'finish':
        inputs.video = kindOutput('grade', 'graded', concrete.id);
        break;
      case 'head-track':
        inputs.video = kindOutput('punch', 'video', concrete.id);
        break;
      case 'matte':
        inputs.video = kindOutput('punch', 'video', concrete.id);
        break;
      case 'camera':
        inputs.timeline = kindOutput('tighten', 'timeline', concrete.id);
        inputs.headTrack = nodeIdByKind.has('head-track')
          ? kindOutput('head-track', 'head', concrete.id)
          : HEAD_TRACK_ASSET_KEY;
        break;
      case 'base':
        inputs.video = nodeIdByKind.has('finish')
          ? kindOutput('finish', 'video', concrete.id)
          : kindOutput('grade', 'graded', concrete.id);
        inputs.camera = kindOutput('camera', 'camera', concrete.id);
        if (nodeIdByKind.has('matte')) {
          inputs.alpha = kindOutput('matte', 'matte', concrete.id);
        }
        break;
      case 'reframe':
        inputs.video = kindOutput('base', 'base', concrete.id);
        inputs.headTrack = nodeIdByKind.has('head-track')
          ? kindOutput('head-track', 'head', concrete.id)
          : HEAD_TRACK_ASSET_KEY;
        break;
      case 'captions':
        inputs.words = wordsOutput(concrete.id);
        inputs.timeline = kindOutput('cut-plan', 'timeline', concrete.id);
        break;
      case 'overlay':
        // The card composes over the base picture (architecture
        // section 5 order: captions, overlay, cues); downstream
        // composite/sfx take the overlay output as their picture.
        inputs.video = kindOutput('base', 'base', concrete.id);
        inputs.card = OVERLAY_CARD_ASSET_KEY;
        break;
      case 'cues':
        inputs.captions = kindOutput('captions', 'captionsAss', concrete.id);
        break;
      case 'compose-layers':
        inputs.cues = kindOutput('cues', 'cues', concrete.id);
        inputs.captions = kindOutput('captions', 'captionsAss', concrete.id);
        break;
      case 'render-layer':
        inputs.composition = kindOutput('compose-layers', 'front', concrete.id);
        break;
      case 'composite': {
        inputs.video = nodeIdByKind.has('overlay')
          ? kindOutput('overlay', 'video', concrete.id)
          : kindOutput('base', 'base', concrete.id);
        if (nodeIdByKind.has('matte')) {
          inputs.matte = kindOutput('matte', 'matte', concrete.id);
        }
        if (nodeIdByKind.has('render-layer')) {
          inputs.front = kindOutput('render-layer', 'video', concrete.id);
        }
        break;
      }
      case 'music':
        inputs.audio = MUSIC_BED_ASSET_KEY;
        break;
      case 'sfx':
        inputs.video = pictureOutput(concrete.id);
        // The processed voice joins the tail here (finding 2): the
        // picture chain drops audio, so the tighten voice (cleaned,
        // then enhanced when planned) is muxed by sfx, the first
        // sound-tail node, and rides its output through mix and
        // loudness (reel) or audio-chain (story).
        if (nodeIdByKind.has('voice-enhance')) {
          inputs.voice = kindOutput('voice-enhance', 'enhanced', concrete.id);
        } else if (nodeIdByKind.has('voice-clean')) {
          inputs.voice = kindOutput('voice-clean', 'cleaned', concrete.id);
        } else if (nodeIdByKind.has('tighten')) {
          inputs.voice = kindOutput('tighten', 'voice', concrete.id);
        }
        break;
      case 'mix':
        inputs.video = kindOutput('sfx', 'video', concrete.id);
        inputs.bed = kindOutput('music', 'bed', concrete.id);
        break;
      case 'loudness':
        inputs.video = nodeIdByKind.has('mix')
          ? kindOutput('mix', 'video', concrete.id)
          : kindOutput('sfx', 'video', concrete.id);
        break;
      case 'encode':
        inputs.video = kindOutput('loudness', 'video', concrete.id);
        if (needsReframeWindows && nodeIdByKind.has('reframe')) {
          inputs.windows = kindOutput('reframe', 'windows', concrete.id);
        }
        break;
      case 'audio-chain':
        inputs.video = kindOutput('sfx', 'video', concrete.id);
        inputs.timeline = kindOutput('cut-plan', 'timeline', concrete.id);
        break;
      case 'encode-final':
        inputs.video = kindOutput('audio-chain', 'video', concrete.id);
        inputs.captionsAss = kindOutput('captions', 'captionsAss', concrete.id);
        break;
      case 'chapters':
        inputs.video = kindOutput('encode-final', 'video', concrete.id);
        break;
      case 'thumbnail':
        inputs.video = nodeIdByKind.has('chapters')
          ? kindOutput('chapters', 'video', concrete.id)
          : kindOutput('encode-final', 'video', concrete.id);
        break;
      case 'export-qa': {
        const priorVideoKind = nodeIdByKind.has('thumbnail')
          ? nodeIdByKind.has('chapters')
            ? 'chapters'
            : 'encode-final'
          : nodeIdByKind.has('encode')
            ? 'encode'
            : 'encode-final';
        inputs.video = kindOutput(priorVideoKind, 'video', concrete.id);
        if (nodeIdByKind.has('thumbnail')) {
          orderingEdges.push([kindOutputId(nodeIdByKind, 'thumbnail'), concrete.id]);
        }
        break;
      }
      case 'cue-qa':
        inputs.report = kindOutput('export-qa', 'report', concrete.id);
        break;
      case 'stills':
        inputs.report = kindOutput('cue-qa', 'report', concrete.id);
        break;
      case 'contact-sheet':
        inputs.image = kindOutput('stills', 'image', concrete.id);
        break;
      case 'cover':
        inputs.image = kindOutput('contact-sheet', 'image', concrete.id);
        break;
      case 'review-pack':
        inputs.image = kindOutput('cover', 'image', concrete.id);
        break;
      default:
        throw new Error(`internal error: compiler has no wiring for kind "${concrete.kind}"`);
    }
    nodes.push({ id: concrete.id, kind: concrete.kind, params, inputs });
    // Ordering edges keep the human gate ahead of all cut work and the
    // music side branch inside its declared place without inventing an
    // input port the consuming kinds do not declare.
    if (concrete.kind === 'cut-plan' && nodeIdByKind.has('picks')) {
      orderingEdges.push([kindOutputId(nodeIdByKind, 'picks'), concrete.id]);
    }
    if (concrete.kind === 'music' && nodeIdByKind.has('composite')) {
      orderingEdges.push([kindOutputId(nodeIdByKind, 'composite'), concrete.id]);
    }
    if (concrete.kind === 'sfx' && nodeIdByKind.has('music')) {
      orderingEdges.push([kindOutputId(nodeIdByKind, 'music'), concrete.id]);
    }
  }
  return { nodes, orderingEdges };
}

/**
 * Reads one precomputed node id from the kind map, failing as an
 * internal error when the entry is missing.
 *
 * @param nodeIdByKind - Concrete node id per kind.
 * @param kind - Node kind to read.
 * @returns The node id.
 */
function kindOutputId(nodeIdByKind: ReadonlyMap<string, string>, kind: string): string {
  const nodeId = nodeIdByKind.get(kind);
  if (nodeId === undefined) {
    throw new Error(`internal error: no node id for kind "${kind}"`);
  }
  return nodeId;
}

/**
 * Returns the engine the preset names for `voice-enhance`, when it
 * turns enhancement on (task P8.11). Enhancement is off by default, so
 * a missing `nodes` section or a `nodes.voice-enhance` entry with only
 * a device keeps the node out of the plan: a device says where an
 * engine would run, not whether it runs.
 *
 * @param preset - Complete resolved preset.
 * @returns The chosen enhancement engine name, or undefined when off.
 */
function voiceEnhanceEngine(preset: CompletePreset): string | undefined {
  return preset.nodes?.['voice-enhance']?.engine;
}

/**
 * Tests whether the preset asks for finishing treatments (task P6.11,
 * audit #2 M2): any key set under `look.finish`, by any layer. The
 * finish node is then planned after the grade, so a finish look is
 * never dropped silently; with no key set the node stays out of the
 * plan, because a finish with every treatment off is only a re-encode.
 *
 * @param preset - Complete resolved preset.
 * @returns True when at least one `look.finish` key is set.
 */
function finishRequested(preset: CompletePreset): boolean {
  const finish = preset.look?.finish;
  return finish !== undefined && Object.values(finish).some((value) => value !== undefined);
}

/**
 * Selects the declared shape entries for one edit kind and preset
 * (architecture section 5): a reel takes the takes gate and the matte
 * chain, a story skips both unless turned on. The preset turns the
 * matte on through `matte.enabled` for either kind, so a preset that
 * disables the matte drops the matte node. The head track is planned
 * either way (task P8.09): the `mediapipe-face` engine reads the base
 * video directly, so camera and reframe never need a matte ancestor;
 * only the `matte-head` engine still needs the matte node ahead of it,
 * because it measures the alpha that node produces. No preset key switches
 * takes list or a choices file; `takes: {from: auto}` and a script
 * alone (both present in `examples/story-min`) keep the gate out.
 * Alignment is optional for stories (task P3.08): `transcribe.align:
 * false` drops the story align entries, and the takes gate inserted
 * after alignment then follows transcription directly. Reels keep
 * their align node (finding 8). The HyperFrames compose chain
 * (`compose-layers`, `render-layer`, `composite`) is planned only
 * for the `hyperframes` caption engine: a libass (or any
 * non-hyperframes) story burns captions at `encode-final`, so
 * planning the compose kinds would stop the run at CR-E4401 before
 * the audio chain for a finish that exists (task P3.08 review
 * round 2, finding 5). The ASS-producing `captions` node that feeds
 * `encode-final` is assigned to P3.09 (R-15 in `decisions.md`).
 * The `voice-enhance` entry joins only when the preset names its
 * engine (task P8.11): enhancement is an opt-in step, while
 * `voice-clean` stays on the default chain. The `finish` entry joins
 * after the grade only when the preset sets a `look.finish` key
 * (task P6.11, audit #2 M2), for reels and stories alike. The
 * `overlay` entry joins only when the edit names a card in its
 * `overlay` block (task P6.09 fix round, finding 3), likewise.
 * YouTube follows the story shape through the final encode, then adds
 * optional chapter metadata and a thumbnail before export QA. Its
 * default pipeline omits matte and head tracking.
 *
 * @param edit - Edit spec being compiled.
 * @param preset - Complete resolved preset.
 * @returns Shape entries in execution order.
 */
function declaredShape(edit: Edit, preset: CompletePreset): CompileShapeEntry[] {
  // The head track's MediaPipe engine reads the base picture, so reels
  // and stories can plan it with matte off (task P8.09 finding 2).
  // The `matte-head` engine measures the matte node's alpha, so that
  // engine keeps the matte ahead of it even when the preset switch is
  // off: the engine choice itself asks for the matte.
  const matteHeadEngine = preset.nodes?.['head-track']?.engine === 'matte-head';
  const matteEnabled = preset.matte.enabled || matteHeadEngine;
  const alignEnabled = preset.transcribe.align ?? true;
  const enhanceEngine = voiceEnhanceEngine(preset);
  const finishPlanned = finishRequested(preset);
  if (edit.kind === 'reel') {
    // A reel keeps its pre-P3.08 shape here: alignment dropping is a
    // story option only (task P3.08 review, finding 8), so no align
    // filter applies to reels. Only the matte is gated; the head track
    // is always planned. The voice-enhance node joins only when the
    // preset names its engine (task P8.11), and both voice tools sit
    // after cut-reel, so they clean the cut audio rather than the raw
    // takes.
    return (
      compileReelShape
        .filter((entry) => entry.kind !== 'matte' || matteEnabled)
        .filter((entry) => entry.kind !== 'voice-enhance' || enhanceEngine !== undefined)
        .filter((entry) => entry.kind !== 'finish' || finishPlanned)
        // The overlay card joins only when the edit names one
        // (finding 3): with no card there is nothing to composite.
        .filter((entry) => entry.kind !== 'overlay' || edit.overlay !== undefined)
        // A reel with no music bed skips the music build and the mix
        // step: mix places a bed under the voice and the real mix kind
        // refuses a silent bed, so loudness masters the voice directly.
        .filter(
          (entry) =>
            (entry.kind !== 'music' && entry.kind !== 'mix') || edit.sound?.bed !== undefined,
        )
        .map((entry) => ({ id: entry.id, kind: entry.kind }))
    );
  }
  const wantsTakesGate =
    edit.choices !== undefined || (edit.takes !== undefined && edit.takes.from !== 'auto');
  // Only the hyperframes engine plans the compose chain (see the
  // doc comment above): libass burns at encode-final instead.
  const composeChainPlanned = preset.captions.engine === 'hyperframes';
  const entries: CompileShapeEntry[] = [];
  for (const entry of compileStoryShape) {
    if (
      !composeChainPlanned &&
      (entry.kind === 'compose-layers' ||
        entry.kind === 'render-layer' ||
        entry.kind === 'composite')
    ) {
      continue;
    }
    // Enhancement is off unless the preset names its engine (task
    // P8.11); voice-clean stays because it is the default chain.
    if (entry.kind === 'voice-enhance' && enhanceEngine === undefined) {
      continue;
    }
    // Finishing joins only when the preset sets a look.finish key.
    if (entry.kind === 'finish' && !finishPlanned) {
      continue;
    }
    // The overlay card joins only when the edit names one (finding 3).
    if (entry.kind === 'overlay' && edit.overlay === undefined) {
      continue;
    }
    // A non-reel shape carries the music build only when the edit names
    // a bed: with no bed the story/youtube plan must not stop at a
    // multi-port planned music kind (task P6.09 fix round, finding 2).
    // With a bed the music node stays so `run` refuses CR-E4401 early.
    if (entry.kind === 'music' && edit.sound?.bed === undefined) {
      continue;
    }
    entries.push({ id: entry.id, kind: entry.kind });
    if (entry.kind === 'align' && wantsTakesGate) {
      entries.push({ id: 'match-takes', kind: 'match-takes' });
      entries.push({ id: 'picks', kind: 'picks' });
    }
    if (entry.kind === 'base') {
      if (matteEnabled) {
        entries.push({ id: 'matte', kind: 'matte' });
      }
      // Stories always plan head tracking for camera and reframe (P8.09).
      // YouTube preserves P14.01's opt-in matte and head-track chain.
      if (edit.kind === 'story' || matteEnabled) {
        entries.push({ id: 'head-track', kind: 'head-track' });
      }
    }
    if (entry.kind === 'encode-final' && edit.kind === 'youtube') {
      if (preset.youtube?.chapters_enabled !== false) {
        entries.push({ id: 'chapters', kind: 'chapters' });
      }
      entries.push({ id: 'thumbnail', kind: 'thumbnail' });
    }
  }
  return alignEnabled ? entries : entries.filter((entry) => entry.kind !== 'align');
}

/**
 * Compiles an edit spec plus its resolved preset into a run plan (task
 * P1.11): seconds become frames once at the preset rate, paths resolve
 * relative to the edit, node specs follow the declared story, reel or YouTube
 * graph of architecture section 5 with params from the preset, and
 * every kind is referenced by name (unimplemented kinds stay `planned`
 * and stop `run` with `CR-E4401`). The plan is validated through
 * {@link buildPlan} against {@link plannedRegistry} with each source
 * declared as an external asset, so a wiring mistake is an internal
 * graph error here rather than a failed run later. Compile errors are
 * findings with key paths into `edit.yaml`. Segments must be inline in
 * v0; a segments file path is refused at `segments` until a later task
 * loads it. Edit `overrides` are not applied here: the caller merges
 * them into the preset layers before resolving, so origins stay true.
 * This function runs long because validation, conversion and wiring
 * share the one key-path wording, so splitting it would repeat both.
 *
 * @param edit - Edit spec, already schema-validated at its boundary.
 * @param resolvedPreset - Resolved preset with origins, from
 *   `resolvePreset`.
 * @param options - Edit folder and optional workspace.
 * @returns The compiled plan in execution order.
 * @throws {CutroomError} `CR-E4601` with a key path into `edit.yaml` for
 *   every spec or preset problem compile can see; the planned-kind
 *   refusal `CR-E4401` is raised later by the executor, not here.
 */
export function compile(
  edit: Edit,
  resolvedPreset: Resolved<Preset>,
  options: CompileOptions,
): Plan {
  const preset = requireCompletePreset(resolvedPreset.value);
  const rate = rateFromFps(preset.format.fps);
  const sourcesById = indexSources(edit);
  const sourceIds = [...sourcesById.keys()];

  if (!Array.isArray(edit.segments)) {
    throw compileError(
      'Edit segments must be an inline list to compile.',
      'Inline the segments in edit.yaml, or fix the segments value to a list of segments.',
      'segments',
      {},
    );
  }
  if (edit.segments.length === 0) {
    throw compileError(
      'Edit has no segments to compile.',
      'Add at least one segment with in and out source seconds.',
      'segments',
      {},
    );
  }
  const seenSegmentIds = new Set<string>();
  edit.segments.forEach((segment, index) => {
    if (seenSegmentIds.has(segment.id)) {
      throw compileError(
        `Segment id "${segment.id}" appears twice.`,
        'Give every segment a unique id.',
        `segments[${String(index)}].id`,
        { segment: segment.id },
      );
    }
    seenSegmentIds.add(segment.id);
    if (!sourcesById.has(segment.source)) {
      throw compileError(
        `Segment "${segment.id}" names unknown source "${segment.source}".`,
        'Set the segment source to a source id from the edit sources list.',
        `segments[${String(index)}].source`,
        { segment: segment.id, source: segment.source },
      );
    }
  });

  const compiledSegments = edit.segments.map((segment, index) =>
    compileSegment(segment, rate, index),
  );
  validateAnchors(edit, seenSegmentIds);
  validateBedSection(edit);

  const entries = declaredShape(edit, preset);
  const sourcePathsById = new Map<string, string>();
  for (const sourceId of sourceIds) {
    const source = sourcesById.get(sourceId);
    if (source !== undefined) {
      sourcePathsById.set(sourceId, resolveEditPath(options.editDir, source.path));
    }
  }
  const { nodes, orderingEdges } = wireChain(entries, sourcesById, sourceIds, {
    edit,
    preset,
    rate,
    editDir: options.editDir,
    compiledSegments,
    sourcePathsById,
    presetOrigin: resolvedPreset.origin,
    ...(options.fontsDir === undefined ? {} : { fontsDir: options.fontsDir }),
    ...(options.fontsManifest === undefined ? {} : { fontsManifest: options.fontsManifest }),
    ...(options.renderProfile === undefined ? {} : { renderProfile: options.renderProfile }),
    ...(options.workspaceDir === undefined ? {} : { workspaceDir: options.workspaceDir }),
    ...(options.workspace === undefined
      ? {}
      : { workspaceBlocksPath: options.workspace.paths.blocks }),
    ...(options.builtinBlocksDir === undefined
      ? {}
      : { builtinBlocksDir: options.builtinBlocksDir }),
    ...(options.blockManifests === undefined ? {} : { blockManifests: options.blockManifests }),
  });

  const lastNode = nodes[nodes.length - 1];
  if (lastNode === undefined) {
    throw new Error('internal error: compiled plan has no nodes');
  }
  // Two sources written with one path name one external asset; dedupe
  // by key so buildPlan sees each external asset once. The declared
  // hash is the key itself (a hash of the written path): compile reads
  // no files, so the real content hash replaces it when ingest learns
  // to hash bytes at the P2 boundary.
  const externalAssetByKey = new Map<string, ExternalAsset>();
  for (const sourceId of sourceIds) {
    const source = sourcesById.get(sourceId);
    if (source === undefined) {
      throw new Error(`internal error: no source "${sourceId}" to declare external`);
    }
    const key = sourceAssetKey(source.path);
    if (!externalAssetByKey.has(key)) {
      externalAssetByKey.set(key, { key, type: 'video', sha256: key });
    }
    // Per-source audio externals for transcription and alignment
    // (task P3.09): run wiring points each at its source file, whose
    // audio the bridge tools decode themselves.
    const audioKey = sourceAudioAssetKey(sourceId);
    if (!externalAssetByKey.has(audioKey)) {
      externalAssetByKey.set(audioKey, {
        key: audioKey,
        type: 'audio',
        sha256: externalAssetKeyHash(audioKey),
      });
    }
  }
  // The punch head-track dummy external, declared whenever a punch
  // node is planned (task P3.09).
  if (nodes.some((node) => node.kind === 'punch')) {
    externalAssetByKey.set(HEAD_TRACK_ASSET_KEY, {
      key: HEAD_TRACK_ASSET_KEY,
      type: 'json',
      sha256: externalAssetKeyHash(HEAD_TRACK_ASSET_KEY),
    });
  }
  // The music-source external for the music build's `audio` port,
  // declared whenever a music or mix node is planned (audit #1, major
  // 2; task P6.09 side-branch wiring).
  if (nodes.some((node) => node.kind === 'music' || node.kind === 'mix')) {
    externalAssetByKey.set(MUSIC_BED_ASSET_KEY, {
      key: MUSIC_BED_ASSET_KEY,
      type: 'audio',
      sha256: externalAssetKeyHash(MUSIC_BED_ASSET_KEY),
    });
  }
  // The overlay card external, declared whenever an overlay node is
  // planned (finding 3): run wiring resolves the edit's
  // `overlay.card` file to this key and hashes its bytes.
  if (nodes.some((node) => node.kind === 'overlay')) {
    externalAssetByKey.set(OVERLAY_CARD_ASSET_KEY, {
      key: OVERLAY_CARD_ASSET_KEY,
      type: 'image',
      sha256: externalAssetKeyHash(OVERLAY_CARD_ASSET_KEY),
    });
  }
  const builtPlan = buildPlan(nodes, plannedRegistry, {
    externalAssets: [...externalAssetByKey.values()],
    targets: [lastNode.id],
  });
  if (orderingEdges.length === 0) {
    return builtPlan;
  }
  // The one-input-per-kind wiring can only name one fanned-in source
  // in the shared node's input, so the remaining fan-in lives in the
  // edge list: the executor then waits for every per-source terminal
  // before the shared chain starts, and reachability from every used
  // source to the targets holds. The thumbnail also orders before QA
  // without passing an asset to it. Duplicate edges collapse, and the
  // merged edge list is revalidated as a DAG in buildPlan's sorted order.
  const edgeKeys = new Set(
    builtPlan.edges.map(([fromNodeId, toNodeId]) => `${fromNodeId}\u0000${toNodeId}`),
  );
  for (const [fromNodeId, toNodeId] of orderingEdges) {
    edgeKeys.add(`${fromNodeId}\u0000${toNodeId}`);
  }
  const edges: [from: string, to: string][] = [...edgeKeys]
    .map((edgeKey): [string, string] => {
      const separatorIndex = edgeKey.indexOf('\u0000');
      return [edgeKey.slice(0, separatorIndex), edgeKey.slice(separatorIndex + 1)];
    })
    .sort((firstEdge, secondEdge) =>
      firstEdge[0] < secondEdge[0]
        ? -1
        : firstEdge[0] > secondEdge[0]
          ? 1
          : firstEdge[1] < secondEdge[1]
            ? -1
            : firstEdge[1] > secondEdge[1]
              ? 1
              : 0,
    );
  const nodeById = new Map(builtPlan.nodes.map((node) => [node.id, node]));
  const orderedNodes = topologicalOrder({ ...builtPlan, edges }).map((nodeId) => {
    const node = nodeById.get(nodeId);
    if (node === undefined) {
      throw new Error(`internal error: no compiled node "${nodeId}"`);
    }
    return node;
  });
  return { ...builtPlan, nodes: orderedNodes, edges };
}
