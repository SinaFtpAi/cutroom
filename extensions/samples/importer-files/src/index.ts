import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, EXTENSION_CONFIG_INVALID_CODE, finding } from '@cutwright/extension-api';
import type {
  CutwrightExtension,
  ImportActionWriter,
  ImportPlanRow,
  ImportResult,
  Importer,
} from '@cutwright/extension-api';

/**
 * Sample `importer` extension (P14.09d): scans one folder of
 * `<name>.format.yaml` files and shows the section 19 importer
 * contract: a dry-run plan (scan), then writes through the action
 * writer only (write). The written keys and content hashes live in
 * this importer's memory, so a second scan of an unchanged folder
 * plans `unchanged` rows and a second write is a no-op; a real
 * importer would read the same truth from the registry instead.
 */

/**
 * Creates the folder importer, remembering what it already wrote.
 *
 * @returns The importer.
 */
export function createFileImporter(): Importer {
  /** Content digest per written key, for change detection. */
  const writtenDigests = new Map<string, string>();
  /** Digests the last scan saw per key, waiting for their write. */
  const scannedDigests = new Map<string, string>();
  return {
    name: 'files-sample',
    scan: async (source, signal) => {
      let entries: string[];
      try {
        entries = await readdir(source);
      } catch (error) {
        throw new CutwrightError(
          finding(EXTENSION_CONFIG_INVALID_CODE, {
            message: `Importer source ${source} cannot be read.`,
            hint: 'Point the import at a folder that holds .format.yaml files.',
            data: { source },
          }),
          { cause: error },
        );
      }
      const fileNames = entries.filter((entry) => entry.endsWith('.format.yaml')).sort();
      const rows: ImportPlanRow[] = [];
      for (const fileName of fileNames) {
        if (signal?.aborted === true) {
          break;
        }
        const key = fileName.slice(0, -'.format.yaml'.length);
        const bytes = await readFile(join(source, fileName));
        const digest = createHash('sha256').update(bytes).digest('hex');
        scannedDigests.set(key, digest);
        const previous = writtenDigests.get(key);
        rows.push({
          kind: 'format',
          key,
          action: previous === undefined ? 'create' : previous === digest ? 'unchanged' : 'update',
          summary: `format ${key}`,
        });
      }
      return { source, rows, findings: [] };
    },
    write: async (plan, writer: ImportActionWriter, signal) => {
      let written = 0;
      let unchanged = 0;
      for (const row of plan.rows) {
        if (signal?.aborted === true) {
          break;
        }
        if (row.action === 'unchanged') {
          unchanged += 1;
          continue;
        }
        // The writer is the only write path: one registry action per
        // row, with the row key and source the action needs.
        await writer.apply(row.action === 'create' ? 'format.create' : 'format.update', {
          key: row.key,
          source: plan.source,
        });
        // The digest the scan saw becomes the written truth, so the
        // next scan of the same bytes plans this row as unchanged.
        const scanned = scannedDigests.get(row.key);
        if (scanned !== undefined) {
          writtenDigests.set(row.key, scanned);
        }
        written += 1;
      }
      const result: ImportResult = { written, unchanged, findings: plan.findings };
      return result;
    },
  };
}

/**
 * The extension module shape the loader imports.
 */
export const extension: CutwrightExtension = {
  name: '@cutwright/sample-importer-files',
  points: ['importer'],
  register(api) {
    api.register('importer', createFileImporter());
  },
};
