import { createHash } from 'node:crypto';

import { z } from 'zod';

import type { AnyNodeKind, NodeKind, PortType } from '../graph.js';
import { NodeKindRegistry } from '../registry.js';

import { plannedKindError } from './errors.js';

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
export function externalAssetKeyHash(key: string): string {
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
