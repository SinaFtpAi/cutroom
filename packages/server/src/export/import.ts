import { randomUUID } from 'node:crypto';

import { CutwrightError } from '@cutwright/core';

import { importFormats } from '../import/formats.js';
import type { VersionService } from '../versions/service.js';
import { readExportDirectory } from './read.js';

/** Counts returned by {@link importExportDirectory}. */
export interface ImportSummary {
  /** Formats created with their first version. */
  formats: number;
  /** Edits created with their first version. */
  edits: number;
}

/**
 * Imports one plain-file export folder into a version service: formats
 * go through {@link importFormats} so an export and an authored format
 * folder store the same preset, playbook, rubric and golden content
 * (author `import`); every edit folder becomes an edit with its first
 * version (author `import`), keeping creator slugs, edit folder numbers,
 * slugs and specs so a later export is byte-identical. The playbook shape
 * check is skipped for exported formats because workspaces exported
 * before the shape check carry free-form playbooks.
 *
 * @param versions - Target version service.
 * @param directory - Export folder to read.
 * @returns How many formats and edits were imported.
 * @throws {CutwrightError} When the export folder is malformed or the
 *   format importer reports an error finding.
 */
export async function importExportDirectory(
  versions: VersionService,
  directory: string,
): Promise<ImportSummary> {
  const parsed = await readExportDirectory(directory);
  const workspaceId = randomUUID();
  const formatSummary =
    parsed.formats.length === 0
      ? undefined
      : await importFormats(versions, directory, {
          workspaceId,
          workspaceName: parsed.workspace.name,
          validatePlaybookShape: false,
        });
  const formatError = formatSummary?.findings.find((item) => item.severity === 'error');
  if (formatError !== undefined) {
    throw new CutwrightError(formatError);
  }
  const formatIds = new Map<string, string>();
  for (const outcome of formatSummary?.formats ?? []) {
    if (outcome.formatId !== undefined) {
      formatIds.set(`${outcome.creatorSlug}/${outcome.kind}`, outcome.formatId);
    }
  }

  const projectId = randomUUID();
  for (const edit of parsed.edits) {
    const formatId = formatIds.get(`${edit.creatorSlug}/${edit.kind}`) ?? null;
    const formatRecord = formatId === null ? undefined : await versions.getFormat(formatId);
    const presetFps =
      formatRecord?.currentVersionId === null || formatRecord === undefined
        ? undefined
        : (await versions.getFormatVersion(formatRecord.currentVersionId)).preset.format?.fps;
    await versions.createEdit({
      editId: randomUUID(),
      projectId,
      title: edit.spec.title,
      kind: edit.kind,
      ...(typeof presetFps === 'number' && presetFps > 0 ? { fps: presetFps } : {}),
      spec: edit.spec,
      author: 'import',
      reason: 'Imported from export directory.',
      formatId,
      creatorSlug: edit.creatorSlug,
      slug: edit.slug,
      number: edit.number,
    });
  }
  return { formats: formatSummary?.formats.length ?? 0, edits: parsed.edits.length };
}
