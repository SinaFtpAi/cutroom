import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

import { z } from 'zod';

import type { CueAt, Edit, Preset, Segment } from '@cutroom/schema';

import { CutroomError, finding } from './findings.js';
import {
  GRAPH_KIND_NOT_IMPLEMENTED_CODE,
  buildPlan,
  outputAssetKey,
  topologicalOrder,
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
 * Story voice highpass cutoff in hertz (task P3.08): the Siavash story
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
 * master form (`loudnorm I=-14:TP=-1.5:LRA=11`, system/studio mix rule)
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
   * Absolute folder holding the caption fonts (`assets/fonts` of the
   * install), supplied by run wiring. Required to compile a preset
   * whose caption engine is `libass`: the compiler emits it into the
   * `encode-final` params, and refuses the compile instead of
   * emitting params the node would reject after upstream work
   * (task P3.08 review, finding 2). An empty or blank value counts
   * as missing (finding 5).
   */
  fontsDir?: string;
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
 * in and one out per kind so every plan is a valid chain. Memory and
 * machine-guard values here are provisional v0 declarations (section 9
 * of `architecture.md`); each kind's own task replaces them with
 * measured budgets when it implements the kind.
 */
interface PlannedKindPorts {
  /** Input port name and type. */
  input: { name: string; type: PortType };
  /** Output port name and type. */
  output: { name: string; type: PortType };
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

/** The provisional port table of every architecture section 5 kind. */
const PLANNED_KIND_PORTS: Record<string, PlannedKindPorts> = {
  ingest: {
    input: { name: 'source', type: 'video' },
    output: { name: 'video', type: 'video' },
    memoryMb: 512,
    decodes4k: true,
  },
  proxy: {
    input: { name: 'video', type: 'video' },
    output: { name: 'video', type: 'video' },
    memoryMb: 512,
  },
  transcribe: {
    input: { name: 'video', type: 'video' },
    output: { name: 'words', type: 'words' },
    memoryMb: 1024,
  },
  align: {
    input: { name: 'words', type: 'words' },
    output: { name: 'words', type: 'words' },
    memoryMb: 512,
  },
  'match-takes': {
    input: { name: 'words', type: 'words' },
    output: { name: 'words', type: 'words' },
    memoryMb: 512,
  },
  picks: {
    input: { name: 'words', type: 'words' },
    output: { name: 'words', type: 'words' },
    memoryMb: 256,
    humanGate: true,
  },
  // TODO(#P3.09|lane-b): the real cut-plan node takes video in and
  // produces timeline+report at 512 MB heavy, while this planned
  // table wires words in from the single chain above; fix when
  // P3.09 run wiring rewires the compiler to multi-input ports, so
  // compiled plans execute the real node (see the same TODO on
  // `createCutPlanNode` in `@cutroom/nodes`, task P3.08 review
  // finding 4). Memory and heavy already match the real node.
  'cut-plan': {
    input: { name: 'words', type: 'words' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 512,
    heavy: true,
  },
  'cut-reel': {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 1024,
    decodes4k: true,
  },
  punch: {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 1024,
  },
  'voice-clean': {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 1024,
  },
  'voice-enhance': {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 1024,
    gpu: 'optional',
  },
  tighten: {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 512,
  },
  grade: {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 1024,
    gpu: 'optional',
  },
  base: {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 1024,
  },
  // The matte chain passes the timeline through in v0 (one input, one
  // output per kind): `matte` and `head-track` refine the base timeline
  // in place, so `camera` still receives a timeline after them. The
  // real matte kinds (P4) declare their own matte ports when landed.
  matte: {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 4096,
    gpu: 'optional',
    heavy: true,
  },
  'head-track': {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 1024,
    gpu: 'optional',
  },
  camera: {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 1024,
  },
  reframe: {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'timeline', type: 'timeline' },
    memoryMb: 1024,
  },
  captions: {
    input: { name: 'timeline', type: 'timeline' },
    output: { name: 'captions', type: 'captions' },
    memoryMb: 512,
  },
  overlay: {
    input: { name: 'captions', type: 'captions' },
    output: { name: 'captions', type: 'captions' },
    memoryMb: 512,
  },
  // The v0 chain hands picture frames through the cue step: `cues`
  // emits a frames asset so a libass story (which skips the
  // HyperFrames compose chain in `declaredShape`) still wires
  // `music` after it, and a hyperframes story wires the same frames
  // into `compose-layers` (task P3.08 review round 2, finding 5).
  // The real kinds widen these ports when they land (P5/P6).
  cues: {
    input: { name: 'captions', type: 'captions' },
    output: { name: 'cues', type: 'frames' },
    memoryMb: 512,
  },
  'compose-layers': {
    input: { name: 'cues', type: 'frames' },
    output: { name: 'composition', type: 'composition' },
    memoryMb: 512,
  },
  'render-layer': {
    input: { name: 'composition', type: 'composition' },
    output: { name: 'frames', type: 'frames' },
    memoryMb: 2048,
    heavy: true,
  },
  composite: {
    input: { name: 'frames', type: 'frames' },
    output: { name: 'frames', type: 'frames' },
    memoryMb: 2048,
    heavy: true,
  },
  music: {
    input: { name: 'frames', type: 'frames' },
    output: { name: 'audio', type: 'audio' },
    memoryMb: 512,
  },
  sfx: {
    input: { name: 'audio', type: 'audio' },
    output: { name: 'audio', type: 'audio' },
    memoryMb: 512,
  },
  mix: {
    input: { name: 'audio', type: 'audio' },
    output: { name: 'audio', type: 'audio' },
    memoryMb: 1024,
  },
  loudness: {
    input: { name: 'audio', type: 'audio' },
    output: { name: 'audio', type: 'audio' },
    memoryMb: 512,
  },
  encode: {
    input: { name: 'audio', type: 'audio' },
    output: { name: 'video', type: 'video' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
  },
  // The P3.08 story finish kinds keep the v0 chain carrying audio from
  // `sfx` into `encode-final` (which turns it back into the delivered
  // video), so compiled plans stay valid chains. The real nodes in
  // `@cutroom/nodes` take the video file instead (encode-final also
  // takes the `captionsAss` script asset): audio-chain copies the
  // picture and chains its audio, encode-final encodes both streams.
  // TODO(#P3.09|lane-b): rewire these planned ports to the real video
  // ports (`audio-chain` video in, `encode-final` video plus
  // `captionsAss` in) and wire `captionsAss` from the captions node
  // output; fix when P3.09 run wiring lands multi-input compiler
  // chains (the same deferred rewire the cut-plan TODO above
  // records), with Files expanded to this file and the two node
  // files by the P3.08 fix round (root acceptance pending as R-15).
  // The audio shots half of that rewire is already landed in the
  // nodes: the compiler emits the `declaredShots` blueprint and the
  // audio-chain node recomputes spans from the measured timeline
  // when its `timeline` input is wired (task P3.08 fix round,
  // finding 3), so the rewire only has to wire the ports.
  'audio-chain': {
    input: { name: 'audio', type: 'audio' },
    output: { name: 'audio', type: 'audio' },
    memoryMb: 1024,
    heavy: true,
  },
  'encode-final': {
    input: { name: 'audio', type: 'audio' },
    output: { name: 'video', type: 'video' },
    memoryMb: 2048,
    heavy: true,
    decodes4k: true,
  },
  'export-qa': {
    input: { name: 'video', type: 'video' },
    output: { name: 'report', type: 'report' },
    memoryMb: 512,
  },
  'cue-qa': {
    input: { name: 'report', type: 'report' },
    output: { name: 'report', type: 'report' },
    memoryMb: 512,
  },
  stills: {
    input: { name: 'report', type: 'report' },
    output: { name: 'image', type: 'image' },
    memoryMb: 1024,
  },
  'contact-sheet': {
    input: { name: 'image', type: 'image' },
    output: { name: 'image', type: 'image' },
    memoryMb: 512,
  },
  cover: {
    input: { name: 'image', type: 'image' },
    output: { name: 'image', type: 'image' },
    memoryMb: 512,
  },
  'review-pack': {
    input: { name: 'image', type: 'image' },
    output: { name: 'report', type: 'report' },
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
    inputs: { [ports.input.name]: ports.input.type },
    outputs: { [ports.output.name]: ports.output.type },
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
function rateFromFps(fps: number): Rate {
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
function sourceAssetKey(pathAsWritten: string): string {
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
 * spans themselves are NOT emitted any more (task P3.08 fix round):
 * measured cut-plan edges supersede declared boundaries at run
 * time, and the audio-chain node recomputes spans from the measured
 * timeline (its `declaredShots` blueprint below). This declared
 * tiling survives only as the compile-time fade-fit proof, mirroring
 * the node's refusal before any upstream work runs. Shots at or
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
): { startFrame: number; endFrame: number }[] {
  const shots: { startFrame: number; endFrame: number }[] = [];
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
    // the following span, so a fade-fit refusal names the shot to fix.
    const boundaries: { frame: number; keyPath: string }[] = [
      { frame: effectiveStartFrame, keyPath: `segments[${String(segmentIndex)}]` },
    ];
    segment.shots.forEach((shot, shotIndex) => {
      if (shot.startFrame > effectiveStartFrame && shot.startFrame < effectiveEndFrame) {
        boundaries.push({
          frame: shot.startFrame,
          keyPath: `segments[${String(segmentIndex)}].shots[${String(shotIndex)}].at`,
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
function nodeParams(kind: string, context: NodeParamsContext): Record<string, unknown> {
  const { edit, preset, rate, editDir, compiledSegments, sourcePathsById } = context;
  const { cut, transcribe, sound, matte, captions, graphics, review, grade, camera, format } =
    preset;
  const master = sound.master;
  const bed = sound.bed;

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
      return {
        engine: transcribe.engine,
        ...(transcribe.model === undefined ? {} : { model: transcribe.model }),
        align: transcribe.align ?? true,
        language: preset.language.ui,
        ...(edit.script === undefined ? {} : { scriptPath: resolveEditPath(editDir, edit.script) }),
      };
    case 'align':
      return { rate: rateParam };
    case 'match-takes':
      return {
        ...(edit.script === undefined ? {} : { scriptPath: resolveEditPath(editDir, edit.script) }),
        takes: edit.takes === undefined ? { from: 'auto' } : { from: edit.takes.from },
      };
    case 'picks':
      return {
        choicesPath:
          edit.choices === undefined
            ? resolveEditPath(editDir, 'edit/choices.json')
            : resolveEditPath(editDir, edit.choices),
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
      return { rate: rateParam };
    case 'voice-clean':
      return { engine: sound.voice.clean };
    case 'voice-enhance':
      return { rate: rateParam };
    case 'tighten':
      return {
        gapFrames: durationPairToFrames(cut.gap_s, rate),
        joinFadeFrames: durationToFrames(cut.join_fade_s, rate),
      };
    case 'grade':
      return {
        input: grade.input,
        lut: grade.lut,
        look: grade.look,
        skinCheck: grade.skin_check,
      };
    case 'base':
      return {
        format: {
          width: format.width,
          height: format.height,
          fps: rate.num / rate.den,
        },
      };
    case 'matte':
      return {
        engine: matte.engine,
        device: matte.device,
        erodePx: matte.erode_px,
        featherPx: matte.feather_px,
      };
    case 'head-track':
      return { anchor: camera.anchor };
    case 'camera':
      return {
        layouts: camera.layouts,
        drift: {
          rate: camera.drift.rate,
          cap: camera.drift.cap,
        },
        anchor: camera.anchor,
      };
    case 'reframe':
      return { rate: rateParam };
    case 'captions':
      return {
        engine: captions.engine,
        style: captions.style,
        font: captions.font,
        weight: captions.weight,
        words: captions.words,
        position: captions.position,
        ...(captions.highlights === undefined ? {} : { highlights: captions.highlights }),
        overrides: edit.captions?.overrides ?? {},
      };
    case 'overlay':
      return { rate: rateParam };
    case 'cues':
      return {
        cues: (edit.cues ?? []).map((cue) => ({
          block: cue.block,
          at: compileAnchor(cue.at, rate),
          layer: cue.layer,
          ...(cue.vars === undefined ? {} : { vars: cue.vars }),
        })),
        markers: (edit.markers ?? []).map((marker) => ({
          name: marker.name,
          frame: secondsToFrame(marker.at, rate, 'nearest'),
        })),
        palette: graphics.palette,
        safeZone: graphics.safe_zone,
      };
    case 'compose-layers':
      return { blocks: graphics.blocks, palette: graphics.palette };
    case 'render-layer':
      return { rate: rateParam };
    case 'composite':
      return { rate: rateParam };
    case 'music':
      return {
        underVoiceLu: bed.under_voice_lu,
        highpassHz: bed.highpass_hz,
        ...(edit.sound?.bed === undefined
          ? {}
          : {
              bedPath: resolveEditPath(editDir, edit.sound.bed.path),
              ...(edit.sound.bed.section === undefined
                ? {}
                : {
                    sectionFrames: {
                      startFrame: secondsToFrame(edit.sound.bed.section[0], rate, 'nearest'),
                      endFrame: secondsToFrame(edit.sound.bed.section[1], rate, 'nearest'),
                    },
                  }),
            }),
      };
    case 'sfx':
      return {
        sfx: (edit.sound?.sfx ?? []).map((effect) => ({
          at: compileAnchor(effect.at, rate),
          sound: effect.sound,
          gainDb: effect.gain_db,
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
    case 'mix':
      return { rate: rateParam };
    case 'loudness':
      return {
        master: {
          lufs: master.lufs,
          truePeakDb: master.true_peak,
          limiter: master.limiter,
        },
      };
    case 'encode':
      return {
        format: format.export,
        exports: (edit.export ?? []).map((entry) =>
          typeof entry === 'string' ? entry : entry.preset,
        ),
      };
    case 'encode-final': {
      // Fail early (constitution C4): an export profile the node does
      // not implement, or a libass engine without the fonts directory
      // run wiring must pass, refuses the compile here instead of
      // failing CR-E3003 after all upstream work (finding 2 and 6).
      if (format.export !== 'story' && format.export !== 'reel') {
        throw compileError(
          `Export profile "${format.export}" is not implemented by the final encode.`,
          'Set format.export to story or reel in the preset.',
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
      };
    }
    case 'export-qa':
      return {
        format: { width: format.width, height: format.height },
        master: { lufs: master.lufs, truePeakDb: master.true_peak },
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
          id: entry.id.replaceAll('source-A', `source-${sourceId}`),
          kind: entry.kind,
          sourceId,
        });
      }
    }
  }
  return concrete;
}

/**
 * The node a chain position wires from: its id (for the asset key) and
 * its kind (for the output port that key names).
 */
interface ChainPredecessor {
  /** Preceding node id. */
  nodeId: string;
  /** Preceding node kind. */
  kind: string;
}

/**
 * Wires expanded shape entries into node specs: per-source entries
 * chain within their own source, then the single chain continues from
 * the last per-source node, because v0 kinds declare one input port
 * (see {@link PLANNED_KIND_PORTS}). Every node wires its declared
 * input to the predecessor's output asset key
 * ({@link outputAssetKey}, ruling LA-7), except each per-source
 * `ingest`, which wires the external source asset. This helper runs
 * long because predecessor bookkeeping differs for per-source and
 * single nodes, so splitting it would duplicate the wiring below.
 *
 * @param entries - Declared shape entries in order.
 * @param sourcesById - Sources by id.
 * @param sourceIds - Source ids in edit order.
 * @param context - Params context shared by every node.
 * @returns The node specs in declared order, plus fan-in edges from
 *   every per-source terminal node to the first shared node, so no
 *   used source drops out of the shared chain's ancestry (R5b P1
 *   major 1). The v0 kinds declare one input port, so the shared node
 *   still wires its input from the last source; the extra edges make
 *   the executor wait for every source and keep every source
 *   reachable from the targets.
 */
function wireChain(
  entries: readonly CompileShapeEntry[],
  sourcesById: ReadonlyMap<string, { id: string; path: string }>,
  sourceIds: readonly string[],
  context: Omit<NodeParamsContext, 'sourceId' | 'resolvedSourcePath'>,
): { nodes: NodeSpec<unknown>[]; fanInEdges: [from: string, to: string][] } {
  const nodes: NodeSpec<unknown>[] = [];
  const fanInEdges: [from: string, to: string][] = [];
  const previousBySource = new Map<string, ChainPredecessor>();
  let previousSingle: ChainPredecessor | undefined;
  let lastTemplated: ChainPredecessor | undefined;
  let sawSingleNode = false;

  /** Wires one concrete node after its chain predecessor. */
  const pushNode = (concrete: ConcreteNode): void => {
    const ports = plannedPorts(concrete.kind);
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
    let inputAssetKey: string;
    if (concrete.kind === 'ingest' && source !== undefined) {
      inputAssetKey = sourceAssetKey(source.path);
    } else {
      const predecessor =
        concrete.sourceId === undefined
          ? (previousSingle ?? lastTemplated)
          : previousBySource.get(concrete.sourceId);
      if (predecessor === undefined) {
        throw new Error(`internal error: chain node "${concrete.id}" has no predecessor`);
      }
      inputAssetKey = outputAssetKey(
        predecessor.nodeId,
        plannedPorts(predecessor.kind).output.name,
      );
    }
    nodes.push({
      id: concrete.id,
      kind: concrete.kind,
      params,
      inputs: { [ports.input.name]: inputAssetKey },
    });
    const current: ChainPredecessor = { nodeId: concrete.id, kind: concrete.kind };
    if (concrete.sourceId === undefined && !sawSingleNode) {
      // First shared node: fan in every per-source terminal recorded
      // so far, in edit order, so earlier sources stay ancestors of
      // the downstream chain instead of only the last one feeding it.
      for (const fanInSourceId of sourceIds) {
        const terminal = previousBySource.get(fanInSourceId);
        if (terminal !== undefined) {
          fanInEdges.push([terminal.nodeId, concrete.id]);
        }
      }
      sawSingleNode = true;
    }
    if (concrete.sourceId === undefined) {
      previousSingle = current;
    } else {
      previousBySource.set(concrete.sourceId, current);
      lastTemplated = current;
    }
  };

  for (const concrete of expandEntries(entries, sourceIds)) {
    pushNode(concrete);
  }
  return { nodes, fanInEdges };
}

/**
 * Selects the declared shape entries for one edit kind and preset
 * (architecture section 5): a reel takes the takes gate and the matte
 * chain, a story skips both unless turned on. The preset turns the
 * matte chain on through `matte.enabled` for either kind, so a reel
 * preset that disables the matte drops it too. No preset key switches
 * the takes gate in v0, so a story turns it on only through an explicit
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
 *
 * @param edit - Edit spec being compiled.
 * @param preset - Complete resolved preset.
 * @returns Shape entries in execution order.
 */
function declaredShape(edit: Edit, preset: CompletePreset): CompileShapeEntry[] {
  const matteEnabled = preset.matte.enabled;
  const alignEnabled = preset.transcribe.align ?? true;
  if (edit.kind === 'reel') {
    // A reel keeps its pre-P3.08 shape here: alignment dropping is a
    // story option only (task P3.08 review, finding 8), so no align
    // filter applies to reels.
    return compileReelShape
      .filter((entry) => matteEnabled || (entry.kind !== 'matte' && entry.kind !== 'head-track'))
      .map((entry) => ({ id: entry.id, kind: entry.kind }));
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
    entries.push({ id: entry.id, kind: entry.kind });
    if (entry.kind === 'align' && wantsTakesGate) {
      entries.push({ id: 'match-takes', kind: 'match-takes' });
      entries.push({ id: 'picks', kind: 'picks' });
    }
    if (entry.kind === 'base' && matteEnabled) {
      entries.push({ id: 'matte', kind: 'matte' });
      entries.push({ id: 'head-track', kind: 'head-track' });
    }
  }
  return alignEnabled ? entries : entries.filter((entry) => entry.kind !== 'align');
}

/**
 * Compiles an edit spec plus its resolved preset into a run plan (task
 * P1.11): seconds become frames once at the preset rate, paths resolve
 * relative to the edit, node specs follow the declared story or reel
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

  const entries = declaredShape(edit, preset);
  const sourcePathsById = new Map<string, string>();
  for (const sourceId of sourceIds) {
    const source = sourcesById.get(sourceId);
    if (source !== undefined) {
      sourcePathsById.set(sourceId, resolveEditPath(options.editDir, source.path));
    }
  }
  const { nodes, fanInEdges } = wireChain(entries, sourcesById, sourceIds, {
    edit,
    preset,
    rate,
    editDir: options.editDir,
    compiledSegments,
    sourcePathsById,
    ...(options.fontsDir === undefined ? {} : { fontsDir: options.fontsDir }),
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
  }
  const builtPlan = buildPlan(nodes, plannedRegistry, {
    externalAssets: [...externalAssetByKey.values()],
    targets: [lastNode.id],
  });
  if (fanInEdges.length === 0) {
    return builtPlan;
  }
  // The one-input-per-kind wiring can only name one fanned-in source
  // in the shared node's input, so the remaining fan-in lives in the
  // edge list: the executor then waits for every per-source terminal
  // before the shared chain starts, and reachability from every used
  // source to the targets holds. Duplicate edges (the wired last
  // source) collapse, and the merged edge list is revalidated as a
  // DAG in the same sorted order buildPlan returns.
  const edgeKeys = new Set(
    builtPlan.edges.map(([fromNodeId, toNodeId]) => `${fromNodeId}\u0000${toNodeId}`),
  );
  for (const [fromNodeId, toNodeId] of fanInEdges) {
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
  const planWithFanIn: Plan = { ...builtPlan, edges };
  topologicalOrder(planWithFanIn);
  return planWithFanIn;
}
