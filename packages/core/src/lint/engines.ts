import { suggest } from '@cutroom/schema';

import type { BenchReport, EngineSpec } from '../engines.js';
import { ENGINE_REGISTRY, defaultEngineForNode, enginesForNode, findEngine } from '../engines.js';
import { finding } from '../findings.js';
import type { Finding, Location } from '../findings.js';

/**
 * Lint for the preset `nodes.<kind>` engine choices (task P8.01 bullet
 * 4): an unknown engine (with a did-you-mean suggestion), an engine
 * whose licence is not in the allow list, and an engine whose last
 * bench quality check failed on this host. Two guards keep the key
 * honest beside them: an unknown node kind and a device the chosen
 * engine does not support, so a typo such as `nodes.transcrib` is
 * reported instead of silently ignored. All findings are collected
 * at once, sorted by the caller like every other lint finding.
 */

/** Finding code: the preset names an engine the registry does not know. */
export const UNKNOWN_ENGINE_CODE = 'CR-E1210';
/** Finding code: the chosen engine licence is outside the allow list. */
export const ENGINE_LICENCE_CODE = 'CR-E1211';
/** Finding code: the chosen engine last failed its bench quality check here. */
export const ENGINE_BENCH_FAILED_CODE = 'CR-W1212';
/** Finding code: the preset `nodes` key names a node kind with no registry entry. */
export const UNKNOWN_NODE_ENGINE_CODE = 'CR-E1213';
/** Finding code: the preset device is not one the chosen engine supports. */
export const ENGINE_DEVICE_CODE = 'CR-E1214';

/**
 * One preset engine selection as lint reads it: the fields the
 * registry judges. Engine-specific parameters ride along in the
 * preset but are this lint's business only through the engine name.
 */
export interface NodeEngineSelection {
  /** Preset `nodes.<kind>.engine`, when set. */
  engine?: string | undefined;
  /** Preset `nodes.<kind>.device`, when set. */
  device?: string | undefined;
  /** Engine-specific parameters (`keyframe_every` and the like), ignored here. */
  [parameterName: string]: unknown;
}

/**
 * Source positions of preset values by key path (for example
 * `nodes.transcribe.engine`), stamped on findings when the caller
 * loaded the preset through the YAML loader.
 */
export type EngineLintLocations = Readonly<
  Record<string, { line: number; column: number } | undefined>
>;

/**
 * Options for {@link lintPresetEngines}. Every field is optional so
 * unit tests and the CLI lint can share one implementation: the
 * registry defaults to {@link ENGINE_REGISTRY}, and the licence check
 * runs only when the caller passes the allow list (the CLI reads
 * `scripts/licences.allow.json` and passes it in).
 */
export interface LintPresetEnginesOptions {
  /** Registry to judge selections against. */
  registry?: readonly EngineSpec[] | undefined;
  /** Allowed engine licences, as `allowedLicences` of the licence allow file. */
  allowedLicences?: readonly string[] | undefined;
  /** Bench report for one host, when one has been measured. */
  bench?: BenchReport | null | undefined;
  /** Host key the bench report must match to be consulted. */
  host?: string | undefined;
  /** Preset file findings are located in. */
  file?: string | undefined;
  /** Value positions by key path, for line and column on findings. */
  locations?: EngineLintLocations | undefined;
}

/**
 * Builds the location of one engine finding: the preset file, the
 * key path of the offending value, and its YAML position when known.
 *
 * @param options - Lint options carrying file and locations.
 * @param keyPath - Key path of the offending preset value.
 * @returns The finding location.
 */
function engineLocation(options: LintPresetEnginesOptions, keyPath: string): Location {
  const source = options.locations?.[keyPath];
  return {
    ...(options.file === undefined ? {} : { file: options.file }),
    keyPath,
    ...(source === undefined ? {} : { line: source.line, column: source.column }),
  };
}

/**
 * Builds the did-you-mean hint tail for an unknown name: the nearest
 * valid name when one is close, else the full valid list sentence.
 *
 * @param suggestions - Suggestions from {@link suggest}.
 * @param fallback - Hint when no suggestion is near.
 * @returns The hint text.
 */
function suggestionHint(suggestions: readonly string[], fallback: string): string {
  const [firstSuggestion] = suggestions;
  return firstSuggestion === undefined ? fallback : `Did you mean '${firstSuggestion}'?`;
}

/**
 * Lints the `nodes` key of one preset (task P8.01): every node kind
 * selection is checked against the registry, the licence allow list
 * when the caller passes one, and this host's bench verdicts when a
 * bench report is given. A bench failure is a warning, not an error:
 * the preset named the engine on purpose, so lint warns that its
 * quality check failed here instead of refusing the choice. Internal
 * engines (licence `internal`, Cutroom's own code) skip the licence
 * check because the allow list judges third-party engines only.
 * The five checks share one walk over the selections, so the lint
 * stays in one function instead of re-walking the preset per check.
 *
 * @param nodes - The preset `nodes` selections by node kind, when set.
 * @param options - Registry, allow list, bench evidence and locations.
 * @returns Every engine finding, in node-kind order as given.
 */
export function lintPresetEngines(
  nodes: Readonly<Record<string, NodeEngineSelection | undefined>> | undefined,
  options: LintPresetEnginesOptions = {},
): Finding[] {
  if (nodes === undefined) {
    return [];
  }
  const registry = options.registry ?? ENGINE_REGISTRY;
  const findings: Finding[] = [];
  for (const nodeKind of Object.keys(nodes)) {
    const selection = nodes[nodeKind];
    if (selection === undefined) {
      continue;
    }
    const knownNodes = [...new Set(registry.map((spec) => spec.node))];
    if (!knownNodes.includes(nodeKind)) {
      const suggestions = suggest(nodeKind, knownNodes);
      findings.push(
        finding(UNKNOWN_NODE_ENGINE_CODE, {
          message: `Unknown node kind '${nodeKind}' in the preset nodes key.`,
          hint: `${suggestionHint(suggestions, `Use a node kind with a registry entry: ${knownNodes.join(', ')}.`)} Fix the nodes key in the preset.`,
          location: engineLocation(options, `nodes.${nodeKind}`),
          data: { node: nodeKind, suggestions },
        }),
      );
      continue;
    }
    const engineName = selection.engine ?? defaultEngineForNode(nodeKind, registry)?.name;
    if (engineName === undefined) {
      continue;
    }
    const spec = findEngine(nodeKind, engineName, registry);
    if (spec === undefined) {
      const engineNames = enginesForNode(nodeKind, registry).map((candidate) => candidate.name);
      const suggestions = suggest(engineName, engineNames);
      findings.push(
        finding(UNKNOWN_ENGINE_CODE, {
          message: `Unknown engine '${engineName}' for node '${nodeKind}'.`,
          hint: `${suggestionHint(suggestions, `Use one of the engines for ${nodeKind}: ${engineNames.join(', ')}.`)} Set nodes.${nodeKind}.engine to a registered engine.`,
          location: engineLocation(options, `nodes.${nodeKind}.engine`),
          data: { node: nodeKind, engine: engineName, suggestions },
        }),
      );
      continue;
    }
    // Licence: judged only against an allow list the caller supplied;
    // internal engines are Cutroom code and always pass.
    if (
      spec.licence !== 'internal' &&
      options.allowedLicences !== undefined &&
      !options.allowedLicences.includes(spec.licence)
    ) {
      findings.push(
        finding(ENGINE_LICENCE_CODE, {
          message: `Engine '${engineName}' for node '${nodeKind}' has licence '${spec.licence}', which is not in the licence allow list.`,
          hint: `Pick an engine with an allowed licence instead of '${spec.licence}' for nodes.${nodeKind}.engine, or record the licence ruling for '${engineName}' in scripts/licences.allow.json.`,
          location: engineLocation(options, `nodes.${nodeKind}.engine`),
          data: { node: nodeKind, engine: engineName, licence: spec.licence },
        }),
      );
    }
    if (
      selection.device !== undefined &&
      selection.device !== 'auto' &&
      !(spec.devices as readonly string[]).includes(selection.device)
    ) {
      findings.push(
        finding(ENGINE_DEVICE_CODE, {
          message: `Engine '${engineName}' for node '${nodeKind}' does not support device '${selection.device}'.`,
          hint: `Use device auto, or one of ${spec.devices.join(', ')}, for nodes.${nodeKind}.device.`,
          location: engineLocation(options, `nodes.${nodeKind}.device`),
          data: {
            node: nodeKind,
            engine: engineName,
            device: selection.device,
            supportedDevices: [...spec.devices],
          },
        }),
      );
    }
    // Bench verdict: only a report for this host judges the choice.
    const bench = options.bench;
    if (
      bench !== null &&
      bench !== undefined &&
      (options.host === undefined || bench.host === '' || bench.host === options.host)
    ) {
      const failedEntry = bench.entries.find(
        (entry) =>
          entry.node === nodeKind && entry.engine === engineName && entry.qualityPass === false,
      );
      if (failedEntry !== undefined) {
        findings.push(
          finding(ENGINE_BENCH_FAILED_CODE, {
            message: `Engine '${engineName}' for node '${nodeKind}' failed its last bench quality check on this host.`,
            hint: `Pick another engine for nodes.${nodeKind}.engine, or rerun cutroom bench and fix the engine quality first.`,
            location: engineLocation(options, `nodes.${nodeKind}.engine`),
            data: { node: nodeKind, engine: engineName, host: bench.host },
          }),
        );
      }
    }
  }
  return findings;
}
