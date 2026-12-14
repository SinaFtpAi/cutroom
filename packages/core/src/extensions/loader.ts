import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { CutroomError, finding } from '../findings.js';
import type { Logger } from '../graph.js';
import { isPlainRecord } from '../plain-record.js';
import { ExtensionRegistry, parseExtensionConfigEntries } from './extension-registry.js';
import type { ExtensionConfigEntry, LoadExtensionsOptions } from './extension-registry.js';
import {
  EXTENSION_API_VERSION,
  EXTENSION_CONFIG_INVALID_CODE,
  EXTENSION_POINTS,
  EXTENSION_REGISTRATION_CODE,
  isExtensionPoint,
} from './extension.js';
import type { CutroomExtension, ExtensionApi, ExtensionPoint } from './extension.js';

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
function configInvalid(message: string, data: Record<string, unknown>): CutroomError {
  return new CutroomError(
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
function registrationRefused(extensionName: string, message: string): CutroomError {
  return new CutroomError(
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
 * @throws {CutroomError} `CR-E9901` when the shape is wrong.
 */
export function extensionFromModule(value: unknown, specifier: string): CutroomExtension {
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
  const extension = candidate as Partial<CutroomExtension>;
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
  return extension as CutroomExtension;
}

/**
 * Loads one extension module with a dynamic import. Bare specifiers
 * resolve through Node's package resolution (the installed packages);
 * `./`, `../`, `/` and `file:` specifiers resolve against the current
 * working directory, which is how a local path extension is named.
 *
 * @param specifier - Package name or local path.
 * @returns The imported module namespace.
 */
async function importExtensionModule(specifier: string): Promise<unknown> {
  const isPath =
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    specifier.startsWith('/') ||
    specifier.startsWith('file:');
  if (!isPath) {
    return import(specifier) as Promise<unknown>;
  }
  const href = specifier.startsWith('file:') ? specifier : pathToFileURL(resolve(specifier)).href;
  return import(href) as Promise<unknown>;
}

/**
 * Validates and registers one already-imported extension. This is the
 * seam tests and embedded hosts use when they hold the module object;
 * {@link loadExtensions} adds specifier resolution and config parsing.
 *
 * @param extension - The extension module shape.
 * @param registry - The registry collecting registrations.
 * @param context - The context the extension reads (config, log, env).
 * @param apiVersion - The API version handed to the extension.
 * @returns The registry, for chaining.
 * @throws {CutroomError} `CR-E9902` for undeclared points, a second
 *   registration for one point, or a duplicate extension name.
 */
export async function registerExtension(
  extension: CutroomExtension,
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
  const api: ExtensionApi = {
    apiVersion,
    context,
    register(point, implementation) {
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
      registry.add({ extension: extension.name, point, implementation });
    },
  };
  try {
    await extension.register(api);
  } catch (error) {
    if (error instanceof CutroomError) {
      throw error;
    }
    throw new CutroomError(
      finding(EXTENSION_REGISTRATION_CODE, {
        message: `Extension ${extension.name} failed while registering.`,
        hint: 'Read the extension error with --debug, fix the package, then restart.',
        data: { extension: extension.name },
      }),
      { cause: error },
    );
  }
  return registry;
}

/**
 * Parses the raw `extensions` value of a config file: an array of
 * entries, each validated against the config entry schema.
 *
 * @param value - The parsed YAML value under `extensions`.
 * @returns The validated entries.
 * @throws {CutroomError} `CR-E9901` for any malformed entry.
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
 * @throws {CutroomError} `CR-E9901` for malformed config or modules,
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
      throw new CutroomError(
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
        `Extension ${extension.name} was built for API ${declaredVersion}; this Cutroom supports ${supportedVersion}.`,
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
