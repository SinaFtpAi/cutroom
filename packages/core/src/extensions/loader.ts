import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CutwrightError, finding } from '../findings.js';
import type { Logger } from '../graph.js';
import { isPlainRecord } from '../plain-record.js';
import { ExtensionRegistry, parseExtensionConfigEntries } from './extension-registry.js';
import type {
  ExtensionConfigEntry,
  ExtensionRegistration,
  LoadExtensionsOptions,
} from './extension-registry.js';
import {
  EXTENSION_API_VERSION,
  EXTENSION_CONFIG_INVALID_CODE,
  EXTENSION_POINTS,
  EXTENSION_REGISTRATION_CODE,
  isExtensionPoint,
} from './extension.js';
import type { CutwrightExtension, ExtensionApi, ExtensionPoint } from './extension.js';

/**
 * The extension loader (`plan/architecture.md` section 19, P14.09a):
 * reads `factory.yaml` `extensions` entries, imports each package,
 * checks its shape and API version, and hands it an
 * {@link ExtensionApi} that accepts only the points it declared. An
 * extension never sees the database or another extension: registrations
 * land in an {@link ExtensionRegistry} the host reads by point.
 */

export { EXTENSION_CONFIG_INVALID_CODE, EXTENSION_REGISTRATION_CODE };
export { ExtensionRegistry } from './extension-registry.js';
export type {
  ExtensionConfigEntry,
  ExtensionRegistration,
  LoadExtensionsOptions,
} from './extension-registry.js';

/**
 * No-op logger used when the host passes none: extension loading must
 * never require a logging setup just to run.
 */
const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/**
 * Builds the config-invalid error for one entry.
 *
 * @param message - What is wrong with the entry.
 * @param data - Structured detail for the finding.
 * @returns The error to throw at the loader boundary.
 */
function configInvalid(message: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(
    finding(EXTENSION_CONFIG_INVALID_CODE, {
      message,
      hint: 'Fix the extensions entry in factory.yaml: each entry needs a package name or path and an optional config object.',
      data,
    }),
  );
}

/**
 * Builds the registration-refused error for one extension.
 *
 * @param extensionName - The extension that attempted the registration.
 * @param message - What was refused and why.
 * @returns The error to throw at the loader boundary.
 */
function registrationRefused(extensionName: string, message: string): CutwrightError {
  return new CutwrightError(
    finding(EXTENSION_REGISTRATION_CODE, {
      message,
      hint: 'Register only the points declared by the extension, once per point, at a supported API version.',
      data: { extension: extensionName },
    }),
  );
}

/**
 * Major version of one semver string, for compatibility checks: an
 * extension built against a newer major API cannot be trusted with
 * this host, and an older major may have lost guarantees this host
 * relies on, so only the same major loads.
 *
 * @param version - The semver string.
 * @returns The numeric major, or undefined when unparseable.
 */
function majorVersion(version: string): number | undefined {
  const match = /^(\d+)\.\d+\.\d+$/u.exec(version.trim());
  return match === null ? undefined : Number(match[1]);
}

/**
 * Reads the optional `apiVersion` a module or extension may pin
 * itself to, without trusting the shape beyond that one string.
 *
 * @param value - The module or extension value.
 * @returns The declared version, or undefined when none is pinned.
 */
function declaredApiVersion(value: unknown): string | undefined {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return undefined;
  }
  const version = (value as Record<string, unknown>).apiVersion;
  return typeof version === 'string' ? version : undefined;
}

/**
 * Narrows one unknown module value to an extension shape, checking the
 * name, the declared points and the register function. Accepts the
 * three shapes a package may export: the extension itself, a named
 * `extension` export, or a default export.
 *
 * @param value - The imported module value.
 * @param specifier - The package specifier, for error messages.
 * @returns The validated extension.
 * @throws {CutwrightError} `CR-E9901` when the shape is wrong.
 */
export function extensionFromModule(value: unknown, specifier: string): CutwrightExtension {
  const candidate = ((): unknown => {
    if (!isPlainRecord(value) && typeof value !== 'function') {
      return undefined;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.register === 'function') {
      return record;
    }
    if (isPlainRecord(record.extension) || typeof record.extension === 'function') {
      return record.extension;
    }
    if (isPlainRecord(record.default) || typeof record.default === 'function') {
      return record.default;
    }
    return undefined;
  })();
  if (candidate === undefined) {
    throw configInvalid(`Extension package ${specifier} exports no extension.`, {
      package: specifier,
    });
  }
  const extension = candidate as Partial<CutwrightExtension>;
  if (typeof extension.name !== 'string' || extension.name.length === 0) {
    throw configInvalid(`Extension package ${specifier} has no name.`, { package: specifier });
  }
  if (typeof extension.register !== 'function') {
    throw configInvalid(`Extension ${extension.name} has no register function.`, {
      package: specifier,
      extension: extension.name,
    });
  }
  if (!Array.isArray(extension.points) || extension.points.length === 0) {
    throw configInvalid(`Extension ${extension.name} declares no points.`, {
      package: specifier,
      extension: extension.name,
    });
  }
  for (const point of extension.points) {
    if (!isExtensionPoint(point)) {
      throw configInvalid(`Extension ${extension.name} declares unknown point ${String(point)}.`, {
        package: specifier,
        extension: extension.name,
        point: String(point),
      });
    }
  }
  // An optional module-level apiVersion pins the build to one major.
  const declaredVersion = declaredApiVersion(value) ?? declaredApiVersion(extension);
  if (declaredVersion !== undefined && majorVersion(declaredVersion) === undefined) {
    throw configInvalid(
      `Extension ${extension.name} declares unparseable API version ${declaredVersion}.`,
      { package: specifier, extension: extension.name },
    );
  }
  return extension as CutwrightExtension;
}

/**
 * Extension entry files tried, in order, when a local folder has no
 * package entry: the built-in index shapes of a small extension package.
 */
const DEFAULT_ENTRY_FILES = ['index.mjs', 'index.js'] as const;

/**
 * Whether a specifier names a filesystem path rather than an installed
 * package (bare specifiers like `@scope/name` stay with Node).
 *
 * @param specifier - The config entry package value.
 * @returns True for `./`, `../`, `/` and `file:` specifiers.
 */
function isLocalSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    specifier.startsWith('/') ||
    specifier.startsWith('file:')
  );
}

/**
 * Reads the entry file a local extension package names in its
 * package.json: the `exports` string or its `.`/`import`/`default`
 * target, else `module`, else `main`.
 *
 * @param packageJson - The parsed package.json value.
 * @returns The entry path relative to the package, or undefined.
 */
function packageEntryField(packageJson: unknown): string | undefined {
  if (!isPlainRecord(packageJson)) {
    return undefined;
  }
  const exportsField = packageJson.exports;
  if (typeof exportsField === 'string') {
    return exportsField;
  }
  if (isPlainRecord(exportsField)) {
    const dot = exportsField['.'];
    if (typeof dot === 'string') {
      return dot;
    }
    if (isPlainRecord(dot)) {
      for (const condition of ['import', 'default', 'node']) {
        const target = dot[condition];
        if (typeof target === 'string') {
          return target;
        }
      }
    }
  }
  for (const field of ['module', 'main']) {
    const value = packageJson[field];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Resolves one extension specifier to the URL a dynamic import can
 * load. Bare package names pass through; local paths resolve against
 * the working directory, and a folder resolves through its
 * package.json entry or default index file, because Node's ESM loader
 * refuses directory imports. Configuration errors (a folder with no
 * entry, unreadable package.json) surface as `CR-E9901` here, before
 * any work starts.
 *
 * @param specifier - Package name or local path from the config entry.
 * @param cwd - Working directory local paths resolve against.
 * @returns A bare package name or a `file:` URL of the entry module.
 * @throws {CutwrightError} `CR-E9901` when a local path has no entry.
 */
export async function resolveExtensionSpecifier(
  specifier: string,
  cwd: string = process.cwd(),
): Promise<string> {
  if (!isLocalSpecifier(specifier)) {
    return specifier;
  }
  const path = specifier.startsWith('file:') ? fileURLToPath(specifier) : resolve(cwd, specifier);
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    throw configInvalid(`Extension path ${specifier} does not exist.`, {
      package: specifier,
      path,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  if (info.isFile()) {
    return pathToFileURL(path).href;
  }
  if (!info.isDirectory()) {
    throw configInvalid(`Extension path ${specifier} is not a file or folder.`, {
      package: specifier,
      path,
    });
  }
  let packageJson: unknown;
  try {
    packageJson = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
  } catch (error) {
    throw configInvalid(`Extension folder ${specifier} has no readable package.json.`, {
      package: specifier,
      path,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  const entry = packageEntryField(packageJson) ?? DEFAULT_ENTRY_FILES[0];
  const entryPath = resolve(path, entry);
  const entryInfo = await stat(entryPath).catch(() => undefined);
  if (!entryInfo?.isFile()) {
    throw configInvalid(`Extension folder ${specifier} entry ${entry} does not exist.`, {
      package: specifier,
      path: entryPath,
    });
  }
  return pathToFileURL(entryPath).href;
}

/**
 * Loads one extension module with a dynamic import. Bare specifiers
 * resolve through Node's package resolution (the installed packages);
 * `./`, `../`, `/` and `file:` specifiers resolve through
 * {@link resolveExtensionSpecifier}, which absorbs Node's refusal of
 * directory imports.
 *
 * @param specifier - Package name or local path.
 * @returns The imported module namespace.
 */
async function importExtensionModule(specifier: string): Promise<unknown> {
  return import(await resolveExtensionSpecifier(specifier)) as Promise<unknown>;
}

/**
 * Validates and registers one already-imported extension. This is the
 * seam tests and embedded hosts use when they hold the module object;
 * {@link loadExtensions} adds specifier resolution and config parsing.
 * Registrations stage privately and commit to the registry only when
 * `register` succeeds; the api closes afterwards, so a failed or
 * retained registration can never land late registrations.
 *
 * @param extension - The extension module shape.
 * @param registry - The registry collecting registrations.
 * @param context - The context the extension reads (config, log, env).
 * @param apiVersion - The API version handed to the extension.
 * @returns The registry, for chaining.
 * @throws {CutwrightError} `CR-E9902` for undeclared points, a second
 *   registration for one point, or a duplicate extension name.
 */
export async function registerExtension(
  extension: CutwrightExtension,
  registry: ExtensionRegistry,
  context: ExtensionApi['context'] = {
    config: {},
    log: noopLogger,
    env: (name: string) => process.env[name],
  },
  apiVersion: string = EXTENSION_API_VERSION,
): Promise<ExtensionRegistry> {
  const declared = new Set<ExtensionPoint>();
  for (const point of extension.points) {
    if (!isExtensionPoint(point)) {
      throw registrationRefused(
        extension.name,
        `Extension ${extension.name} declares unknown point ${String(point)}.`,
      );
    }
    declared.add(point);
  }
  if (registry.extensions().includes(extension.name)) {
    throw registrationRefused(extension.name, `Extension ${extension.name} is already loaded.`);
  }
  const registeredHere = new Set<ExtensionPoint>();
  // Registrations stage here and commit to the registry only after
  // `register` returns successfully: an extension that registers and
  // then throws must leave nothing visible to a direct-seam host
  // holding this registry, or isolation was promised but not kept.
  const staged: ExtensionRegistration[] = [];
  let closed = false;
  const api: ExtensionApi = {
    apiVersion,
    context,
    register(point, implementation) {
      if (closed) {
        throw registrationRefused(
          extension.name,
          `Extension ${extension.name} tried to register ${point} after its registration closed.`,
        );
      }
      if (!declared.has(point)) {
        throw registrationRefused(
          extension.name,
          `Extension ${extension.name} tried to register ${point}, which it did not declare. Declared points: ${[...declared].join(', ') || 'none'}.`,
        );
      }
      if (registeredHere.has(point)) {
        throw registrationRefused(
          extension.name,
          `Extension ${extension.name} registered ${point} twice.`,
        );
      }
      registeredHere.add(point);
      staged.push({ extension: extension.name, point, implementation });
    },
  };
  try {
    await extension.register(api);
  } catch (error) {
    closed = true;
    if (error instanceof CutwrightError) {
      throw error;
    }
    throw new CutwrightError(
      finding(EXTENSION_REGISTRATION_CODE, {
        message: `Extension ${extension.name} failed while registering.`,
        hint: 'Read the extension error with --debug, fix the package, then restart.',
        data: { extension: extension.name },
      }),
      { cause: error },
    );
  }
  // Success: close the api so a retained reference cannot register
  // late additions behind the host's back, then commit the staged set.
  closed = true;
  for (const registration of staged) {
    registry.add(registration);
  }
  return registry;
}

/**
 * Parses the raw `extensions` value of a config file: an array of
 * entries, each validated against the config entry schema.
 *
 * @param value - The parsed YAML value under `extensions`.
 * @returns The validated entries.
 * @throws {CutwrightError} `CR-E9901` for any malformed entry.
 */
export function parseExtensionConfig(value: unknown): ExtensionConfigEntry[] {
  return parseExtensionConfigEntries(value);
}

/**
 * Loads every configured extension into one registry, in config order.
 * Each extension receives only its own config block and an environment
 * reader; secrets travel as names and are resolved by the extension.
 *
 * @param entries - Raw config entries (validated here, at the boundary).
 * @param options - Module loader, env reader, logger and API version.
 * @returns The collected registrations.
 * @throws {CutwrightError} `CR-E9901` for malformed config or modules,
 *   `CR-E9902` for refused registrations or an incompatible API major.
 */
export async function loadExtensions(
  entries: unknown,
  options: LoadExtensionsOptions = {},
): Promise<ExtensionRegistry> {
  const parsed = parseExtensionConfig(entries);
  const supportedVersion = options.apiVersion ?? EXTENSION_API_VERSION;
  const supportedMajor = majorVersion(supportedVersion);
  const loadModule = options.loadModule ?? importExtensionModule;
  const registry = new ExtensionRegistry();
  for (const entry of parsed) {
    let moduleValue: unknown;
    try {
      moduleValue = await loadModule(entry.package);
    } catch (error) {
      throw new CutwrightError(
        finding(EXTENSION_CONFIG_INVALID_CODE, {
          message: `Extension package ${entry.package} could not be loaded.`,
          hint: 'Install the package named in factory.yaml, or fix its path, then restart.',
          data: { package: entry.package },
        }),
        { cause: error },
      );
    }
    const extension = extensionFromModule(moduleValue, entry.package);
    const declaredVersion = declaredApiVersion(moduleValue) ?? declaredApiVersion(extension);
    if (declaredVersion !== undefined && majorVersion(declaredVersion) !== supportedMajor) {
      throw registrationRefused(
        extension.name,
        `Extension ${extension.name} was built for API ${declaredVersion}; this Cutwright supports ${supportedVersion}.`,
      );
    }
    const context: ExtensionApi['context'] = {
      config: entry.config ?? {},
      log: options.log ?? noopLogger,
      env: options.env ?? ((name: string) => process.env[name]),
    };
    await registerExtension(extension, registry, context, supportedVersion);
  }
  return registry;
}

/**
 * Every extension point name, re-exported for config writers that want
 * the closed list without importing the whole surface.
 */
export { EXTENSION_POINTS };
