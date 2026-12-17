import { copyFileSync, cpSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { BlockManifest, Cue } from '@cutwright/schema';

import { CUE_UNKNOWN_BLOCK_CODE } from './cues.js';
import { resolveCueEffects } from './effects.js';
import {
  buildLayerData,
  generatorFinding,
  layerDataText,
  layerCuesOf,
  runtimeBundlePath,
  validateLayerGeometry,
} from './generate-data.js';
import { writeStagedFile } from './generate-files.js';
import { discoverLayerFonts, fontFaceCss } from './generate-fonts.js';
import { compositionOfCue, mountForCue, mountForEffect } from './generate-mounts.js';
import type {
  BuildLayerPageOptions,
  GenerateLayerOptions,
  GeneratedLayer,
  GeneratedLayerCue,
  GeneratedLayerEffect,
} from './generate-types.js';
import {
  FILE_IO_CODE,
  INTERNAL_ERROR_CODE,
  INVALID_VALUE_CODE,
  PATH_NOT_FOUND_CODE,
} from './generate-types.js';
import { parseBlockName } from './manifest.js';
import {
  copyMediaAssets,
  extractCompositionAudio,
  findRemoteFontReferences,
  placeBlockSounds,
  validateBlockSounds,
} from './media.js';
import type { BlockSoundPlacement, ResolvedMediaAsset } from './media.js';

/**
 * Reads the default layer template (`templates/layer.html` beside
 * this package's sources).
 *
 * @returns The template text.
 * @throws {CutwrightError} `CR-E8004` when the template cannot be read.
 */
function defaultTemplateText(): string {
  const templateFile = fileURLToPath(new URL('../templates/layer.html', import.meta.url));
  try {
    return readFileSync(templateFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      generatorFinding(
        FILE_IO_CODE,
        `Layer page template ${templateFile} could not be read: ${detail}`,
        'Check that the Cutwright checkout is complete, then run the command again.',
        { path: templateFile },
      ),
      { cause: error },
    );
  }
}

/**
 * Refuses generation when one composition text still fetches a
 * remote font (task P5.13, fix round finding 4): the sync generator
 * owns no `hyperframes-localize-fonts` runner, so a page that would
 * fetch from the network fails here instead of staging untouched.
 * Callers localise fonts into the workspace first (see
 * `localizeStageFonts` in `media.ts`) or copy the font locally.
 *
 * @param compositionText - Composition source text to scan.
 * @param blockName - Block the text belongs to, for the message.
 * @param compositionFile - Composition path the finding points at.
 * @throws {CutwrightError} `CR-E1104` naming the first remote reference.
 */
function refuseRemoteFonts(
  compositionText: string,
  blockName: string,
  compositionFile: string,
): void {
  const firstReference = findRemoteFontReferences(compositionText)[0];
  if (firstReference === undefined) {
    return;
  }
  throw new CutwrightError(
    finding(INVALID_VALUE_CODE, {
      message: `Composition '${compositionFile}' of block '${blockName}' fetches a remote font ('${firstReference.url}' at line ${String(firstReference.line)}), which makes generation depend on the network.`,
      hint: `Copy the font into the workspace fonts folder and reference it by a relative path, or localise the composition fonts before generating block '${blockName}'.`,
      location: { file: compositionFile, line: firstReference.line },
      data: { block: blockName, url: firstReference.url, line: firstReference.line },
    }),
  );
}

/**
 * Builds one layer page and its mount facts: cues filtered to the
 * layer and ordered, each mounted natively with its block, timing,
 * and variables, fonts declared, and the runtime install script
 * the template carries. Mounts are inserted last so cue variable
 * text can never be mistaken for a template token.
 *
 * @param options - Page options (geometry and cues validated here).
 * @returns The page text and the mount facts in page order.
 * @throws {CutwrightError} `CR-E6110` when a cue's block has no source; `CR-E1104` for invalid geometry, cues, or compositions; `CR-E8002` for a missing composition.
 */
function buildLayerPageWithFacts(options: BuildLayerPageOptions): {
  page: string;
  cues: GeneratedLayerCue[];
  sounds: BlockSoundPlacement[];
  effects: GeneratedLayerEffect[];
  mediaAssets: ResolvedMediaAsset[];
} {
  validateLayerGeometry(options);
  const cues = layerCuesOf(options);
  const facts: GeneratedLayerCue[] = [];
  const mountLines: string[] = [];
  const manifestsByName = new Map<string, BlockManifest>(
    [...options.blocks.entries()].map(([name, source]) => [name, source.manifest]),
  );
  const audioByBlock = new Map<string, ReturnType<typeof extractCompositionAudio>>();
  const mediaAssets: ResolvedMediaAsset[] = [];
  const effectFacts: GeneratedLayerEffect[] = [];
  let nextTrackPosition = 0;
  cues.forEach((cue) => {
    const source = options.blocks.get(cue.block);
    if (source === undefined) {
      throw new CutwrightError(
        generatorFinding(
          CUE_UNKNOWN_BLOCK_CODE,
          `Cue ${String(cue.cueIndex)} on layer '${options.layer}' names unknown block '${cue.block}'.`,
          `Add block '${cue.block}' to a blocks folder the generator scans (cutwright blocks list names every block it finds), or fix the cue block name.`,
          { block: cue.block, cueIndex: cue.cueIndex, layer: options.layer },
        ),
      );
    }
    const mount = mountForCue(cue, source, nextTrackPosition, options.rate, options.mediaStore);
    nextTrackPosition += 1;
    facts.push(mount.fact);
    mountLines.push(`  ${mount.markup}\n`);
    mediaAssets.push(...mount.mediaAssets);
    // Block sounds validate against the read composition text here
    // (task P5.13, fix round finding 5), exactly as block lint does:
    // an element missing from manifest `sounds`, a duplicate id, or
    // a listed sound with no element fails generation instead of
    // being silently dropped or first-wins in placement.
    const cueCompositionFile = join(
      source.directory,
      ...source.manifest.composition
        .split('/')
        .filter((segment) => segment !== '' && segment !== '.'),
    );
    const soundFindings = validateBlockSounds(source.manifest, mount.compositionText, {
      manifestFile: join(source.directory, 'block.yaml'),
      compositionFile: cueCompositionFile,
    });
    const firstSoundFinding = soundFindings[0];
    if (firstSoundFinding !== undefined) {
      throw new CutwrightError(firstSoundFinding);
    }
    refuseRemoteFonts(mount.compositionText, cue.block, cueCompositionFile);
    if (!audioByBlock.has(cue.block)) {
      audioByBlock.set(cue.block, extractCompositionAudio(mount.compositionText));
    }
    // Registry component effects (task P5.13) mount beside their cue
    // block over the cue timing, each with its prefixed element id.
    if (cue.effects !== undefined && cue.effects.length > 0) {
      const syntheticCue: Cue = {
        block: cue.block,
        at: { frame: cue.startFrame },
        layer: cue.layer,
        vars: cue.vars,
        effects: [...cue.effects],
      };
      const componentTexts = new Map<string, string>();
      for (const effectInput of cue.effects) {
        const componentSource =
          options.blocks.get(effectInput.component) ??
          options.blocks.get(`registry/${effectInput.component.replace(/^registry\//, '')}`);
        if (componentSource !== undefined) {
          const componentComposition = compositionOfCue(
            componentSource.manifest.name,
            cue.cueIndex,
            componentSource,
          );
          componentTexts.set(componentSource.manifest.name, componentComposition.text);
        }
      }
      const resolvedEffects = resolveCueEffects({
        cue: syntheticCue,
        cueIndex: cue.cueIndex,
        startFrame: cue.startFrame,
        endFrame: cue.endFrame,
        manifests: manifestsByName,
        componentTexts,
      });
      const firstFinding = resolvedEffects.findings[0];
      if (firstFinding !== undefined) {
        throw new CutwrightError(firstFinding);
      }
      for (const effect of resolvedEffects.effects) {
        const effectManifest = manifestsByName.get(effect.blockName);
        if (effectManifest === undefined) {
          throw new CutwrightError(
            generatorFinding(
              CUE_UNKNOWN_BLOCK_CODE,
              `Cue ${String(cue.cueIndex)} effect '${effect.component}' names unknown component block '${effect.blockName}'.`,
              `Add block '${effect.blockName}' to a blocks folder the generator scans (cutwright blocks list names every block it finds).`,
              { block: effect.blockName, component: effect.component, cueIndex: cue.cueIndex },
            ),
          );
        }
        const effectComponentText = componentTexts.get(effect.blockName) ?? '';
        const effectSource = options.blocks.get(effect.blockName);
        const effectCompositionFile =
          effectSource === undefined
            ? effect.blockName
            : join(
                effectSource.directory,
                ...effectManifest.composition
                  .split('/')
                  .filter((segment) => segment !== '' && segment !== '.'),
              );
        refuseRemoteFonts(effectComponentText, effect.blockName, effectCompositionFile);
        const effectMount = mountForEffect(
          effect,
          nextTrackPosition,
          options.rate,
          effectManifest,
          options.mediaStore,
        );
        nextTrackPosition += 1;
        mediaAssets.push(...effectMount.mediaAssets);
        effectFacts.push(effectMount.fact);
        mountLines.push(`  ${effectMount.markup}\n`);
      }
    }
  });
  // Block sounds place at their cue frames for the mix (task P5.13);
  // an unplaceable sound fails generation instead of being dropped.
  const placedSounds = placeBlockSounds(
    cues.map((cue) => ({
      block: cue.block,
      startFrame: cue.startFrame,
      cueIndex: cue.cueIndex,
    })),
    manifestsByName,
    audioByBlock,
    options.rate,
  );
  const firstSoundFinding = placedSounds.findings[0];
  if (firstSoundFinding !== undefined) {
    throw new CutwrightError(firstSoundFinding);
  }
  const template = options.templateText ?? defaultTemplateText();
  const durationSeconds = frameToSeconds(toFrame(options.totalFrames), options.rate);
  const replacements: readonly (readonly [string, string])[] = [
    ['{{LAYER}}', options.layer],
    ['{{WIDTH}}', String(options.width)],
    ['{{HEIGHT}}', String(options.height)],
    ['{{DURATION_SECONDS}}', String(durationSeconds)],
    ['{{FONT_FACES}}', fontFaceCss(options.fonts ?? [])],
    ['{{MOUNTS}}', mountLines.join('')],
  ];
  let page = template;
  for (const [token, value] of replacements) {
    if (!page.includes(token)) {
      throw new CutwrightError(
        generatorFinding(
          INTERNAL_ERROR_CODE,
          `Layer page template is missing its ${token} token.`,
          'This is an internal Cutwright error; rerun with --debug and report what you ran.',
          { token },
        ),
      );
    }
    page = page.replaceAll(token, value);
  }
  // The assembled page itself (template, font faces, mounts) must
  // not fetch a remote font either (fix round finding 4).
  refuseRemoteFonts(page, options.layer, 'index.html');
  return { page, cues: facts, sounds: placedSounds.placements, effects: effectFacts, mediaAssets };
}

/**
 * Builds the HyperFrames page text for one graphics layer (see the
 * module note): root composition at the full timeline duration,
 * one native mount per layer cue, font faces, and the runtime and
 * data scripts in load order.
 *
 * @param options - Page options.
 * @returns The page HTML text, ending with a newline.
 * @throws {CutwrightError} See {@link buildLayerPageWithFacts}.
 */
export function buildLayerPage(options: BuildLayerPageOptions): string {
  return buildLayerPageWithFacts(options).page;
}

/**
 * Reads the runtime bundle text to copy into a layer page: the
 * caller's text when given, else the file at `runtimePath` or the
 * built bundle default.
 *
 * @param options - Generation options carrying the runtime choice.
 * @returns The runtime bundle text.
 * @throws {CutwrightError} `CR-E8004` naming the build command when the bundle cannot be read.
 */
function runtimeTextOf(options: GenerateLayerOptions): string {
  if (options.runtimeText !== undefined) {
    return options.runtimeText;
  }
  const runtimeFile = options.runtimePath ?? runtimeBundlePath();
  try {
    return readFileSync(runtimeFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      generatorFinding(
        FILE_IO_CODE,
        `Cutwright runtime bundle ${runtimeFile} could not be read: ${detail}`,
        'Run pnpm --filter @cutwright/graphics run build:runtime in the Cutwright checkout, then run the command again.',
        { path: runtimeFile },
      ),
      { cause: error },
    );
  }
}

/**
 * Generates one layer page into its stage folder: `index.html`
 * (the page), `data.js` (the {@link LayerDataDocument}), and
 * `runtime.js` (the built runtime bundle), plus a copy of each
 * used block folder under `blocks/<block name>/` and each font
 * under `fonts/`, so the stage folder opens as a self-contained
 * HyperFrames project. Generation is deterministic: the same
 * options always produce the same bytes.
 *
 * @param options - Page options plus stage folder and copy choices.
 * @returns The staged files, embedded fonts, mount facts, and data.
 * @throws {CutwrightError} See {@link buildLayerPage}; `CR-E8004` when the runtime bundle or a staged copy cannot be read or written.
 */
export function generateLayerPage(options: GenerateLayerOptions): GeneratedLayer {
  const fonts =
    options.fontsDir === undefined ? (options.fonts ?? []) : discoverLayerFonts(options.fontsDir);
  const { page, cues, sounds, effects, mediaAssets } = buildLayerPageWithFacts({
    ...options,
    fonts,
  });
  const data = buildLayerData({ ...options, fonts });
  // The page builder read the compositions, so it owns the sound
  // placements and effect facts the pure data builder cannot see.
  data.sounds = sounds;
  data.effects = effects;
  const runtimeText = runtimeTextOf(options);
  const stageDir = resolve(options.stageDir);
  try {
    mkdirSync(stageDir, { recursive: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      generatorFinding(
        FILE_IO_CODE,
        `Stage folder ${stageDir} could not be created: ${detail}`,
        'Check that the stage folder path is writable, then run the command again.',
        { path: stageDir },
      ),
      { cause: error },
    );
  }
  // Copy each used block folder once, beside the page, at the same
  // relative path its mount references. Effect component folders
  // (task P5.13) ride along the same way, so a mounted component
  // finds its composition beside the page.
  if (options.copyBlocks !== false) {
    const copiedBlocks = new Set<string>();
    const blockNamesToCopy = [
      ...cues.map((cueFact) => cueFact.block),
      ...effects.map((effectFact) => effectFact.blockName),
    ];
    for (const blockName of blockNamesToCopy) {
      if (copiedBlocks.has(blockName)) {
        continue;
      }
      copiedBlocks.add(blockName);
      const source = options.blocks.get(blockName);
      if (source === undefined) {
        continue;
      }
      const parsed = parseBlockName(blockName);
      const destination = join(stageDir, 'blocks', ...(parsed?.segments ?? blockName.split('/')));
      try {
        cpSync(source.directory, destination, { recursive: true });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new CutwrightError(
          generatorFinding(
            FILE_IO_CODE,
            `Block '${blockName}' could not be copied into ${destination}: ${detail}`,
            'Check that the block folder exists and is readable, then run the command again.',
            { block: blockName, path: source.directory },
          ),
          { cause: error },
        );
      }
    }
  }
  // Stage media assets verified against their store hashes (task
  // P5.13); a media variable with no store root cannot be staged
  // honestly, so generation refuses instead of shipping a dead path.
  if (mediaAssets.length > 0) {
    if (options.mediaRoot === undefined) {
      throw new CutwrightError(
        generatorFinding(
          PATH_NOT_FOUND_CODE,
          `Cue media assets (${mediaAssets.map((asset) => asset.assetPath).join(', ')}) have no media store root to stage from.`,
          'Pass mediaRoot (the media-store folder) with mediaStore so the generator can copy the verified objects beside the page.',
          { assets: mediaAssets.map((asset) => asset.assetPath) },
        ),
      );
    }
    copyMediaAssets({ stageDir, mediaRoot: options.mediaRoot, assets: mediaAssets });
  }
  if (options.fontsDir !== undefined) {
    for (const font of fonts) {
      const destination = join(stageDir, 'fonts', font.fileName);
      try {
        mkdirSync(dirname(destination), { recursive: true });
        copyFileSync(join(options.fontsDir, font.fileName), destination);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new CutwrightError(
          generatorFinding(
            FILE_IO_CODE,
            `Font ${font.fileName} could not be copied into ${destination}: ${detail}`,
            'Check that the fonts folder is readable and the stage folder is writable, then run the command again.',
            { path: destination },
          ),
          { cause: error },
        );
      }
    }
  }
  const pageFile = join(stageDir, 'index.html');
  const dataFile = join(stageDir, 'data.js');
  const runtimeFile = join(stageDir, 'runtime.js');
  try {
    writeStagedFile(runtimeFile, runtimeText);
    writeStagedFile(dataFile, layerDataText(data));
    writeStagedFile(pageFile, page);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      generatorFinding(
        FILE_IO_CODE,
        `Layer page for '${options.layer}' could not be written into ${stageDir}: ${detail}`,
        'Check that the stage folder is writable, then run the command again.',
        { path: stageDir, layer: options.layer },
      ),
      { cause: error },
    );
  }
  return {
    layer: options.layer,
    stageDir,
    pageFile,
    dataFile,
    runtimeFile,
    cues,
    fonts,
    data,
    sounds,
    effects,
  };
}
