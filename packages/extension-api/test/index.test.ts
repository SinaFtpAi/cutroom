import { describe, expect, expectTypeOf, it } from 'vitest';

import * as core from '@cutwright/core';
import type { AgentAdapter as CoreAgentAdapter } from '@cutwright/core';

import * as extensionApi from '../src/index.js';
import type { AgentAdapter, CutwrightExtension, StorageBackend } from '../src/index.js';

/**
 * Contract-freeze tests for `@cutwright/extension-api` (P14.09a): the
 * published surface is exactly core's extension interfaces, so an
 * extension built against it fits the server.
 */
describe('@cutwright/extension-api', () => {
  it('exports its package name', () => {
    expect(extensionApi.packageName).toBe('@cutwright/extension-api');
  });

  it('publishes the extension points and API version from core', () => {
    expect(extensionApi.EXTENSION_POINTS).toBe(core.EXTENSION_POINTS);
    expect(extensionApi.EXTENSION_API_VERSION).toBe(core.EXTENSION_API_VERSION);
    expect(extensionApi.isExtensionPoint).toBe(core.isExtensionPoint);
    expect(extensionApi.AGENT_ADAPTER_NAMES).toBe(core.AGENT_ADAPTER_NAMES);
    expectTypeOf<AgentAdapter>().toEqualTypeOf<CoreAgentAdapter>();
  });

  it('types a storage extension that registers through the API only', async () => {
    const objects = new Map<string, Uint8Array>();
    const storage: StorageBackend = {
      name: 'memory',
      async put(sha256, source) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of source) {
          chunks.push(chunk);
        }
        objects.set(sha256, Buffer.concat(chunks));
      },
      get: (sha256) => {
        const bytes = objects.get(sha256);
        return Promise.resolve(
          bytes === undefined
            ? undefined
            : (async function* yieldBytes() {
                await Promise.resolve();
                yield bytes;
              })(),
        );
      },
      has: (sha256) => Promise.resolve(objects.has(sha256)),
      async *list() {
        for (const [sha256, bytes] of objects) {
          yield { sha256, bytes: bytes.length };
          await Promise.resolve();
        }
      },
      delete: (sha256) => Promise.resolve(objects.delete(sha256)),
    };
    const registered: unknown[] = [];
    const extension: CutwrightExtension = {
      name: '@cutwright/storage-memory',
      points: ['storage'],
      register(api) {
        api.register('storage', storage);
      },
    };
    await extension.register({
      apiVersion: extensionApi.EXTENSION_API_VERSION,
      context: {
        config: {},
        log: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        env: () => undefined,
      },
      register: (_point, implementation) => {
        registered.push(implementation);
      },
    });
    expect(registered).toEqual([storage]);
  });
});
