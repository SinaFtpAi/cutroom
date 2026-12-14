import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { PresetSchema, STATION_NAMES, loadYaml, stringifyYamlValue } from '@cutroom/schema';
import type { Note, StationName } from '@cutroom/schema';

/**
 * The station input bundle builder (P12.03; `plan/architecture.md`
 * section 14 and `plan/factory.md` section 4): for one station job,
 * pick exactly the parts the agent reads — the station skill (through
 * the skill manifest), the playbook section for that station, the
 * resolved preset, the worked examples, the open notes with stills at
 * their ranges, the transcript and the current findings.
 *
 * This module only selects and shapes those parts; writing them into
 * a sandbox is `@cutroom/agents`' job (`sandbox/sandbox.ts`), so the
 * returned contents mirror its `SandboxBundleContents` exactly. A
 * bundle never contains another station's skill or playbook section:
 * the builder takes one station and returns one station's text.
 */

/**
 * The station skill manifest: every station mapped to its skill file
 * name inside the skills folder. One manifest covers the whole line,
 * so a missing station skill fails bundle building instead of running
 * an agent without its skill.
 */
export type StationSkillManifest = Readonly<Record<StationName, string>>;

/**
 * Largest bundle part (skill, playbook section, preset, one example,
 * one still, transcript) the builder accepts, in bytes (5 MiB, the
 * constitution's per-file ceiling). Past this the part is refused
 * before it is serialized or copied anywhere.
 */
export const BUNDLE_MAX_PART_BYTES = 5 * 1024 * 1024;

/**
 * Most combined bytes all bundle parts may carry, including skill,
 * playbook, preset, examples, stills and transcript (64 MiB, matching
 * the sandbox aggregate cap).
 */
export const BUNDLE_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/** Most worked examples one bundle may carry. */
export const BUNDLE_MAX_EXAMPLES = 100;

/** Most stills one bundle may carry. */
export const BUNDLE_MAX_STILLS = 100;

/** Most open notes one bundle may carry. */
export const BUNDLE_MAX_NOTES = 500;

/** Most findings one bundle may carry. */
export const BUNDLE_MAX_FINDINGS = 500;

/**
 * Refuses one oversized bundle part.
 *
 * @param label - Part name for the message.
 * @param byteLength - Part size in bytes.
 * @throws {CutroomError} `CR-E1104` when the part exceeds the limit.
 */
function checkBundlePartSize(label: string, byteLength: number): void {
  if (byteLength > BUNDLE_MAX_PART_BYTES) {
    throw new CutroomError(
      finding('CR-E1104', {
        message: `The bundle ${label} is ${String(byteLength)} bytes, over the ${String(BUNDLE_MAX_PART_BYTES)} byte limit.`,
        hint: 'Shrink the bundle part or raise the bundle size limit deliberately.',
      }),
    );
  }
}

/**
 * Projects one finding to the fields an agent may see: code,
 * severity, message, hint and location. The `data` payload (host
 * paths, counts) never crosses into a bundle handed to an agent CLI.
 *
 * @param item - Finding to project.
 * @returns The agent-facing finding.
 */
function agentFacingBundleFinding(item: Finding): Finding {
  return {
    code: item.code,
    severity: item.severity,
    message: item.message,
    hint: item.hint,
    ...(item.location === undefined ? {} : { location: { ...item.location } }),
  };
}

/** Structural view of the zod schema nodes `PresetSchema` nests. */
interface SchemaNodeLike {
  shape?: Record<string, unknown>;
  element?: unknown;
  valueType?: unknown;
  options?: unknown[];
  unwrap?: () => unknown;
}

/**
 * Narrows an unknown schema value to a structural node.
 *
 * @param schema - Candidate schema node.
 * @returns The node view, or undefined for a non-object value.
 */
function asSchemaNode(schema: unknown): SchemaNodeLike | undefined {
  return typeof schema === 'object' && schema !== null ? (schema as SchemaNodeLike) : undefined;
}

/**
 * Collects the concrete schema nodes below optional, nullable,
 * default and union wrappers, so key lookup sees the object shapes
 * the preset schema allows at every nesting level.
 *
 * @param schema - Schema node to expand.
 * @returns Concrete schema nodes.
 */
function concreteSchemaNodes(schema: unknown): unknown[] {
  const node = asSchemaNode(schema);
  if (node === undefined) {
    return [];
  }
  if (typeof node.unwrap === 'function') {
    return concreteSchemaNodes(node.unwrap());
  }
  if (Array.isArray(node.options)) {
    return node.options.flatMap((option) => concreteSchemaNodes(option));
  }
  return [schema];
}

/**
 * Merges the object shapes of every concrete schema branch at one
 * path.
 *
 * @param concrete - Concrete schema nodes at the current path.
 * @returns Allowed keys and their schemas, or undefined for a non-object.
 */
function mergedSchemaShape(concrete: readonly unknown[]): Record<string, unknown> | undefined {
  let merged: Record<string, unknown> | undefined;
  for (const item of concrete) {
    const shape = asSchemaNode(item)?.shape;
    if (shape !== undefined) {
      merged = { ...(merged ?? {}), ...shape };
    }
  }
  return merged;
}

/**
 * Projects one resolved preset value to the keys the schema allows at
 * every level: unknown nested keys (a stray credential-shaped field
 * merged into a section) are dropped instead of serialized for an
 * agent, while values under open records and arrays keep their shape.
 *
 * @param value - Preset value to project.
 * @param schema - Schema node describing the value.
 * @returns The projected value.
 */
function projectPresetValue(value: unknown, schema: unknown): unknown {
  const concrete = concreteSchemaNodes(schema);
  const shape = mergedSchemaShape(concrete);
  if (shape !== undefined) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return value;
    }
    const record = value as Record<string, unknown>;
    const projected: Record<string, unknown> = {};
    for (const [key, childSchema] of Object.entries(shape)) {
      if (Object.hasOwn(record, key)) {
        projected[key] = projectPresetValue(record[key], childSchema);
      }
    }
    return projected;
  }
  const arrayNode = concrete.map(asSchemaNode).find((node) => node?.element !== undefined);
  if (arrayNode !== undefined && Array.isArray(value)) {
    return value.map((item) => projectPresetValue(item, arrayNode.element));
  }
  const recordNode = concrete.map(asSchemaNode).find((node) => node?.valueType !== undefined);
  if (
    recordNode !== undefined &&
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  ) {
    const record = value as Record<string, unknown>;
    const projected: Record<string, unknown> = {};
    for (const [key, childValue] of Object.entries(record)) {
      projected[key] = projectPresetValue(childValue, recordNode.valueType);
    }
    return projected;
  }
  return value;
}

/**
 * Projects a resolved preset to the keys `PresetSchema` allows at
 * every nesting level. Only schema keys may enter a bundle; any other
 * key (a stray credential-shaped field merged over the preset, a host
 * path a layer happened to carry) is dropped instead of serialized
 * verbatim for an agent.
 *
 * @param preset - Resolved preset object.
 * @returns The deeply projected preset with only schema keys.
 */
function agentFacingPreset(preset: Record<string, unknown>): Record<string, unknown> {
  const projected = projectPresetValue(preset, PresetSchema);
  return typeof projected === 'object' && projected !== null && !Array.isArray(projected)
    ? (projected as Record<string, unknown>)
    : {};
}

/**
 * Returns the canonical path of an already-open skill handle, using
 * `/proc/self/fd` on Linux so the check names the opened object rather
 * than a path lookup; falls back to `realpath` elsewhere. A deleted
 * file reads as an empty path and fails containment.
 *
 * @param handle - Open handle whose identity is being checked.
 * @param pathHint - Original path for the fallback lookup.
 * @returns The canonical path, or an empty string when unknown.
 */
async function openedSkillPath(handle: FileHandle, pathHint: string): Promise<string> {
  try {
    const linked = await readlink(`/proc/self/fd/${String(handle.fd)}`);
    return linked.endsWith(' (deleted)') ? '' : linked;
  } catch {
    try {
      return await realpath(pathHint);
    } catch {
      return '';
    }
  }
}

/**
 * Reads one open file handle to text under a byte limit, in bounded
 * chunks, so a file replaced by a special file cannot hang the read.
 *
 * @param handle - Open file handle.
 * @param maxBytes - Largest byte count accepted.
 * @param label - Path named in the refusal message.
 * @returns The decoded UTF-8 text.
 * @throws {CutroomError} `CR-E1104` when the file exceeds the limit.
 */
async function readHandleTextBounded(
  handle: FileHandle,
  maxBytes: number,
  label: string,
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const scratch = Buffer.alloc(64 * 1024);
  for (;;) {
    const { bytesRead } = await handle.read(scratch, 0, scratch.length, null);
    if (bytesRead === 0) {
      break;
    }
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      throw new CutroomError(
        finding('CR-E1104', {
          message: `The bundle file ${label} is larger than the ${String(maxBytes)} byte limit.`,
          hint: 'Shrink the bundle file or raise the bundle size limit deliberately.',
        }),
      );
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Builds a typed bundle failure in the one shape callers here throw.
 *
 * @param code - Registered finding code (`CR-E1101` to `CR-E1104` here).
 * @param message - One sentence naming the problem.
 * @param hint - The exact fix.
 * @returns The error to throw.
 */
function bundleError(code: string, message: string, hint: string): CutroomError {
  return new CutroomError(finding(code, { message, hint }));
}

/**
 * Parses station skill manifest YAML text (one `station: file.md` line
 * per station, as in `tests/fixtures/agents/station-skill-manifest.yaml`).
 * Unknown station keys, non-text values and missing stations are
 * manifest bugs and throw instead of producing a partial manifest.
 *
 * @param text - Manifest YAML text.
 * @returns Every station mapped to its skill file name.
 * @throws {CutroomError} The YAML finding on a syntax error, `CR-E1101`
 *   for an unknown station key, `CR-E1102` for a non-object manifest
 *   or a non-text value, `CR-E1103` for a missing station.
 */
export function parseStationSkillManifest(text: string): StationSkillManifest {
  const loaded = loadYaml(text, {
    file: 'station-skill-manifest.yaml',
    env: {},
    envAllowedKeyPaths: [],
  });
  const firstError = loaded.findings.find((item) => item.severity === 'error');
  if (firstError !== undefined) {
    throw new CutroomError(firstError);
  }
  if (typeof loaded.data !== 'object' || loaded.data === null || Array.isArray(loaded.data)) {
    throw bundleError(
      'CR-E1102',
      'The station skill manifest must be one YAML object.',
      'Write one station: skill-file line per station.',
    );
  }
  const knownStations = new Set<string>(STATION_NAMES);
  const entries = loaded.data as Record<string, unknown>;
  // Partial while filling: the missing-station check below is what
  // earns the full Record type the return promises.
  const manifest: Partial<Record<StationName, string>> = {};
  for (const [stationKey, skillFile] of Object.entries(entries)) {
    if (!knownStations.has(stationKey)) {
      throw bundleError(
        'CR-E1101',
        `Unknown station '${stationKey}' in the station skill manifest.`,
        `Use one of: ${STATION_NAMES.join(', ')}.`,
      );
    }
    if (typeof skillFile !== 'string' || skillFile.trim() === '') {
      throw bundleError(
        'CR-E1102',
        `Station skill for '${stationKey}' must name its skill file.`,
        'Write the skill file name as text after the station.',
      );
    }
    manifest[stationKey as StationName] = skillFile;
  }
  const missingStations = STATION_NAMES.filter((station) => manifest[station] === undefined);
  if (missingStations.length > 0) {
    throw bundleError(
      'CR-E1103',
      `The station skill manifest has no skill for: ${missingStations.join(', ')}.`,
      'Add one station: skill-file line per missing station.',
    );
  }
  return manifest as StationSkillManifest;
}

/**
 * Reads one station's skill text through the manifest: resolves the
 * manifest's file name inside the skills folder and refuses any entry
 * that escapes that folder, so a manifest typo can never read a skill
 * (or any other file) from outside the skills tree.
 *
 * @param manifest - Parsed station skill manifest.
 * @param station - Station whose skill to read.
 * @param skillsDir - Folder holding the station skill files.
 * @returns The skill file text.
 * @throws {CutroomError} `CR-E1103` when the manifest has no entry
 *   for the station or the skill file cannot be read; `CR-E1104` when
 *   the entry escapes the skills folder.
 */
export async function readStationSkillText(
  manifest: StationSkillManifest,
  station: StationName,
  skillsDir: string,
): Promise<string> {
  // A forged or partial manifest object can lack the entry even
  // though the type promises it; presence is a runtime question here.
  const skillFile: string | undefined = Object.hasOwn(manifest, station)
    ? manifest[station]
    : undefined;
  if (skillFile === undefined) {
    throw bundleError(
      'CR-E1103',
      `The station skill manifest has no skill for station '${station}'.`,
      'Add the station to the manifest.',
    );
  }
  const skillsRoot = resolve(skillsDir);
  const skillPath = resolve(join(skillsRoot, skillFile));
  if (skillPath !== skillsRoot && !skillPath.startsWith(`${skillsRoot}${sep}`)) {
    throw bundleError(
      'CR-E1104',
      `Station skill '${skillFile}' for station '${station}' escapes the skills folder.`,
      'Name skill files inside the skills folder.',
    );
  }
  try {
    // Containment is enforced at open time: `O_NOFOLLOW` refuses a
    // final symlink, `O_NONBLOCK` keeps a substituted FIFO from
    // blocking the open, `fstat` refuses a non-regular object, and
    // the opened handle's own `/proc/self/fd` path must sit inside the
    // canonical skills root, so replacing an ancestor directory after
    // the path check cannot redirect the read outside.
    const stated = await lstat(skillPath);
    if (stated.isSymbolicLink() || !stated.isFile()) {
      throw bundleError(
        'CR-E1104',
        `Station skill '${skillFile}' for station '${station}' is not a regular file inside the skills folder.`,
        'Replace the skill entry with a regular file inside the skills folder.',
      );
    }
    const canonicalRoot = await realpath(skillsRoot);
    let handle: FileHandle;
    try {
      handle = await open(
        skillPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (openError) {
      const code = (openError as NodeJS.ErrnoException).code;
      if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') {
        throw bundleError(
          'CR-E1104',
          `Station skill '${skillFile}' for station '${station}' is not a regular file inside the skills folder.`,
          'Replace the skill entry with a regular file inside the skills folder.',
        );
      }
      throw openError;
    }
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== stated.dev || opened.ino !== stated.ino) {
        throw bundleError(
          'CR-E1104',
          `Station skill '${skillFile}' for station '${station}' changed while it was opened.`,
          'Run bundle building again so the skill file is stable.',
        );
      }
      const openedPath = await openedSkillPath(handle, skillPath);
      if (
        openedPath === '' ||
        (openedPath !== canonicalRoot && !openedPath.startsWith(`${canonicalRoot}${sep}`))
      ) {
        throw bundleError(
          'CR-E1104',
          `Station skill '${skillFile}' for station '${station}' escapes the skills folder.`,
          'Name skill files inside the skills folder.',
        );
      }
      return await readHandleTextBounded(handle, BUNDLE_MAX_PART_BYTES, skillPath);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof CutroomError) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : 'unknown filesystem error';
    throw bundleError(
      'CR-E1103',
      `Station skill file ${skillPath} cannot be read: ${reason}.`,
      'Check the skills folder path and the manifest entry.',
    );
  }
}

/**
 * Extracts one station's section from a format playbook: the markdown
 * section whose heading is exactly the station name, up to the next
 * heading of the same or a higher level (deeper subheadings stay
 * inside the section). When the playbook has no such section, the
 * whole playbook comes back: an unsectioned playbook is short early
 * knowledge, and an agent with all of it beats an agent with none.
 * P11.14's playbook shape check owns the heading convention; this
 * extractor is the matching reader until that shape lands.
 *
 * @param playbookText - Full format playbook text.
 * @param station - Station whose section to extract.
 * @returns The section text, ending with a newline when non-empty.
 */
export function playbookSectionFor(playbookText: string, station: StationName): string {
  const lines = playbookText.split('\n');
  const headingPattern = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
  let sectionStart = -1;
  let sectionLevel = 0;
  let sectionEnd = lines.length;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? '';
    const match = headingPattern.exec(line);
    if (match === null) {
      continue;
    }
    const headingLevel = (match[1] ?? '').length;
    const headingTitle = (match[2] ?? '').trim();
    if (sectionStart < 0) {
      if (headingTitle === station) {
        sectionStart = lineIndex;
        sectionLevel = headingLevel;
      }
    } else if (headingLevel <= sectionLevel) {
      sectionEnd = lineIndex;
      break;
    }
  }
  if (sectionStart < 0) {
    return playbookText;
  }
  const section = lines.slice(sectionStart, sectionEnd).join('\n');
  return section.endsWith('\n') ? section : `${section}\n`;
}

/** One worked example supplied to the bundle builder. */
export interface StationBundleExampleInput {
  /** File name inside the bundle examples folder. */
  name: string;
  /** Full example text. */
  text: string;
}

/** One still supplied to the bundle builder, with the range it depicts. */
export interface StationBundleStillInput {
  /** File name inside the bundle stills folder. */
  name: string;
  /** Still bytes, or its UTF-8 text when the caller holds text. */
  data: string | Uint8Array;
  /** First frame the still depicts. */
  startFrame: number;
  /** End frame (exclusive) the still depicts. */
  endFrame: number;
}

/**
 * Inputs for {@link buildStationBundleContents}: everything the server
 * holds for one station job, before selection.
 */
export interface BuildStationBundleInput {
  /** Station being drafted or revised. */
  station: StationName;
  /** Station skill text (read through the manifest by the caller). */
  skillText: string;
  /** Full format playbook text; the section is picked here. */
  playbookText: string;
  /** Resolved format preset as a plain object. */
  preset: Record<string, unknown>;
  /** Worked examples; sorted by name into the bundle. */
  examples?: readonly StationBundleExampleInput[];
  /** Station notes; only the open ones enter the bundle. */
  notes?: readonly Note[];
  /** Candidate stills; only those at open note ranges enter. */
  stills?: readonly StationBundleStillInput[];
  /** Transcript text, when the edit has one. */
  transcriptText?: string;
  /** Current lint, check and QA findings; only agent-facing fields enter the bundle. */
  findings: Finding[];
}

/**
 * The selected bundle parts for one station, ready to write into a
 * sandbox. Mirrors `SandboxBundleContents` in `@cutroom/agents`.
 */
export interface StationBundleContents {
  /** Station skill text. */
  skillText: string;
  /** Playbook section for this station only. */
  playbookText: string;
  /** Resolved preset serialized as YAML. */
  presetText: string;
  /** Worked examples sorted by name. */
  examples: StationBundleExampleInput[];
  /** Stills at open note ranges, in input order. */
  stills: { name: string; data: string | Uint8Array }[];
  /** Transcript text, absent when the edit has none. */
  transcriptText?: string;
  /** Open notes only, oldest first. */
  notes: Note[];
  /** Current findings, projected to code, severity, message, hint and location. */
  findings: Finding[];
}

/**
 * Whether one still depicts a range an open note points at: a range
 * note overlaps the still's frames, a frame note falls inside them.
 * Caption, take and station notes name no frames, so they never pull
 * a still into the bundle.
 *
 * @param still - Still range under test.
 * @param note - Open note to test against.
 * @returns Whether the note's range includes any of the still.
 */
function stillCoversNote(
  still: Pick<StationBundleStillInput, 'startFrame' | 'endFrame'>,
  note: Note,
): boolean {
  if (note.scope === 'range') {
    return (
      note.startFrame !== undefined &&
      note.endFrame !== undefined &&
      still.startFrame < note.endFrame &&
      note.startFrame < still.endFrame
    );
  }
  if (note.scope === 'frame') {
    return (
      note.startFrame !== undefined &&
      still.startFrame <= note.startFrame &&
      note.startFrame < still.endFrame
    );
  }
  return false;
}

/**
 * Builds exactly one station's bundle parts from the server's inputs.
 * Deterministic (C3): examples sorted by name, open notes oldest
 * first, stills filtered to open note ranges, preset serialized with
 * the shared YAML writer. Resolved notes never enter, and neither do
 * stills that no open note points at.
 *
 * @param input - Station, skill, playbook, preset and job context.
 * @returns The selected bundle contents for the sandbox writer.
 * @throws {CutroomError} `CR-E1103` when the skill text is empty;
 *   `CR-E1104` for a part or part list past its limit, a duplicate
 *   example name, or a still whose end is not after its start.
 */
export function buildStationBundleContents(input: BuildStationBundleInput): StationBundleContents {
  if (input.skillText.trim() === '') {
    throw bundleError(
      'CR-E1103',
      `The bundle for station '${input.station}' has no skill text.`,
      'Read the station skill through the manifest before building the bundle.',
    );
  }
  // Limits first: a part past its byte limit, or a part list past its
  // count limit, refuses before anything is serialized for copying.
  checkBundlePartSize('skill text', Buffer.byteLength(input.skillText, 'utf8'));
  checkBundlePartSize('playbook text', Buffer.byteLength(input.playbookText, 'utf8'));
  if (input.transcriptText !== undefined) {
    checkBundlePartSize('transcript text', Buffer.byteLength(input.transcriptText, 'utf8'));
  }
  if ((input.examples ?? []).length > BUNDLE_MAX_EXAMPLES) {
    throw bundleError(
      'CR-E1104',
      `The bundle for station '${input.station}' has more than ${String(BUNDLE_MAX_EXAMPLES)} examples.`,
      'Trim the worked examples to the ones this station needs.',
    );
  }
  for (const example of input.examples ?? []) {
    checkBundlePartSize(`example '${example.name}'`, Buffer.byteLength(example.text, 'utf8'));
  }
  if (input.findings.length > BUNDLE_MAX_FINDINGS) {
    throw bundleError(
      'CR-E1104',
      `The bundle for station '${input.station}' has more than ${String(BUNDLE_MAX_FINDINGS)} findings.`,
      'Trim the current findings to the ones this station must fix.',
    );
  }
  const exampleNames = new Set<string>();
  const examples = [...(input.examples ?? [])].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  for (const example of examples) {
    if (exampleNames.has(example.name)) {
      throw bundleError(
        'CR-E1104',
        `The bundle for station '${input.station}' has two examples named '${example.name}'.`,
        'Give every worked example a unique name.',
      );
    }
    exampleNames.add(example.name);
  }
  const openNotes = (input.notes ?? [])
    .filter((note) => note.resolvedByVersionId === null)
    .sort((left, right) => {
      const byTime = left.createdAt.localeCompare(right.createdAt);
      return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
    });
  if (openNotes.length > BUNDLE_MAX_NOTES) {
    throw bundleError(
      'CR-E1104',
      `The bundle for station '${input.station}' has more than ${String(BUNDLE_MAX_NOTES)} open notes.`,
      'Resolve or trim the open notes before building the bundle.',
    );
  }
  const stills: StationBundleContents['stills'] = [];
  for (const still of input.stills ?? []) {
    if (still.endFrame <= still.startFrame) {
      throw bundleError(
        'CR-E1104',
        `Still '${still.name}' ends at frame ${String(still.endFrame)}, not after its start ${String(still.startFrame)}.`,
        'Give every still a frame range whose end is after its start.',
      );
    }
    if (openNotes.some((note) => stillCoversNote(still, note))) {
      const stillBytes =
        typeof still.data === 'string'
          ? Buffer.byteLength(still.data, 'utf8')
          : still.data.byteLength;
      checkBundlePartSize(`still '${still.name}'`, stillBytes);
      stills.push({ name: still.name, data: still.data });
    }
  }
  if (stills.length > BUNDLE_MAX_STILLS) {
    throw bundleError(
      'CR-E1104',
      `The bundle for station '${input.station}' has more than ${String(BUNDLE_MAX_STILLS)} stills.`,
      'Trim the stills to the ranges open notes point at.',
    );
  }
  const presetText = stringifyYamlValue(agentFacingPreset(input.preset));
  checkBundlePartSize('preset text', Buffer.byteLength(presetText, 'utf8'));
  const playbookSection = playbookSectionFor(input.playbookText, input.station);
  let totalBundleBytes =
    Buffer.byteLength(input.skillText, 'utf8') +
    Buffer.byteLength(playbookSection, 'utf8') +
    Buffer.byteLength(presetText, 'utf8') +
    (input.transcriptText === undefined ? 0 : Buffer.byteLength(input.transcriptText, 'utf8'));
  for (const example of examples) {
    totalBundleBytes += Buffer.byteLength(example.text, 'utf8');
  }
  for (const still of stills) {
    totalBundleBytes +=
      typeof still.data === 'string'
        ? Buffer.byteLength(still.data, 'utf8')
        : still.data.byteLength;
  }
  if (totalBundleBytes > BUNDLE_MAX_TOTAL_BYTES) {
    throw bundleError(
      'CR-E1104',
      `The bundle for station '${input.station}' is ${String(totalBundleBytes)} bytes, over the ${String(BUNDLE_MAX_TOTAL_BYTES)} byte aggregate limit.`,
      'Trim the bundle parts, stills or examples to what this station needs.',
    );
  }
  return {
    skillText: input.skillText,
    playbookText: playbookSection,
    presetText,
    examples: examples.map((example) => ({ name: example.name, text: example.text })),
    stills,
    ...(input.transcriptText === undefined || input.transcriptText === ''
      ? {}
      : { transcriptText: input.transcriptText }),
    notes: openNotes,
    findings: input.findings.map(agentFacingBundleFinding),
  };
}
