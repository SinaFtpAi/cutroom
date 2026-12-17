import { ProjectPrioritySchema, StationNameSchema } from '@cutwright/schema';
import type { Edit, Preset, Workspace } from '@cutwright/schema';
import { z } from 'zod';

/** Formats every demo creator ships (the three edit kinds of the product). */
export const DEMO_FORMAT_KINDS = ['reel', 'story', 'youtube'] as const;

/** Kinds of demo format; matches the format kinds in architecture section 11. */
export type DemoFormatKind = (typeof DEMO_FORMAT_KINDS)[number];

/**
 * One edit entry of `demo/projects.yaml`: which demo edit belongs to a
 * project and the station it waits at in the seeded instance.
 */
export const DemoProjectEditRefSchema = z
  .strictObject({
    creator: z.string().trim().min(1).describe('Demo creator id, such as demo-en.'),
    kind: z.enum(DEMO_FORMAT_KINDS).describe('Format kind: reel, story or youtube.'),
    slug: z
      .string()
      .trim()
      .regex(/^\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .describe('Edit folder name under the creator and kind folders.'),
    station: StationNameSchema.describe('Station the seeded edit waits at awaiting approval.'),
  })
  .describe('One demo edit and the station it waits at.');

/**
 * Inferred project-edit reference of `demo/projects.yaml`.
 */
export type DemoProjectEditRef = z.infer<typeof DemoProjectEditRefSchema>;

/**
 * One demo project of `demo/projects.yaml`.
 */
export const DemoProjectSchema = z
  .strictObject({
    key: z.string().trim().min(1).describe('Stable project key inside the demo seed.'),
    name: z.string().trim().min(1).describe('Project name shown in the app and CLI.'),
    priority: ProjectPrioritySchema.describe('Scheduling priority of the project.'),
    edits: z
      .array(DemoProjectEditRefSchema.describe('One edit assigned to this project.'))
      .min(1)
      .describe('Edits of this demo project and the station each waits at.'),
  })
  .describe('One demo project: key, name, priority and waiting edits.');

/**
 * Inferred demo project.
 */
export type DemoProject = z.infer<typeof DemoProjectSchema>;

/**
 * Boundary schema of `demo/projects.yaml`.
 */
export const DemoProjectsFileSchema = z
  .strictObject({
    version: z.literal(1).describe('Demo project seed version; only version 1 exists.'),
    projects: z.array(DemoProjectSchema).min(1).describe('The demo projects in seed order.'),
  })
  .describe('Demo project seed file: projects and the station each edit waits at.');

/**
 * Inferred demo projects file.
 */
export type DemoProjectsFile = z.infer<typeof DemoProjectsFileSchema>;

/** One format source loaded from `demo/formats/<creator>/<kind>/`. */
export interface DemoFormatSource {
  /** Creator id the format belongs to. */
  creator: string;
  /** Format kind. */
  kind: DemoFormatKind;
  /** Parsed preset from `preset.yaml`. */
  preset: Preset;
  /** Exact preset text, copied to a workspace `presets/` folder. */
  presetText: string;
  /** Playbook text from `playbook.md`, empty when the file is absent. */
  playbookText: string;
  /** Judge rubric text from `rubric.md`, empty when the file is absent. */
  rubricText: string;
}

/** One edit source loaded from `demo/creators/<creator>/<kindFolder>/<slug>/`. */
export interface DemoEditSource {
  /** Creator id the edit belongs to. */
  creator: string;
  /** Edit kind. */
  kind: DemoFormatKind;
  /** Edit folder name (`NN-slug`). */
  slug: string;
  /** Parsed edit spec from `edit.yaml`. */
  spec: Edit;
  /** Exact `edit.yaml` text, copied to a materialized workspace. */
  editText: string;
  /** Script file name relative to the edit folder. */
  scriptFile: string;
  /** Exact script text, copied beside `edit.yaml`. */
  scriptText: string;
}

/** The complete demo source loaded from a `demo/` folder. */
export interface DemoSource {
  /** Absolute folder the demo source was read from. */
  directory: string;
  /** Parsed workspace file from `demo/cutwright.workspace.yaml`. */
  workspace: Workspace;
  /** Creator ids of the demo workspace, in workspace order. */
  creators: string[];
  /** Every demo format, sorted by creator then kind. */
  formats: DemoFormatSource[];
  /** Projects and the station each of their edits waits at. */
  projects: DemoProject[];
  /** Every edit referenced by a project, keyed by creator/kind/slug. */
  edits: DemoEditSource[];
  /** Exact `demo/projects.yaml` text, copied into a materialized workspace. */
  projectsText: string;
}
