import { z } from 'zod';

import { IdSchema, PathSchema, VersionSchema } from './common.js';

/**
 * The `paths:` block of `cutroom.workspace.yaml` (architecture section 3.1).
 */
export const WorkspacePathsSchema = z.strictObject({
  presets: PathSchema,
  blocks: PathSchema,
});

/**
 * Inferred workspace paths type.
 */
export type WorkspacePaths = z.infer<typeof WorkspacePathsSchema>;

/**
 * Workspace file `cutroom.workspace.yaml` (architecture section 3.1).
 *
 * `fixtures` is the one key where environment expansion such as
 * `${CUTROOM_FIXTURES}` is allowed in user files; expansion itself happens
 * when the file is loaded, after this schema has accepted the shape.
 */
export const WorkspaceSchema = z.strictObject({
  version: VersionSchema,
  name: IdSchema,
  fixtures: PathSchema.optional(),
  creators: z.array(IdSchema),
  paths: WorkspacePathsSchema,
});

/**
 * Inferred workspace type, the single source for the exported JSON Schema.
 */
export type Workspace = z.infer<typeof WorkspaceSchema>;
