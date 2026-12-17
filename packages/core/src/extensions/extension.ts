import type { Logger } from '../graph.js';
import type { AgentAdapter } from './agent.js';
import type { AuthProvider } from './auth.js';
import type { BlockPack } from './blocks.js';
import type { Importer } from './importer.js';
import type { PublishTarget } from './publish.js';
import type { RenderBackend } from './render-backend.js';
import type { StorageBackend } from './storage.js';
import type { Theme } from './theme.js';

/**
 * How an extension plugs in (`plan/architecture.md` section 19, D-43).
 *
 * An extension is an npm package (or a local path) named in `factory.yaml`
 * `extensions` (or the workspace config in standalone mode) that exports
 * a {@link CutwrightExtension}. It gets only the interface it implements,
 * never the database or another extension: the loader (P14.09a) hands it
 * an {@link ExtensionApi} that accepts registrations for the points it
 * declared and nothing else.
 */

/**
 * Semver of the published extension API (`@cutwright/extension-api`). A
 * breaking change to any interface below moves the major version
 * (section 20); the contract tests of P14.09d are the compatibility promise.
 */
export const EXTENSION_API_VERSION = '0.1.0' as const;

/**
 * Finding code for a malformed extension config entry or module shape
 * (loader boundary, `CR-E9901` in the P14 reserved range).
 */
export const EXTENSION_CONFIG_INVALID_CODE = 'CR-E9901';

/**
 * Finding code for a registration the loader refuses to isolate
 * (`CR-E9902`): an undeclared point, a duplicate, or an API major this
 * host does not support.
 */
export const EXTENSION_REGISTRATION_CODE = 'CR-E9902';

/**
 * Every extension point, in the order of section 19. `publish` and
 * `render-backend` are reserved: their interfaces exist, nothing built in
 * implements them yet.
 */
export const EXTENSION_POINTS = [
  'storage',
  'auth',
  'agent',
  'importer',
  'theme',
  'blocks',
  'publish',
  'render-backend',
] as const;

/**
 * One extension point name.
 */
export type ExtensionPoint = (typeof EXTENSION_POINTS)[number];

/**
 * The interface an extension implements for each point.
 */
export interface ExtensionPointInterfaces {
  storage: StorageBackend;
  auth: AuthProvider;
  agent: AgentAdapter;
  importer: Importer;
  theme: Theme;
  blocks: BlockPack;
  publish: PublishTarget;
  'render-backend': RenderBackend;
}

/**
 * Type guard for {@link ExtensionPoint}, for config read from
 * `factory.yaml` or a package manifest.
 *
 * @param value - Any value read from config.
 * @returns Whether `value` names an extension point.
 */
export function isExtensionPoint(value: unknown): value is ExtensionPoint {
  return typeof value === 'string' && (EXTENSION_POINTS as readonly string[]).includes(value);
}

/**
 * What an extension may read about its host.
 */
export interface ExtensionContext {
  /** The extension's own `config` block from `factory.yaml`, unvalidated. */
  readonly config: Readonly<Record<string, unknown>>;
  readonly log: Logger;
  /**
   * Reads one environment variable the extension's config names (for
   * example `bucket_env: CUTWRIGHT_S3_BUCKET`); secrets are passed by name
   * only and the value is never logged.
   */
  env(name: string): string | undefined;
}

/**
 * The object an extension's `register` receives.
 */
export interface ExtensionApi {
  readonly apiVersion: string;
  readonly context: ExtensionContext;
  /**
   * Registers one implementation. The loader rejects a point the
   * extension did not declare in {@link CutwrightExtension.points}.
   */
  register<P extends ExtensionPoint>(point: P, implementation: ExtensionPointInterfaces[P]): void;
}

/**
 * The module shape an extension package exports.
 */
export interface CutwrightExtension {
  /** Package name, for example `@cutwright/storage-s3`. */
  readonly name: string;
  /** The points this extension implements; it may register only these. */
  readonly points: readonly ExtensionPoint[];
  register(api: ExtensionApi): void | Promise<void>;
}
