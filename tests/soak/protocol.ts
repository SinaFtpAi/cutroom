import type { ProjectPriority, StationKind } from '../../packages/schema/src/index.js';

/**
 * IPC and HTTP contract shared by the local soak orchestrator and its real
 * server child process. Keeping the request and response shapes here means
 * the parent and child cannot drift apart while the child restarts.
 */

/** Test-only password for the scripted soak operator accounts. */
export const SOAK_OPERATOR_PASSWORD = 'soak-drill-password-only';

/** One project to create in the child server process. */
export interface SoakSetupProject {
  id: string;
  name: string;
  priority: ProjectPriority;
}

/** One fixture edit to create, draft and station in the child process. */
export interface SoakSetupEdit {
  id: string;
  projectId: string;
  title: string;
  /** Folder holding the edit's edit.yaml; defaults to the child's fixture edit folder. */
  sourceEditDir?: string;
  /** Edit kind used for its station line; defaults to `story`. */
  kind?: StationKind;
}

/** Input for the child's deterministic setup pass. */
export interface SoakSetupPayload {
  operatorNames: readonly string[];
  projects: readonly SoakSetupProject[];
  edits: readonly SoakSetupEdit[];
  /** Password for scripted operator accounts; local soak default when unset. */
  password?: string;
}

/** One drafted station returned by the child setup pass. */
export interface SoakSetupDraft {
  editId: string;
  stationId: string;
  station: string;
  adapter: string;
  stationsQueued: number;
}

/** Result of the child setup pass after accounts, projects, edits and drafts exist. */
export interface SoakSetupResult {
  operators: { id: string; name: string }[];
  projects: { id: string; name: string; priority: ProjectPriority; edits: number }[];
  edits: {
    id: string;
    projectId: string;
    title: string;
    stationId: string;
    stationsQueued: number;
  }[];
  drafts: SoakSetupDraft[];
}

/** One request the parent sends to the child server process over IPC. */
export type ChildRequest =
  | { id: number; type: 'setup'; payload: SoakSetupPayload }
  | {
      id: number;
      type: 'publish-job';
      projectId: string;
      event: Record<string, unknown>;
    }
  | { id: number; type: 'publish-progress'; projectId: string; event: Record<string, unknown> }
  | { id: number; type: 'log-info' }
  | { id: number; type: 'close' };

/** Response the child sends back for one {@link ChildRequest}. */
export type ChildResponse =
  | { type: 'response'; id: number; ok: true; result: unknown }
  | { type: 'response'; id: number; ok: false; error: string };

/** Initial message the child sends once its HTTP listener is ready. */
export interface ChildReadyMessage {
  type: 'ready';
  port: number;
  pid: number;
}

/** Any message the parent may receive from a server child process. */
export type ServerChildMessage = ChildReadyMessage | ChildResponse;
