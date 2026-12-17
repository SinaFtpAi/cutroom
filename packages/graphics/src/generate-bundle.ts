import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { CutwrightError } from '@cutwright/core';

import { generatorFinding } from './generate-data.js';
import { listFolderFiles, writeStagedFile } from './generate-files.js';
import type { GeneratedLayer } from './generate-types.js';
import { FILE_IO_CODE } from './generate-types.js';

/** Script id the bundled page embeds its project payload under. */
const PROJECT_PAYLOAD_ID = 'cutwright-layer-project';

/**
 * Bundles one generated stage folder into a single page the executor
 * can publish: the page keeps its block mounts, while `data.js` and
 * `runtime.js` are inlined, and every staged file (including the
 * original `index.html`, block folders, and fonts) travels base64 in
 * a JSON payload script. The executor publishes one file per output
 * port, so without this bundle a cache hit would materialise only
 * `index.html` and leave the project's siblings behind (P5.04 fix
 * round, finding 1). {@link materializeLayerProject} reconstructs the
 * project from the payload before a renderer opens the page.
 *
 * @param generated - Outcome of {@link generateLayerPage}.
 * @returns Absolute path of the bundled page inside the stage folder.
 * @throws {CutwrightError} `CR-E8004` when a staged file cannot be read or the bundle cannot be written.
 */
export function bundleLayerProject(generated: GeneratedLayer): string {
  const bundleFile = join(generated.stageDir, `${generated.layer}.html`);
  const files: Record<string, string> = {};
  try {
    for (const filePath of listFolderFiles(generated.stageDir)) {
      if (filePath === bundleFile) {
        continue;
      }
      // POSIX-relative names keep the payload identical on every platform.
      const relativePath = relative(generated.stageDir, filePath).split(sep).join('/');
      files[relativePath] = readFileSync(filePath).toString('base64');
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      generatorFinding(
        FILE_IO_CODE,
        `Layer project ${generated.stageDir} could not be read for bundling: ${detail}`,
        'Check that the stage folder is readable, then run the command again.',
        { path: generated.stageDir, layer: generated.layer },
      ),
      { cause: error },
    );
  }
  const dataText = readFileSync(generated.dataFile, 'utf8');
  const runtimeText = readFileSync(generated.runtimeFile, 'utf8');
  const payload = JSON.stringify({
    format: 1,
    layer: generated.layer,
    files: Object.fromEntries(
      Object.entries(files).sort(([left], [right]) => left.localeCompare(right)),
    ),
  }).replaceAll('</script', '<\\/script');
  // The runtime arrives as a data URL module so the published page
  // imports it without a sibling runtime.js; data.js becomes one
  // inline script for the same reason.
  const runtimeUrl = `data:text/javascript;base64,${Buffer.from(runtimeText, 'utf8').toString('base64')}`;
  const page = readFileSync(generated.pageFile, 'utf8')
    .replace(
      '<script src="data.js"></script>',
      `<script>${dataText.replaceAll('</script', '<\\/script')}</script>`,
    )
    .replace(/from\s+(['"])\.\/runtime\.js\1/u, `from "${runtimeUrl}"`)
    .replace(
      '</body>',
      `<script type="application/json" id="${PROJECT_PAYLOAD_ID}">${payload}</script></body>`,
    );
  try {
    writeStagedFile(bundleFile, page);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      generatorFinding(
        FILE_IO_CODE,
        `Bundled layer page for '${generated.layer}' could not be written into ${generated.stageDir}: ${detail}`,
        'Check that the stage folder is writable, then run the command again.',
        { path: bundleFile, layer: generated.layer },
      ),
      { cause: error },
    );
  }
  return bundleFile;
}

/**
 * Reconstructs one layer project from a page written by
 * {@link bundleLayerProject}: every file of the payload lands under
 * the destination folder, including the original `index.html`, so a
 * renderer opens a complete HyperFrames project after a cache hit
 * materialised only the bundled page.
 *
 * @param bundleFile - Bundled page returned as the composition asset.
 * @param destinationDir - Empty or missing folder the project lands in.
 * @returns Absolute path of the reconstructed `index.html`.
 * @throws {CutwrightError} `CR-E8004` when the payload is missing or unusable, or a file cannot be written.
 */
export function materializeLayerProject(bundleFile: string, destinationDir: string): string {
  let payload: { format?: unknown; files?: unknown };
  try {
    const page = readFileSync(bundleFile, 'utf8');
    const match = new RegExp(
      `<script type="application/json" id="${PROJECT_PAYLOAD_ID}">([\\s\\S]*?)</script>`,
      'u',
    ).exec(page);
    if (match?.[1] === undefined) {
      throw new Error('the project payload script is missing');
    }
    payload = JSON.parse(match[1].replaceAll('<\\/script', '</script')) as {
      format?: unknown;
      files?: unknown;
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      generatorFinding(
        FILE_IO_CODE,
        `Bundled layer page ${bundleFile} carries no usable project payload: ${detail}`,
        'Regenerate the layer page with the compose-layers node, then run the command again.',
        { path: bundleFile },
      ),
      { cause: error },
    );
  }
  if (
    payload.format !== 1 ||
    typeof payload.files !== 'object' ||
    payload.files === null ||
    Array.isArray(payload.files)
  ) {
    throw new CutwrightError(
      generatorFinding(
        FILE_IO_CODE,
        `Bundled layer page ${bundleFile} carries an unsupported project payload.`,
        'Regenerate the layer page with the compose-layers node, then run the command again.',
        { path: bundleFile },
      ),
    );
  }
  const destinationRoot = resolve(destinationDir);
  for (const [relativePath, base64Text] of Object.entries(payload.files)) {
    if (typeof base64Text !== 'string') {
      throw new CutwrightError(
        generatorFinding(
          FILE_IO_CODE,
          `Bundled layer page ${bundleFile} names a file without content.`,
          'Regenerate the layer page with the compose-layers node, then run the command again.',
          { path: bundleFile, file: relativePath },
        ),
      );
    }
    const filePath = resolve(destinationRoot, relativePath);
    if (filePath !== destinationRoot && !filePath.startsWith(`${destinationRoot}${sep}`)) {
      throw new CutwrightError(
        generatorFinding(
          FILE_IO_CODE,
          `Bundled layer page ${bundleFile} names a file outside its project folder.`,
          'Regenerate the layer page with the compose-layers node, then run the command again.',
          { path: bundleFile, file: relativePath },
        ),
      );
    }
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, Buffer.from(base64Text, 'base64'));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CutwrightError(
        generatorFinding(
          FILE_IO_CODE,
          `Layer project file ${filePath} could not be written: ${detail}`,
          'Check that the destination folder is writable, then run the command again.',
          { path: filePath },
        ),
        { cause: error },
      );
    }
  }
  const pageFile = join(destinationRoot, 'index.html');
  if (!existsSync(pageFile)) {
    throw new CutwrightError(
      generatorFinding(
        FILE_IO_CODE,
        `Bundled layer page ${bundleFile} carries no index.html.`,
        'Regenerate the layer page with the compose-layers node, then run the command again.',
        { path: bundleFile },
      ),
    );
  }
  return pageFile;
}
