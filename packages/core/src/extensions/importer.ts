import type { Finding } from '../findings.js';

/**
 * The `importer` extension point (`plan/architecture.md` section 19):
 * scan a source, plan the rows it would write, then write them through the
 * action registry as versions. Built in: files in the export layout
 * (`cutwright import --formats`). Contract test: a dry run equals the write;
 * a second write is a no-op (idempotent).
 */

/**
 * One planned change. `key` is stable across scans of the same source, so
 * a second import of an unchanged source plans only `unchanged` rows.
 */
export interface ImportPlanRow {
  kind: 'creator' | 'format' | 'format-version' | 'edit' | 'edit-version';
  key: string;
  action: 'create' | 'update' | 'unchanged';
  /** One line for the dry-run listing. */
  summary: string;
}

/**
 * What a scan found.
 */
export interface ImportPlan {
  /** The scanned source, as the operator named it. */
  source: string;
  rows: ImportPlanRow[];
  findings: Finding[];
}

/**
 * The only write path an importer gets: one call per registry action
 * (P12.08), which stores a new version authored `import`. An importer
 * never sees the database.
 */
export interface ImportActionWriter {
  apply(actionName: string, input: unknown): Promise<{ versionId: string }>;
}

/**
 * What a write did.
 */
export interface ImportResult {
  written: number;
  unchanged: number;
  findings: Finding[];
}

/**
 * A source of formats and edits.
 */
export interface Importer {
  readonly name: string;
  scan(source: string, signal?: AbortSignal): Promise<ImportPlan>;
  write(plan: ImportPlan, writer: ImportActionWriter, signal?: AbortSignal): Promise<ImportResult>;
}
