import { canonicalJson } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import type { StationKind } from '@cutwright/schema';

import { compareText } from '../compare-text.js';
import { DEV_WORKSPACE_ID } from '../projects/index.js';
import type { VersionService } from '../versions/service.js';
import type { FormatVersionRecord } from '../versions/types.js';
import type { ImportedFormatSource } from './sources.js';
import { isEmptyGoldenSet, loadFormatSources } from './sources.js';

export { isEmptyGoldenSet, loadFormatSources } from './sources.js';
export type {
  ImportedFormatSource,
  LoadedFormatContent,
  LoadedFormatSources,
  LoadFormatSourcesOptions,
} from './sources.js';

/** Options of {@link importFormats}. */
export interface ImportFormatsOptions {
  /** Report the plan without writing; the default is false. */
  dryRun?: boolean | undefined;
  /** Owning workspace id for newly created formats; the dev workspace by default. */
  workspaceId?: string | undefined;
  /** Workspace name stamped on newly created formats; `cutwright` by default. */
  workspaceName?: string | undefined;
  /** Run the playbook shape check on loaded formats; default true. */
  validatePlaybookShape?: boolean | undefined;
}

/** One format outcome inside {@link FormatImportSummary}. */
export interface ImportedFormatOutcome {
  /** Creator slug of the format. */
  creatorSlug: string;
  /** Kind of the format. */
  kind: StationKind;
  /** Format id in the version service; absent on a dry-run create. */
  formatId?: string;
  /** What the run did (or, on a dry run, would do) for this format. */
  action: 'created' | 'updated' | 'unchanged';
}

/** Summary returned by {@link importFormats}. */
export interface FormatImportSummary {
  /** Canonical creator slugs of the imported formats, sorted. */
  creators: string[];
  /** Whether nothing was written because `dryRun` was set. */
  dryRun: boolean;
  /** Formats created with their first version (planned on a dry run). */
  created: number;
  /** Formats given a new version (planned on a dry run). */
  updated: number;
  /** Formats whose files already matched the current version. */
  unchanged: number;
  /** Golden set entries read across all formats. */
  goldenEntries: number;
  /** Example file ids read across all formats, sorted. */
  exampleFiles: string[];
  /** Per-format outcomes in creator and kind order. */
  formats: ImportedFormatOutcome[];
  /** Every finding: import errors block all writes; warnings never do. */
  findings: Finding[];
}

/** Existing format row indexed for import matching. */
interface ExistingFormat {
  /** Format id. */
  id: string;
  /** Current head version id, or null before the first version. */
  currentVersionId: string | null;
}

/**
 * Indexes the version service's existing formats by `<creator>/<kind>`.
 *
 * @param versions - Target version service.
 * @returns Existing formats keyed by creator and kind.
 */
async function indexExistingFormats(
  versions: VersionService,
): Promise<Map<string, ExistingFormat>> {
  const existingByKey = new Map<string, ExistingFormat>();
  for (const format of await versions.listFormats()) {
    existingByKey.set(`${format.creatorSlug}/${format.kind}`, {
      id: format.id,
      currentVersionId: format.currentVersionId,
    });
  }
  return existingByKey;
}

/**
 * Decides whether an existing format needs a new version by comparing
 * its current preset, playbook, rubric and golden content.
 *
 * @param versions - Target version service.
 * @param existing - Existing format row.
 * @param source - Loaded format files.
 * @returns `unchanged`, `updated` or `created`.
 */
async function actionForExisting(
  versions: VersionService,
  existing: ExistingFormat,
  source: ImportedFormatSource,
): Promise<ImportedFormatOutcome['action']> {
  if (existing.currentVersionId === null) {
    return 'updated';
  }
  const current: FormatVersionRecord = await versions.getFormatVersion(existing.currentVersionId);
  const currentGolden = current.golden ?? '';
  // Empty, whitespace-only and `[]` all mean no golden set, so an export
  // writing its `[]` placeholder still counts as unchanged on re-import.
  const goldenUnchanged =
    (isEmptyGoldenSet(currentGolden) && isEmptyGoldenSet(source.goldenText)) ||
    currentGolden === source.goldenText;
  const alreadyCurrent =
    canonicalJson(current.preset) === canonicalJson(source.preset) &&
    current.playbook === source.playbookText &&
    current.rubric === source.rubricText &&
    goldenUnchanged;
  return alreadyCurrent ? 'unchanged' : 'updated';
}

/**
 * Publishes one imported format files set as a new version, creating
 * the format row first when it is new.
 *
 * @param versions - Target version service.
 * @param source - Loaded format files.
 * @param existing - Existing format row, when one matches.
 * @param options - Workspace id and workspace name knobs.
 * @returns The target format id.
 */
async function writeFormatVersion(
  versions: VersionService,
  source: ImportedFormatSource,
  existing: ExistingFormat | undefined,
  options: ImportFormatsOptions,
): Promise<string> {
  const key = `${source.creatorSlug}/${source.kind}`;
  const versionInput = {
    preset: source.preset,
    playbook: source.playbookText,
    rubric: source.rubricText,
    golden: source.goldenText,
    reason: `Imported ${key} from format files.`,
    actor: 'import' as const,
  };
  if (existing === undefined) {
    const createdFormat = await versions.createFormat({
      workspaceId: options.workspaceId ?? DEV_WORKSPACE_ID,
      creatorId: source.creatorSlug,
      kind: source.kind,
      creatorSlug: source.creatorSlug,
      workspaceName: options.workspaceName ?? 'cutwright',
    });
    await versions.publishFormatVersion(createdFormat.id, versionInput);
    return createdFormat.id;
  }
  await versions.publishFormatVersion(existing.id, versionInput);
  return existing.id;
}

/**
 * Imports format files into a version service (P11.14, F-82/F-106):
 * every `formats/<creator>/<kind>/` folder becomes a format whose
 * versions carry the preset, playbook, rubric and golden text, authored
 * by `import`. Rerunning over unchanged files writes nothing: a format
 * whose current version already holds the same content is reported
 * unchanged, and a changed format gains exactly one new version. Any
 * error finding (invalid preset, playbook shape error) blocks the whole
 * import, so a repair run never leaves a half-imported set behind; there
 * are no warning findings on the shape path. Examples are read and
 * counted but not stored: no format version field holds them yet, and
 * the plain-file export treats them as workspace-owned files it
 * preserves. The body is a deliberate single plan-and-write pass so one
 * summary reports every format's planned or applied action (C4).
 *
 * @param versions - Target version service.
 * @param directory - Workspace folder or formats folder to read.
 * @param options - Dry run, workspace id and workspace name knobs.
 * @returns The import summary with every finding.
 * @throws {CutwrightError} Only when an existing format cannot be read
 *   back or a write is refused by the version service.
 */
export async function importFormats(
  versions: VersionService,
  directory: string,
  options: ImportFormatsOptions = {},
): Promise<FormatImportSummary> {
  const dryRun = options.dryRun ?? false;
  const loaded = await loadFormatSources(directory, {
    validatePlaybookShape: options.validatePlaybookShape ?? true,
  });
  const summary: FormatImportSummary = {
    creators: [],
    dryRun,
    created: 0,
    updated: 0,
    unchanged: 0,
    goldenEntries: 0,
    exampleFiles: [],
    formats: [],
    findings: loaded.findings,
  };
  if (loaded.findings.some((item) => item.severity === 'error')) {
    return summary;
  }

  const existingByKey = await indexExistingFormats(versions);
  const creatorSet = new Set<string>();
  for (const source of loaded.sources) {
    creatorSet.add(source.creatorSlug);
    summary.goldenEntries += source.goldenEntries;
    summary.exampleFiles.push(...source.exampleFiles);
    const key = `${source.creatorSlug}/${source.kind}`;
    const existing = existingByKey.get(key);
    const action =
      existing === undefined ? 'created' : await actionForExisting(versions, existing, source);

    let formatId = existing?.id;
    if (action === 'unchanged') {
      summary.unchanged += 1;
    } else if (dryRun) {
      if (action === 'created') {
        summary.created += 1;
      } else {
        summary.updated += 1;
      }
    } else {
      if (action === 'created') {
        summary.created += 1;
      } else {
        summary.updated += 1;
      }
      formatId = await writeFormatVersion(versions, source, existing, options);
    }
    summary.formats.push({
      creatorSlug: source.creatorSlug,
      kind: source.kind,
      action,
      ...(formatId !== undefined ? { formatId } : {}),
    });
  }

  summary.creators = [...creatorSet].sort(compareText);
  summary.exampleFiles.sort(compareText);
  return summary;
}
