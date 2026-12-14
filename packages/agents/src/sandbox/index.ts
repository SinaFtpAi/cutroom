/**
 * The agent sandbox and its output check (P12.03): per-job temp
 * folders with the edit's text files and the station bundle, and the
 * server-side check that a finished run changed only station files,
 * lints clean and stores as a new edit version.
 */
export {
  SANDBOX_AUTHORED_FILES,
  SANDBOX_BUNDLE_DIR,
  SANDBOX_MAX_FILE_BYTES,
  SANDBOX_MAX_FILES,
  SANDBOX_MAX_TOTAL_BYTES,
  SANDBOX_TEXT_EXTENSIONS,
  agentFacingFinding,
  createSandbox,
  disposeSandbox,
  readContainedSandboxFile,
  scanSandboxFiles,
} from './sandbox.js';
export type {
  AgentSandbox,
  CreateSandboxOptions,
  SandboxBundleContents,
  SandboxBundleExample,
  SandboxBundleStill,
  SandboxScan,
  ScanSandboxFilesOptions,
  ScannedFile,
} from './sandbox.js';
export {
  AGENT_STATION_ALLOWED_FILES,
  checkAgentOutput,
  isStationAllowedFile,
  listSandboxChangedFiles,
} from './output.js';
export type { AgentOutputCheckOptions, AgentOutputVerdict, EditVersionRecord } from './output.js';
