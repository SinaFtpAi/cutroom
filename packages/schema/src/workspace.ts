import { z } from 'zod';

import { IdSchema, PathSchema, VersionSchema } from './common.js';

/**
 * The `paths:` block of `cutwright.workspace.yaml` (architecture section 3.1).
 */
export const WorkspacePathsSchema = z
  .strictObject({
    presets: PathSchema.describe(
      'Directory holding creator preset files, relative to the workspace file.',
    ),
    blocks: PathSchema.describe(
      'Directory holding graphics block manifests, relative to the workspace file.',
    ),
  })
  .describe('Workspace directories for presets and blocks.');

/**
 * Inferred workspace paths type.
 */
export type WorkspacePaths = z.infer<typeof WorkspacePathsSchema>;

/**
 * Workspace file `cutwright.workspace.yaml` (architecture section 3.1).
 *
 * `fixtures` is the one key where environment expansion such as
 * `${CUTWRIGHT_FIXTURES}` is allowed in user files; expansion itself happens
 * when the file is loaded, after this schema has accepted the shape.
 */
export const WorkspaceSchema = z
  .strictObject({
    version: VersionSchema.describe(
      'Schema version of this workspace file; only version 1 exists.',
    ),
    name: IdSchema.describe(
      'Workspace name, used to identify this folder of creators and presets.',
    ),
    fixtures: PathSchema.describe(
      'Directory holding real-world fixtures outside the repo; the one key where environment expansion such as a fixtures variable is allowed.',
    ).optional(),
    creators: z
      .array(IdSchema.describe('A creator id with a preset folder under the presets directory.'))
      .describe('Creator ids that have presets in this workspace.'),
    paths: WorkspacePathsSchema.describe('Workspace directories for presets and block manifests.'),
  })
  .describe(
    'Workspace file naming the creators, preset and block directories, and fixture location.',
  );

/**
 * Inferred workspace type, the single source for the exported JSON Schema.
 */
export type Workspace = z.infer<typeof WorkspaceSchema>;
