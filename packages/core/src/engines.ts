import { readdirSync, readFileSync } from 'node:fs';
import { cpus, hostname } from 'node:os';
import { join } from 'node:path';

import { isPlainRecord } from './plain-record.js';

/**
 * The engine registry (task P8.01, architecture section 15): one
 * {@link EngineSpec} per engine the tools already run, grouped by node
 * kind. The first entry listed for a node kind is that kind's registry
 * default, so `doctor` and the `device: auto` fallback stay stable
 * without a separate default flag the frozen section 15 shape does not
 * carry. Later P8 tasks register their new engines here (P8.04 added
 * the CTranslate2 int8 transcribe engine below).
 *
 * Internal single-implementation nodes are registered under the name of
 * the implementation that runs today (`ffmpeg`, `hyperframes`, or the
 * kind's own name) with licence `internal`, because every section 5
 * node must have an entry for `doctor` to list. Licence lint skips
 * `internal`: it is Cutwright's own code, not a third-party engine whose
 * licence the allow list judges.
 */

/**
 * Compute devices an engine can run on (architecture section 15).
 */
export type EngineDevice = 'cpu' | 'cuda' | 'openvino';

/**
 * Runtimes an engine can run under (architecture section 15).
 */
export type EngineRuntime =
  'torch' | 'onnxruntime' | 'openvino' | 'ctranslate2' | 'ffmpeg' | 'mediapipe' | 'none';

/**
 * The quality check `cutwright bench` (P8.02) scores an engine against
 * its reference: a metric name, the threshold that metric must meet,
 * and what the reference is (`against` names a reference engine or a
 * fixture). The threshold values below are the starting points the
 * phase plan already names (word times within 20 ms for align, matte
 * alpha agreement for matte, head centre within 12 px); bench reads
 * them from here instead of hard-coding its own numbers.
 */
export interface EngineQualitySpec {
  /** Quality metric name the bench measures for this engine. */
  metric: string;
  /** Threshold the metric must meet for the engine to pass. */
  threshold: number;
  /** Reference engine name or fixture the metric compares against. */
  against: string;
}

/**
 * One engine a node kind can run (architecture section 15, frozen).
 */
export interface EngineSpec {
  /** Node kind this engine belongs to, such as `transcribe`. */
  node: string;
  /** Engine name presets use in `nodes.<kind>.engine`. */
  name: string;
  /** Licence of the engine code and model, or `internal` for Cutwright code. */
  licence: string;
  /** Devices this engine supports, in preference order for reporting. */
  devices: EngineDevice[];
  /** Runtime the engine runs under. */
  runtime: EngineRuntime;
  /** Quality check the bench scores this engine against. */
  quality: EngineQualitySpec;
}

/**
 * One engine result inside a bench report (`bench/<host>.json`, written
 * by `cutwright bench` in P8.02). `qualityPass` is the bench's verdict
 * from the engine's {@link EngineQualitySpec}; resolution here trusts
 * that explicit verdict and never re-derives it from raw numbers.
 */
export interface BenchEngineEntry {
  /** Node kind the entry benched. */
  node: string;
  /** Engine name that was benched. */
  engine: string;
  /** Device the entry benched on, when recorded. */
  device?: EngineDevice | undefined;
  /** True when the entry passed its engine quality check. */
  qualityPass?: boolean | undefined;
  /**
   * Frames (or stills) the bench run processed, when recorded: the
   * unit-count a per-frame CPU cost estimate divides the wall time
   * by, so a beat estimate never invents its own frame field.
   */
  inputFrames?: number | undefined;
  /** Name of the quality metric the bench measured. */
  qualityMetric?: string | undefined;
  /** Measured quality metric value. */
  qualityValue?: number | undefined;
  /** Wall time in seconds for the bench run. */
  wallTimeSeconds?: number | undefined;
  /** CPU time in seconds for the bench run. */
  cpuTimeSeconds?: number | undefined;
  /** Peak resident memory in megabytes for the bench run. */
  peakRssMb?: number | undefined;
  /** Output size in bytes for the bench run. */
  outputBytes?: number | undefined;
}

/**
 * A parsed bench report for one host (`bench/<host>.json`).
 */
export interface BenchReport {
  /** Host key the report was measured on (hostname plus CPU model). */
  host: string;
  /** ISO timestamp of the bench run, when the report carries one. */
  generatedAt?: string | undefined;
  /** One result per engine and device that was benched. */
  entries: BenchEngineEntry[];
}

/**
 * Builds the bench host key of one machine: its hostname plus its CPU
 * model (task P8.02 writes `bench/<host>.json` under this same key, and
 * P8.01 resolution, doctor and lint all read only the report whose
 * host equals it). The two parts are trimmed and joined with `--`; an
 * empty part is dropped, and `unknown-host` stands when both are empty,
 * so the key is never empty. Called with no arguments it reads this
 * machine through `node:os`; tests pass explicit parts instead.
 *
 * @param hostnameValue - Machine hostname, defaults to `os.hostname()`.
 * @param cpuModel - CPU model name, defaults to the first CPU's model.
 * @returns The host key, such as `my-host--My CPU 3000`.
 */
export function benchHostKey(
  hostnameValue: string = hostname(),
  cpuModel: string = cpus()[0]?.model ?? '',
): string {
  const parts = [hostnameValue.trim(), cpuModel.trim()].filter((part) => part !== '');
  return parts.length > 0 ? parts.join('--') : 'unknown-host';
}

/** Where an {@link EngineChoice} came from. */
export type EngineChoiceSource = 'preset' | 'bench' | 'registry-default';

/**
 * The engine and device resolved for one node kind, with the reason in
 * plain words for `doctor` to print: what was chosen and why it was
 * chosen (preset choice, this host's bench result, or registry default).
 */
export interface EngineChoice {
  /** Node kind the choice is for. */
  node: string;
  /** Chosen engine name. */
  engine: string;
  /** Full registry spec of the chosen engine. */
  spec: EngineSpec;
  /** Chosen compute device. */
  device: EngineDevice;
  /** Runtime of the chosen engine. */
  runtime: EngineRuntime;
  /** Licence of the chosen engine. */
  licence: string;
  /** Where the choice came from. */
  source: EngineChoiceSource;
  /** One sentence saying why this engine and device were chosen. */
  reason: string;
}

/**
 * Input of {@link resolveEngineChoice}: the preset selection for one
 * node kind plus the registry and bench evidence to resolve it against.
 */
export interface ResolveEngineChoiceInput {
  /** Node kind to resolve an engine for. */
  node: string;
  /** Preset `nodes.<kind>.engine`, when the preset names one. */
  engine?: string | undefined;
  /** Preset `nodes.<kind>.device`; `auto` and unset both consult bench. */
  device?: string | undefined;
  /** Registry to resolve against; {@link ENGINE_REGISTRY} by default. */
  registry?: readonly EngineSpec[] | undefined;
  /** Bench report for one host, when one has been measured. */
  bench?: BenchReport | null | undefined;
  /** Host key the bench report must match to be consulted. */
  host?: string | undefined;
}

/**
 * Quality spec of internal single-implementation engines: the bench
 * pass for them is that a run on the synthetic fixture produces its
 * output at all, since deterministic internal nodes have no score to
 * compare against a reference engine.
 */
const INTERNAL_QUALITY: EngineQualitySpec = {
  metric: 'output_produced',
  threshold: 1,
  against: 'synthetic fixture',
};

/**
 * Builds one internal engine spec whose implementation runs as
 * Cutwright code itself (licence `internal`).
 *
 * @param node - Node kind name.
 * @param name - Engine name, defaulting to the kind's own name.
 * @returns The engine spec.
 */
function internalEngine(node: string, name: string = node): EngineSpec {
  return {
    node,
    name,
    licence: 'internal',
    devices: ['cpu'],
    runtime: 'none',
    quality: INTERNAL_QUALITY,
  };
}

/**
 * Builds one ffmpeg-driven engine spec (the node shells out to the
 * system ffmpeg as a separate program, constitution C6).
 *
 * @param node - Node kind name.
 * @param name - Engine name, defaulting to `ffmpeg`.
 * @returns The engine spec.
 */
function ffmpegEngine(node: string, name?: string): EngineSpec {
  return {
    node,
    name: name ?? 'ffmpeg',
    licence: 'internal',
    devices: ['cpu'],
    runtime: 'ffmpeg',
    quality: INTERNAL_QUALITY,
  };
}

/**
 * Builds one external model engine spec with its measured quality gate.
 *
 * @param node - Node kind name.
 * @param name - Engine name presets use.
 * @param licence - SPDX-style licence of the engine and its model.
 * @param devices - Devices the engine supports.
 * @param runtime - Runtime the engine runs under.
 * @param quality - Quality spec the bench scores it against.
 * @returns The engine spec.
 */
function modelEngine(
  node: string,
  name: string,
  licence: string,
  devices: EngineDevice[],
  runtime: EngineRuntime,
  quality: EngineQualitySpec,
): EngineSpec {
  return { node, name, licence, devices, runtime, quality };
}

/** Word-error-rate quality gate shared by the transcribe engines. */
const TRANSCRIBE_QUALITY: EngineQualitySpec = {
  metric: 'word_error_rate',
  threshold: 0.15,
  against: 'reference transcript fixture',
};

/** Signal-to-noise improvement gate shared by the voice engines. */
const VOICE_QUALITY: EngineQualitySpec = {
  metric: 'snr_improvement_db',
  threshold: 5,
  against: 'noisy speech fixture',
};

/**
 * Every engine the tools already run, grouped by node kind in
 * architecture section 5 order (the `segment` and `depth` tools of
 * factory section 8 follow, since they run today behind the bridge
 * even though their node kinds land with P8.10). The first entry per
 * node kind is the registry default. Banned engines stay out: no RVM
 * (GPL-3.0), no MODNet (licence unverified), no MMAudio weights
 * (non-commercial), no Depth Anything Base or Large (non-commercial).
 */
export const ENGINE_REGISTRY: readonly EngineSpec[] = [
  ffmpegEngine('ingest'),
  ffmpegEngine('proxy'),
  modelEngine('transcribe', 'taraneh', 'MIT', ['cpu', 'cuda'], 'torch', TRANSCRIBE_QUALITY),
  // The CPU decode of the same Taraneh checkpoint (task P8.04): int8
  // CTranslate2 weights recorded in scripts/models.json. It is not the
  // registry default (taraneh above stays first): the Python bridge
  // does not route CPU runs to it until the @real acceptance (WER
  // within 1 point of float, at least 2x decode and end-to-end speed
  // on the same fixtures, plus a passing bench entry) is measured.
  // It stays registered so an explicit preset or a passing bench
  // entry on this host can select it.
  modelEngine('transcribe', 'taraneh-ct2-int8', 'MIT', ['cpu'], 'ctranslate2', TRANSCRIBE_QUALITY),
  modelEngine('transcribe', 'whisper', 'MIT', ['cpu', 'cuda'], 'torch', TRANSCRIBE_QUALITY),
  modelEngine('transcribe', 'gemini', 'proprietary', ['cpu'], 'none', TRANSCRIBE_QUALITY),
  modelEngine('align', 'wav2vec2-persian-ctc', 'Apache-2.0', ['cpu', 'cuda'], 'torch', {
    metric: 'words_within_20ms_ratio',
    threshold: 0.99,
    against: 'whisperx reference alignment',
  }),
  internalEngine('match-takes', 'takepick'),
  internalEngine('picks'),
  internalEngine('cut-plan'),
  ffmpegEngine('cut-reel'),
  ffmpegEngine('punch'),
  modelEngine('voice-clean', 'deepfilternet', 'MIT', ['cpu'], 'torch', VOICE_QUALITY),
  ffmpegEngine('voice-clean', 'ffmpeg-eq'),
  modelEngine(
    'voice-enhance',
    'mossformer2',
    'Apache-2.0',
    ['cpu', 'cuda'],
    'torch',
    VOICE_QUALITY,
  ),
  internalEngine('tighten'),
  ffmpegEngine('grade'),
  ffmpegEngine('finish'),
  ffmpegEngine('base'),
  modelEngine('matte', 'mattehq', 'MIT', ['cpu', 'cuda'], 'torch', {
    metric: 'alpha_iou',
    threshold: 0.9,
    against: 'reference matte fixture',
  }),
  modelEngine('head-track', 'mediapipe-face', 'Apache-2.0', ['cpu'], 'mediapipe', {
    metric: 'head_centre_error_px',
    threshold: 12,
    against: 'annotated head fixture',
  }),
  modelEngine('head-track', 'matte-head', 'internal', ['cpu'], 'none', {
    metric: 'head_centre_error_px',
    threshold: 12,
    against: 'annotated head fixture',
  }),
  internalEngine('camera'),
  internalEngine('reframe'),
  modelEngine('captions', 'hyperframes', 'Apache-2.0', ['cpu'], 'none', INTERNAL_QUALITY),
  ffmpegEngine('captions', 'libass'),
  ffmpegEngine('overlay'),
  internalEngine('cues'),
  modelEngine('compose-layers', 'hyperframes', 'Apache-2.0', ['cpu'], 'none', INTERNAL_QUALITY),
  modelEngine('render-layer', 'hyperframes', 'Apache-2.0', ['cpu'], 'none', INTERNAL_QUALITY),
  ffmpegEngine('composite'),
  internalEngine('music'),
  internalEngine('sfx'),
  ffmpegEngine('mix'),
  ffmpegEngine('loudness'),
  ffmpegEngine('encode', 'libx264'),
  ffmpegEngine('audio-chain'),
  ffmpegEngine('encode-final'),
  ffmpegEngine('chapters'),
  ffmpegEngine('thumbnail'),
  ffmpegEngine('export-qa', 'export-qa'),
  internalEngine('cue-qa'),
  ffmpegEngine('stills'),
  ffmpegEngine('contact-sheet'),
  internalEngine('cover'),
  internalEngine('review-pack'),
  modelEngine('segment', 'sam2.1-large', 'Apache-2.0', ['cpu', 'cuda'], 'torch', {
    metric: 'mask_iou',
    threshold: 0.9,
    against: 'reference mask fixture',
  }),
  modelEngine('depth', 'video-depth-anything-small', 'Apache-2.0', ['cpu', 'cuda'], 'torch', {
    metric: 'depth_absrel_max',
    threshold: 0.2,
    against: 'reference depth fixture',
  }),
];

/**
 * Node kinds that have at least one registry entry, sorted by name so
 * `doctor` and lint iterate them in the same order on every machine.
 */
export const ENGINE_NODES: readonly string[] = [
  ...new Set(ENGINE_REGISTRY.map((spec) => spec.node)),
].sort();

/**
 * Lists the engines registered for one node kind, registry order first
 * (the first entry is the kind's registry default).
 *
 * @param node - Node kind name.
 * @param registry - Registry to search; {@link ENGINE_REGISTRY} by default.
 * @returns The kind's engine specs, possibly empty.
 */
export function enginesForNode(
  node: string,
  registry: readonly EngineSpec[] = ENGINE_REGISTRY,
): EngineSpec[] {
  return registry.filter((spec) => spec.node === node);
}

/**
 * Finds one named engine of a node kind in a registry.
 *
 * @param node - Node kind name.
 * @param name - Engine name to find.
 * @param registry - Registry to search; {@link ENGINE_REGISTRY} by default.
 * @returns The matching spec, or undefined when the name is unknown.
 */
export function findEngine(
  node: string,
  name: string,
  registry: readonly EngineSpec[] = ENGINE_REGISTRY,
): EngineSpec | undefined {
  return registry.find((spec) => spec.node === node && spec.name === name);
}

/**
 * Returns the registry default engine of a node kind: its first entry
 * in registry order.
 *
 * @param node - Node kind name.
 * @param registry - Registry to search; {@link ENGINE_REGISTRY} by default.
 * @returns The default spec, or undefined when the kind has no entry.
 */
export function defaultEngineForNode(
  node: string,
  registry: readonly EngineSpec[] = ENGINE_REGISTRY,
): EngineSpec | undefined {
  return enginesForNode(node, registry)[0];
}

/**
 * Returns the registry default device of an engine: `cpu` when the
 * engine supports it (CPU-first, constitution C9), else its first
 * listed device.
 *
 * @param spec - Engine spec to choose a device for.
 * @returns The default device.
 */
export function defaultDeviceForEngine(spec: EngineSpec): EngineDevice {
  return spec.devices.includes('cpu') ? 'cpu' : (spec.devices[0] ?? 'cpu');
}

/**
 * Reads one finite numeric field of a bench entry, ignoring anything
 * else: a bench file is measured data, and a malformed number must
 * never be trusted as a timing.
 *
 * @param record - Bench entry record.
 * @param key - Field name to read.
 * @returns The finite number, or undefined.
 */
function benchNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value: unknown = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Parses one bench entry record, or returns undefined when it does not
 * name a node and an engine. The `passed` alias is accepted beside
 * `qualityPass` so a report written before the canonical field name
 * settled still reads.
 *
 * @param value - Parsed JSON value of one entry.
 * @returns The normalized entry, or undefined when unusable.
 */
function parseBenchEntry(value: unknown): BenchEngineEntry | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const node: unknown = value.node;
  const engine: unknown = value.engine;
  if (
    typeof node !== 'string' ||
    node.trim() === '' ||
    typeof engine !== 'string' ||
    engine.trim() === ''
  ) {
    return undefined;
  }
  const device: unknown = value.device;
  const qualityPassValue: unknown = value.qualityPass ?? value.passed;
  return {
    node,
    engine,
    ...(device === 'cpu' || device === 'cuda' || device === 'openvino' ? { device } : {}),
    ...(typeof qualityPassValue === 'boolean' ? { qualityPass: qualityPassValue } : {}),
    ...(benchNumber(value, 'inputFrames') !== undefined
      ? { inputFrames: benchNumber(value, 'inputFrames') }
      : {}),
    ...(typeof value.qualityMetric === 'string' ? { qualityMetric: value.qualityMetric } : {}),
    ...(benchNumber(value, 'qualityValue') !== undefined
      ? { qualityValue: benchNumber(value, 'qualityValue') }
      : {}),
    ...(benchNumber(value, 'wallTimeSeconds') !== undefined
      ? { wallTimeSeconds: benchNumber(value, 'wallTimeSeconds') }
      : {}),
    ...(benchNumber(value, 'cpuTimeSeconds') !== undefined
      ? { cpuTimeSeconds: benchNumber(value, 'cpuTimeSeconds') }
      : {}),
    ...(benchNumber(value, 'peakRssMb') !== undefined
      ? { peakRssMb: benchNumber(value, 'peakRssMb') }
      : {}),
    ...(benchNumber(value, 'outputBytes') !== undefined
      ? { outputBytes: benchNumber(value, 'outputBytes') }
      : {}),
  };
}

/**
 * Parses bench report data (`bench/<host>.json`) into a
 * {@link BenchReport}. The canonical shape P8.02 writes is
 * `{host, generatedAt, entries}`; the `results` and `engines` array
 * names are accepted as aliases, and a bare entry array reads with an
 * empty host. Malformed entries are dropped, and a document with no
 * usable entry refuses instead of masquerading as an empty bench.
 *
 * @param data - Parsed JSON value of a bench report file.
 * @returns The normalized report, or undefined when nothing usable reads.
 */
export function parseBenchReport(data: unknown): BenchReport | undefined {
  let host = '';
  let generatedAt: string | undefined;
  let rawEntries: unknown[] | undefined;
  if (Array.isArray(data)) {
    rawEntries = data;
  } else if (isPlainRecord(data)) {
    if (typeof data.host === 'string') {
      host = data.host;
    }
    if (typeof data.generatedAt === 'string') {
      generatedAt = data.generatedAt;
    }
    const candidate: unknown = data.entries ?? data.results ?? data.engines;
    if (Array.isArray(candidate)) {
      rawEntries = candidate;
    }
  }
  if (rawEntries === undefined) {
    return undefined;
  }
  const entries = rawEntries
    .map((entry) => parseBenchEntry(entry))
    .filter((entry): entry is BenchEngineEntry => entry !== undefined);
  if (entries.length === 0) {
    return undefined;
  }
  return { host, ...(generatedAt === undefined ? {} : { generatedAt }), entries };
}

/**
 * Loads the first usable bench report in a bench folder
 * (`bench/<host>.json` files, sorted by file name for a stable pick
 * when several hosts' reports sit beside each other). A missing
 * folder or a folder of unusable files reads as undefined, which
 * callers treat as "no bench measured yet" and fall back to the
 * registry defaults. When the caller names a host (the CLI passes
 * {@link benchHostKey} of this machine), only a report for that host
 * is returned: another host's bench file sitting beside it is
 * skipped, never taken as this host's verdict. Without a host the
 * loader keeps its original first-usable behaviour for unit callers
 * that already filtered the report themselves.
 *
 * @param benchDir - Folder holding `bench/<host>.json` reports.
 * @param host - Host key of this machine, when the caller knows it.
 * @returns The first parsed report for the host, or undefined.
 */
export function loadBenchReportFromDir(benchDir: string, host?: string): BenchReport | undefined {
  let fileNames: string[];
  try {
    fileNames = readdirSync(benchDir)
      .filter((fileName) => fileName.endsWith('.json'))
      .sort();
  } catch {
    return undefined;
  }
  for (const fileName of fileNames) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(benchDir, fileName), 'utf8'));
      const report = parseBenchReport(parsed);
      if (report !== undefined && benchMatchesHost(report, host)) {
        return report;
      }
    } catch {
      // One corrupt bench file must not hide a usable sibling report.
      continue;
    }
  }
  return undefined;
}

/**
 * Whether a bench report may be consulted for a host: a report whose
 * host is known must name this host, while a report without a host
 * (a bare entry array) or a caller that does not name a host takes
 * the report as given.
 *
 * @param bench - Bench report to test, when present.
 * @param host - Host key of this machine, when known.
 * @returns True when the report describes this host.
 */
function benchMatchesHost(
  bench: BenchReport | null | undefined,
  host: string | undefined,
): bench is BenchReport {
  if (bench === null || bench === undefined) {
    return false;
  }
  return host === undefined || bench.host === '' || bench.host === host;
}

/**
 * Builds one choice record from a spec, a device and its reason.
 *
 * @param spec - Chosen engine spec.
 * @param device - Chosen device.
 * @param source - Where the choice came from.
 * @param reason - Plain-word reason for the choice.
 * @returns The choice record.
 */
function makeChoice(
  spec: EngineSpec,
  device: EngineDevice,
  source: EngineChoiceSource,
  reason: string,
): EngineChoice {
  return {
    node: spec.node,
    engine: spec.name,
    spec,
    device,
    runtime: spec.runtime,
    licence: spec.licence,
    source,
    reason,
  };
}

/**
 * Picks the device a bench entry supports for one engine: the entry's
 * device when the engine offers it, else the registry default device.
 *
 * @param spec - Chosen engine spec.
 * @param entry - Bench entry for the engine.
 * @returns The device to run on.
 */
function benchDeviceFor(spec: EngineSpec, entry: BenchEngineEntry): EngineDevice {
  if (entry.device !== undefined && spec.devices.includes(entry.device)) {
    return entry.device;
  }
  return defaultDeviceForEngine(spec);
}

/**
 * Resolves the engine and device for one node kind (task P8.01 bullet
 * 3): a preset engine always wins; its device comes from the preset
 * when it names a supported one, from a passing bench entry for this
 * host under `device: auto`, else the registry default device. With
 * no preset engine, the fastest passing bench engine on this host
 * wins (a bench-failed engine is never chosen), else the registry
 * default engine. Returns undefined for an unknown node or engine:
 * lint owns that finding, resolution only answers what would run.
 * The preset, bench and default branches share the device fallback,
 * so resolution stays in one pass over the candidate engines.
 *
 * @param input - Node kind, preset selection, registry and bench evidence.
 * @returns The resolved choice, or undefined when nothing resolves.
 */
export function resolveEngineChoice(input: ResolveEngineChoiceInput): EngineChoice | undefined {
  const registry = input.registry ?? ENGINE_REGISTRY;
  const candidates = enginesForNode(input.node, registry);
  if (candidates.length === 0) {
    return undefined;
  }
  const bench = benchMatchesHost(input.bench, input.host) ? input.bench : undefined;
  if (input.engine !== undefined) {
    const spec = candidates.find((candidate) => candidate.name === input.engine);
    if (spec === undefined) {
      return undefined;
    }
    if (input.device !== undefined && input.device !== 'auto') {
      if ((spec.devices as readonly string[]).includes(input.device)) {
        return makeChoice(
          spec,
          input.device as EngineDevice,
          'preset',
          `preset nodes.${input.node}.engine and device`,
        );
      }
      return makeChoice(
        spec,
        defaultDeviceForEngine(spec),
        'preset',
        `preset device ${input.device} is not supported by engine ${spec.name}; using the registry default device`,
      );
    }
    // Device auto (or unset): a passing bench entry for this engine on
    // this host names the device; anything else takes the default.
    const benchEntry = bench?.entries.find(
      (entry) =>
        entry.node === input.node && entry.engine === spec.name && entry.qualityPass === true,
    );
    if (benchEntry !== undefined) {
      return makeChoice(
        spec,
        benchDeviceFor(spec, benchEntry),
        'bench',
        `device auto read the passing bench result for engine ${spec.name} on this host`,
      );
    }
    return makeChoice(
      spec,
      defaultDeviceForEngine(spec),
      'preset',
      'device auto with no passing bench entry on this host; using the registry default device',
    );
  }
  // No preset engine: the fastest passing bench engine on this host
  // wins; entries without a wall time sort last, in registry order.
  const passing: { entry: BenchEngineEntry; spec: EngineSpec }[] = [];
  for (const entry of bench?.entries ?? []) {
    if (entry.node !== input.node || entry.qualityPass !== true) {
      continue;
    }
    const spec = candidates.find((candidate) => candidate.name === entry.engine);
    if (spec !== undefined) {
      passing.push({ entry, spec });
    }
  }
  passing.sort((left, right) => {
    const leftTime = left.entry.wallTimeSeconds ?? Number.POSITIVE_INFINITY;
    const rightTime = right.entry.wallTimeSeconds ?? Number.POSITIVE_INFINITY;
    if (leftTime !== rightTime) {
      return leftTime - rightTime;
    }
    return candidates.indexOf(left.spec) - candidates.indexOf(right.spec);
  });
  const best = passing[0];
  if (best !== undefined) {
    return makeChoice(
      best.spec,
      benchDeviceFor(best.spec, best.entry),
      'bench',
      'fastest passing bench engine on this host',
    );
  }
  const fallback = candidates[0];
  if (fallback === undefined) {
    return undefined;
  }
  return makeChoice(
    fallback,
    defaultDeviceForEngine(fallback),
    'registry-default',
    `registry default engine for ${input.node}`,
  );
}

/**
 * Resolves one choice per registry node, sorted by node kind, for
 * `doctor`: each choice carries the reason it was chosen so the
 * report can print node, engine, device, runtime and why.
 *
 * @param input - Registry, bench evidence and host to resolve against.
 * @returns One choice per node kind that has a registry entry.
 */
export function listEngineChoices(
  input: Omit<ResolveEngineChoiceInput, 'node' | 'engine' | 'device'> = {},
): EngineChoice[] {
  const registry = input.registry ?? ENGINE_REGISTRY;
  const nodes = [...new Set(registry.map((spec) => spec.node))].sort();
  const choices: EngineChoice[] = [];
  for (const node of nodes) {
    const choice = resolveEngineChoice({ ...input, node });
    if (choice !== undefined) {
      choices.push(choice);
    }
  }
  return choices;
}
