import { randomUUID } from 'node:crypto';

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
 * Imports one plain-file export folder into a version service: every
 * preset becomes a format with its first version (author `import`),
 * every edit folder becomes an edit with its first version (author
 * `import`), keeping creator slugs, edit folder numbers, slugs and
 * specs so a later export is byte-identical.
 *
 * @param versions - Target version service.
 * @param directory - Export folder to read.
 * @returns How many formats and edits were imported.
 */
export async function importExportDirectory(
  versions: VersionService,
  directory: string,
): Promise<ImportSummary> {
  const parsed = await readExportDirectory(directory);
  const workspaceId = randomUUID();
  const creatorIds = new Map<string, string>();
  const creatorIdFor = (creatorSlug: string): string => {
    const existing = creatorIds.get(creatorSlug);
    if (existing !== undefined) {
      return existing;
    }
    const created = randomUUID();
    creatorIds.set(creatorSlug, created);
    return created;
  };

  const formatIds = new Map<string, string>();
  for (const format of parsed.formats) {
    const record = await versions.createFormat({
      workspaceId,
      creatorId: creatorIdFor(format.creatorSlug),
      kind: format.kind,
      creatorSlug: format.creatorSlug,
      workspaceName: parsed.workspace.name,
    });
    await versions.publishFormatVersion(record.id, {
      preset: format.preset,
      playbook: format.playbook,
      reason: 'Imported from export directory.',
      actor: 'import',
    });
    formatIds.set(`${format.creatorSlug}/${format.kind}`, record.id);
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
  return { formats: parsed.formats.length, edits: parsed.edits.length };
}
