import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { STATION_NAMES, loadYaml, stringifyYamlValue } from '@cutroom/schema';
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
    return await readFile(skillPath, 'utf8');
  } catch (error) {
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
  /** Current lint, check and QA findings, carried unchanged. */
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
  /** Current findings, unchanged. */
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
 *   `CR-E1104` for a duplicate example name or a still whose end is
 *   not after its start.
 */
export function buildStationBundleContents(input: BuildStationBundleInput): StationBundleContents {
  if (input.skillText.trim() === '') {
    throw bundleError(
      'CR-E1103',
      `The bundle for station '${input.station}' has no skill text.`,
      'Read the station skill through the manifest before building the bundle.',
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
      stills.push({ name: still.name, data: still.data });
    }
  }
  return {
    skillText: input.skillText,
    playbookText: playbookSectionFor(input.playbookText, input.station),
    presetText: stringifyYamlValue(input.preset),
    examples: examples.map((example) => ({ name: example.name, text: example.text })),
    stills,
    ...(input.transcriptText === undefined || input.transcriptText === ''
      ? {}
      : { transcriptText: input.transcriptText }),
    notes: openNotes,
    findings: [...input.findings],
  };
}
