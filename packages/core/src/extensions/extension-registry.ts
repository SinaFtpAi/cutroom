import { z } from 'zod';

import { CutwrightError, finding } from '../findings.js';
import type { Logger } from '../graph.js';
import { EXTENSION_CONFIG_INVALID_CODE } from './extension.js';
import type { ExtensionPoint, ExtensionPointInterfaces } from './extension.js';

/**
 * The extension registry and config boundary (`plan/architecture.md`
 * section 19, P14.09a split from the loader): parsed `extensions`
 * entries and the registrations a host collects by point. The loader
 * (`loader.ts`) enforces isolation before anything lands here.
 */

/**
 * Boundary schema for one `extensions` entry of `factory.yaml` (or the
 * workspace config): a package name or path plus its own config block.
 * Unknown keys are refused so a typo fails at startup, not silently.
 */
export const ExtensionConfigEntrySchema = z.strictObject({
  package: z.string().min(1),
  config: z.record(z.string(), z.unknown()).optional(),
});

/**
 * One parsed `extensions` entry: the package to load and its config.
 */
export type ExtensionConfigEntry = z.infer<typeof ExtensionConfigEntrySchema>;

/**
 * Options for {@link loadExtensions}.
 */
export interface LoadExtensionsOptions {
  /** Module loader; defaults to a dynamic import of the specifier. */
  loadModule?: (specifier: string) => Promise<unknown>;
  /** Environment reader for secret names; defaults to `process.env`. */
  env?: (name: string) => string | undefined;
  /** Logger handed to extensions through their context. */
  log?: Logger;
  /** API version this host supports; defaults to the published one. */
  apiVersion?: string;
}

/**
 * One registered implementation and the extension that provided it.
 */
export interface ExtensionRegistration<P extends ExtensionPoint = ExtensionPoint> {
  /** Name of the extension package that registered the implementation. */
  extension: string;
  /** The extension point the implementation serves. */
  point: P;
  /** The implementation, at the point's interface type. */
  implementation: ExtensionPointInterfaces[P];
}

/**
 * The registrations one host collected, read by point. The host picks
 * the implementation per point (for example the first storage backend
 * mirrors originals); the registry itself never chooses policy.
 */
export class ExtensionRegistry {
  /** Registrations by point, in registration order. */
  readonly #byPoint = new Map<ExtensionPoint, ExtensionRegistration[]>();

  /** Extension names that registered at least one implementation. */
  readonly #names: string[] = [];

  /**
   * Records one registration. Callers go through the loader, which
   * enforces declaration and duplicate rules before this point.
   *
   * @param registration - The implementation and its provider.
   */
  add(registration: ExtensionRegistration): void {
    const existing = this.#byPoint.get(registration.point) ?? [];
    existing.push(registration);
    this.#byPoint.set(registration.point, existing);
    if (!this.#names.includes(registration.extension)) {
      this.#names.push(registration.extension);
    }
  }

  /**
   * The first implementation registered for one point, if any.
   *
   * @param point - The extension point.
   * @returns The registration, or undefined when nobody serves the point.
   */
  get<P extends ExtensionPoint>(point: P): ExtensionRegistration<P> | undefined {
    return (this.#byPoint.get(point) ?? [])[0] as ExtensionRegistration<P> | undefined;
  }

  /**
   * Every implementation registered for one point, in order.
   *
   * @param point - The extension point.
   * @returns The registrations for the point (empty when none).
   */
  list<P extends ExtensionPoint>(point: P): ExtensionRegistration<P>[] {
    return ((this.#byPoint.get(point) ?? []) as ExtensionRegistration<P>[]).slice();
  }

  /**
   * Names of the extensions that registered something, in load order.
   *
   * @returns The extension names.
   */
  extensions(): string[] {
    return this.#names.slice();
  }
}

/**
 * Parses the raw `extensions` value of a config file: an array of
 * entries, each validated against {@link ExtensionConfigEntrySchema}.
 *
 * @param value - The parsed YAML value under `extensions`.
 * @returns The validated entries.
 * @throws {CutwrightError} `CR-E9901` for any malformed entry.
 */
export function parseExtensionConfigEntries(value: unknown): ExtensionConfigEntry[] {
  if (!Array.isArray(value)) {
    throw new CutwrightError(
      finding(EXTENSION_CONFIG_INVALID_CODE, {
        message: 'The extensions config must be a list of entries.',
      }),
    );
  }
  return value.map((entry, index) => {
    const parsed = ExtensionConfigEntrySchema.safeParse(entry);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new CutwrightError(
        finding(EXTENSION_CONFIG_INVALID_CODE, {
          message: `Extension config entry ${String(index)} is invalid: ${first?.message ?? 'invalid entry'}.`,
          data: { index },
        }),
      );
    }
    return parsed.data;
  });
}
