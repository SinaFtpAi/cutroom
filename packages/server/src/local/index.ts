import { join, resolve } from 'node:path';

import { createServerApp } from '../app/index.js';
import type { ServerApp } from '../app/index.js';
import { FileAccountStore } from '../auth/index.js';
import { FileNotificationStore } from '../notifications/index.js';
import { FileProjectStore } from '../projects/index.js';
import { FileStationStore } from '../stations/index.js';
import { FileSyncEventStore } from '../sync/index.js';
import { FileVersionStore, VersionService } from '../versions/index.js';

/** Workspace-relative directory holding every local-mode data file. */
export const LOCAL_STATE_DIR = '.cutwright/local';

/**
 * Resolves the local-mode state directory for one workspace.
 *
 * @param workspaceDir - Workspace root folder.
 * @returns Absolute path of `<workspace>/.cutwright/local`.
 */
export function localStateDirFor(workspaceDir: string): string {
  return join(resolve(workspaceDir), '.cutwright', 'local');
}

/** Options for {@link createLocalServerApp}. */
export interface LocalServerOptions {
  /** Workspace root whose `.cutwright/local/` folder holds all state. */
  workspaceDir: string;
  /** Clock injected into services and stores; defaults to wall time. */
  now?: (() => Date) | undefined;
}

/**
 * Builds the local-mode server app (D-53): one operator, no login, no
 * PostgreSQL, and every durable store file-backed under the workspace's
 * `.cutwright/local/` folder. The app registers the same web routes and
 * station services as server mode; only the storage adapters and the
 * auto-authenticated local owner session differ.
 *
 * @param options - Workspace root and optional clock.
 * @returns The local-mode server app.
 */
export function createLocalServerApp(options: LocalServerOptions): ServerApp {
  const stateDir = localStateDirFor(options.workspaceDir);
  const stationStore = new FileStationStore(join(stateDir, 'stations.json'));
  const versionService = new VersionService({
    editStore: stationStore,
    metadataStore: new FileVersionStore(join(stateDir, 'versions.json')),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  return createServerApp({
    localMode: true,
    store: new FileAccountStore(join(stateDir, 'accounts.json')),
    stationStore,
    projectStore: new FileProjectStore(join(stateDir, 'projects.json')),
    versionService,
    syncEventStore: new FileSyncEventStore(join(stateDir, 'events.json')),
    notificationStore: new FileNotificationStore(join(stateDir, 'notifications.json')),
    mediaRoot: join(stateDir, 'media'),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}
