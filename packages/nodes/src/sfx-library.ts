import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { CutwrightError, finding } from '@cutwright/core';

import type { ResolveSfxSoundFileResult, SfxAnchorParams, SfxAnchorTables } from './sfx-types.js';
import { SFX_AUDIO_EXTENSIONS, sfxFailure } from './sfx-types.js';

/**
 * Resolves one cue anchor to its timeline frame. A frame anchor passes
 * through; a segment anchor reads the measured segment span (its end
 * with `segmentEnd`); a marker anchor reads the marker table; a word
 * anchor reads the `occurrence`-th (default first) aligned word with
 * its text in its segment. Exported as the test seam for the anchor
 * rules `execute` runs per cue.
 *
 * @param anchor - Compiled cue anchor to resolve.
 * @param tables - Measured segments, markers and words.
 * @param cueLabel - Cue name for error messages, such as `sfx[0]`.
 * @returns The anchor frame in timeline frames.
 * @throws {CutwrightError} CR-E3003 when the anchor names a segment,
 *   marker or word the tables do not carry, or carries no usable kind
 *   (the schema rejects the last shape for parsed params; direct
 *   callers get the same refusal here).
 */
export function resolveSfxAnchorFrame(
  anchor: SfxAnchorParams,
  tables: SfxAnchorTables,
  cueLabel = 'sfx cue',
): number {
  if (anchor.frame !== undefined) {
    return anchor.frame;
  }
  if (anchor.marker !== undefined) {
    const marker = tables.markers.find((entry) => entry.name === anchor.marker);
    if (marker === undefined) {
      throw sfxFailure(
        'CR-E3003',
        `${cueLabel} anchors to marker "${anchor.marker}", which the edit markers do not declare.`,
        'Anchor to a marker name from the edit markers list, or add the marker.',
        { cue: cueLabel, marker: anchor.marker, reason: 'unknown-marker' },
      );
    }
    return marker.frame;
  }
  if (anchor.word !== undefined && anchor.segment !== undefined) {
    const occurrence = anchor.occurrence ?? 0;
    const matches = tables.words.filter(
      (word) => word.segmentId === anchor.segment && word.text === anchor.word,
    );
    const word = matches[occurrence];
    if (word === undefined) {
      throw sfxFailure(
        'CR-E3003',
        `${cueLabel} anchors to occurrence ${String(occurrence)} of word "${anchor.word}" in segment "${anchor.segment}", which the aligned words do not carry.`,
        'Anchor to a word the segment speaks, with an occurrence the segment reaches.',
        {
          cue: cueLabel,
          word: anchor.word,
          segment: anchor.segment,
          occurrence,
          reason: 'unknown-word',
        },
      );
    }
    return word.frame;
  }
  if (anchor.segment !== undefined) {
    const segment = tables.segments.find((entry) => entry.id === anchor.segment);
    if (segment === undefined) {
      throw sfxFailure(
        'CR-E3003',
        `${cueLabel} anchors to segment "${anchor.segment}", which the measured segments do not carry.`,
        'Anchor to a segment id from the edit segments list.',
        { cue: cueLabel, segment: anchor.segment, reason: 'unknown-segment' },
      );
    }
    return anchor.segmentEnd === true ? segment.endFrame : segment.startFrame;
  }
  throw sfxFailure(
    'CR-E3003',
    `${cueLabel} carries no anchor the sfx node can resolve.`,
    'Anchor the cue to a frame, a segment, a marker, or a word in a segment.',
    { cue: cueLabel, reason: 'empty-anchor' },
  );
}

/**
 * Tests whether a credits file credits one library sound. Sound banks
 * list their sounds as plain tokens in free text (`click-soft: made
 * locally`), as comma lists, or as path tokens (`pop/hit-5.mp3`), so a
 * sound is credited when a whitespace-, comma- or colon-separated
 * token equals its stem, its file name, or the basename stem of a
 * path token: a substring match would credit `click` from the token
 * `click-soft`.
 *
 * @param creditsText - Whole credits file text.
 * @param stem - Sound stem to look up, such as `click-soft`.
 * @returns True when the credits text carries the stem as a token.
 */
export function isSoundCredited(creditsText: string, stem: string): boolean {
  const tokens = creditsText.split(/[\s,;:]+/);
  return tokens.some((token) => {
    const trimmed = token.trim();
    if (trimmed === stem) {
      return true;
    }
    // A path token (`pop/hit-5.mp3`, as the rec bank lists its sounds)
    // credits by the stem of its basename, never by a substring of it.
    const fileName = basename(trimmed);
    if (fileName === stem) {
      return true;
    }
    const extension = extname(fileName).toLowerCase();
    return SFX_AUDIO_EXTENSIONS.has(extension) && fileName.slice(0, -extension.length) === stem;
  });
}

/**
 * Lists every audio file under a library folder, recursively, sorted
 * so resolution never depends on directory order.
 *
 * @param libraryDir - Library folder to walk.
 * @param sound - Sound name for error messages.
 * @returns Sorted audio file paths under the library.
 * @throws {CutwrightError} CR-E4303 when the library cannot be read.
 */
export async function listLibraryAudioFiles(libraryDir: string, sound: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      throw new CutwrightError(
        finding('CR-E4303', {
          message: `Could not read the sfx library folder: ${directory}.`,
          hint: 'Check that the workspace sound/sfx folder exists and is readable.',
          data: { libraryDir, sound, reason: 'library-unreadable' },
        }),
        { cause: error },
      );
    }
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
      } else if (SFX_AUDIO_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        found.push(entryPath);
      }
    }
  };
  await walk(libraryDir);
  found.sort();
  return found;
}

/**
 * Tests whether a path is a folder or lies below it. Both paths must
 * already be absolute and normalised (`resolve` or `realpath` output).
 *
 * @param candidate - Path to test.
 * @param folder - Folder that must contain it.
 * @returns True when `candidate` is `folder` or inside it.
 */
export function isInsideFolder(candidate: string, folder: string): boolean {
  return candidate === folder || candidate.startsWith(`${folder}${sep}`);
}

/**
 * Refuses a sound path outside the library (audit #1, major 4). The
 * written path must lie inside the library first; when the file
 * exists, its real path must also lie inside the library's real path,
 * so a symlink (to a file or through a symlinked folder) cannot reach
 * outside. A missing file skips the real-path check: there is nothing
 * to read, and the caller refuses it as not found.
 *
 * @param candidate - Absolute, normalised sound path.
 * @param sound - Cue sound as the edit wrote it, for the message.
 * @param libraryDir - Library folder as passed, for the message.
 * @param libraryRoot - Absolute, normalised library folder.
 * @throws {CutwrightError} CR-E3003 when the path or its real path
 *   escapes the library, or a link at the path does not resolve;
 *   CR-E4303 when the library folder cannot be
 *   resolved.
 */
export async function assertInsideLibrary(
  candidate: string,
  sound: string,
  libraryDir: string,
  libraryRoot: string,
): Promise<void> {
  if (!isInsideFolder(candidate, libraryRoot)) {
    throw sfxFailure(
      'CR-E3003',
      `SFX sound "${sound}" resolves outside the library folder ${libraryDir}.`,
      'Name a sound inside the workspace sound/sfx library, such as click-soft.',
      { sound, libraryDir, reason: 'escapes-library' },
    );
  }
  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch {
    // Nothing at the path: the caller refuses it as not found. An
    // entry that exists but does not resolve (a dangling or looping
    // symlink) refuses here, so it cannot start resolving later.
    const entryExists = await lstat(candidate).then(
      () => true,
      () => false,
    );
    if (!entryExists) {
      return;
    }
    throw sfxFailure(
      'CR-E3003',
      `SFX sound "${sound}" is a link that does not resolve inside the library folder ${libraryDir}.`,
      'Copy the sound file into the workspace sound/sfx library instead of linking to it.',
      { sound, libraryDir, reason: 'symlink-unresolved' },
    );
  }
  let realLibraryRoot: string;
  try {
    realLibraryRoot = await realpath(libraryRoot);
  } catch (error) {
    throw new CutwrightError(
      finding('CR-E4303', {
        message: `Could not read the sfx library folder: ${libraryDir}.`,
        hint: 'Check that the workspace sound/sfx folder exists and is readable.',
        data: { libraryDir, sound, reason: 'library-unreadable' },
      }),
      { cause: error },
    );
  }
  if (!isInsideFolder(realCandidate, realLibraryRoot)) {
    throw sfxFailure(
      'CR-E3003',
      `SFX sound "${sound}" links to ${realCandidate}, outside the library folder ${libraryDir}.`,
      'Copy the sound file into the workspace sound/sfx library instead of linking to it.',
      { sound, libraryDir, realPath: realCandidate, reason: 'symlink-escapes-library' },
    );
  }
}

/**
 * Resolves one cue sound to its library file. A sound carrying a path
 * separator (an absolute path included) resolves against the library
 * and must stay inside it; any other sound matches by stem against
 * every audio file in the library (recursively, so a bank subfolder
 * works). Containment is checked twice (audit #1, major 4): on the
 * written path, and on the real path once the file exists, so a
 * symlink inside the library cannot point the decoder at a file
 * outside it. Exported as the test seam for the library rules.
 *
 * @param sound - Cue sound name, library-relative path, or absolute
 *   path inside the library.
 * @param libraryDir - Workspace library folder, such as `sound/sfx`.
 * @returns The one matching file and its stem.
 * @throws {CutwrightError} CR-E3003 when no file or more than one file
 *   matches, or a path or symlink escapes the library; CR-E4303 when
 *   the library folder cannot be read.
 */
export async function resolveSfxSoundFile(
  sound: string,
  libraryDir: string,
): Promise<ResolveSfxSoundFileResult> {
  const libraryRoot = resolve(libraryDir);
  if (isAbsolute(sound) || sound.includes('/') || sound.includes(sep)) {
    // `resolve` keeps an absolute sound as written, so absolute and
    // relative paths share the one containment check below.
    const candidate = resolve(libraryRoot, sound);
    await assertInsideLibrary(candidate, sound, libraryDir, libraryRoot);
    try {
      await stat(candidate);
    } catch {
      throw sfxFailure(
        'CR-E3003',
        `SFX sound "${sound}" is not in the library folder ${libraryDir}.`,
        'Add the sound file to sound/sfx, or fix the cue sound name.',
        { sound, libraryDir, reason: 'sound-not-found' },
      );
    }
    return { filePath: candidate, stem: basename(candidate, extname(candidate)) };
  }
  const wantedStem = extname(sound) === '' ? sound : basename(sound, extname(sound));
  const matches = (await listLibraryAudioFiles(libraryDir, sound)).filter(
    (filePath) => basename(filePath, extname(filePath)) === wantedStem,
  );
  if (matches.length === 0) {
    throw sfxFailure(
      'CR-E3003',
      `SFX sound "${sound}" is not in the library folder ${libraryDir}.`,
      'Add the sound file to sound/sfx, or fix the cue sound name.',
      { sound, libraryDir, reason: 'sound-not-found' },
    );
  }
  if (matches.length > 1) {
    throw sfxFailure(
      'CR-E3003',
      `SFX sound "${sound}" matches more than one file in the library folder ${libraryDir}: ${matches.join(', ')}.`,
      'Rename one file so each sound stem names exactly one library file.',
      { sound, libraryDir, matches, reason: 'sound-ambiguous' },
    );
  }
  const filePath = matches[0] ?? join(libraryRoot, sound);
  // The walk lists symlinked files too (a symlink entry is not a
  // directory), so the stem match gets the same real-path check.
  await assertInsideLibrary(filePath, sound, libraryDir, libraryRoot);
  return { filePath, stem: wantedStem };
}
