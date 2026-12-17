/**
 * Neutral demo workspace support (P11.13, feature F-84): one loader for
 * the repository's `demo/` source, a workspace materializer used by
 * `cutwright init --demo`, and a server seed that gives a fresh instance
 * two creators, their formats, three projects and one edit waiting at
 * every station.
 */
export { DEMO_EXISTS_CODE, DEMO_INVALID_CODE, DEMO_IO_CODE, demoError } from './codes.js';
export type { DemoErrorCode } from './codes.js';
export {
  DEMO_FORMAT_KINDS,
  DemoProjectEditRefSchema,
  DemoProjectSchema,
  DemoProjectsFileSchema,
} from './schema.js';
export {
  defaultDemoDirectory,
  demoKindFolder,
  demoStationForEdit,
  isDemoFormatKind,
  loadDemoSource,
} from './source.js';
export type {
  DemoEditSource,
  DemoFormatKind,
  DemoFormatSource,
  DemoProject,
  DemoProjectEditRef,
  DemoProjectsFile,
  DemoSource,
} from './source.js';
export { DEMO_MAX_CLIP_BYTES, materializeDemoWorkspace } from './workspace.js';
export type {
  MaterializeDemoOptions,
  MaterializedDemoEdit,
  MaterializedDemoWorkspace,
} from './workspace.js';
export { seedDemoInstance } from './seed.js';
export type {
  DemoSeedServices,
  SeededDemo,
  SeededDemoEdit,
  SeededDemoFormat,
  SeededDemoProject,
  SeedDemoOptions,
} from './seed.js';
