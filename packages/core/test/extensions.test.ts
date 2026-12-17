import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  AGENT_ADAPTER_NAMES,
  AGENT_OUTPUT_REJECTED_CODE,
  AGENT_ROLES,
  EXTENSION_API_VERSION,
  EXTENSION_POINTS,
  FINDINGS,
  USAGE_WINDOW_KINDS,
  isExtensionPoint,
} from '../src/index.js';
import type {
  AgentAdapter,
  AgentJob,
  AgentResult,
  CutwrightExtension,
  ExtensionApi,
  ExtensionPointInterfaces,
  StorageBackend,
} from '../src/index.js';

/**
 * Contract-freeze tests for the extension points of
 * `plan/architecture.md` section 19 and the agent runner contract of
 * section 14. The lists are frozen: a change needs a root ruling.
 */
describe('extension points (architecture section 19)', () => {
  it('lists every point in section 19 order, reserved ones last', () => {
    expect(EXTENSION_POINTS).toEqual([
      'storage',
      'auth',
      'agent',
      'importer',
      'theme',
      'blocks',
      'publish',
      'render-backend',
    ]);
  });

  it('starts the published API at a semver version', () => {
    expect(EXTENSION_API_VERSION).toMatch(/^\d+\.\d+\.\d+$/u);
  });

  it.each([...EXTENSION_POINTS])('recognises %s as a point', (point) => {
    expect(isExtensionPoint(point)).toBe(true);
  });

  it.each(['database', 'Storage', '', 7, null])('rejects %j as a point', (value) => {
    expect(isExtensionPoint(value)).toBe(false);
  });

  it('maps every point to exactly one interface', () => {
    expectTypeOf<keyof ExtensionPointInterfaces>().toEqualTypeOf<
      (typeof EXTENSION_POINTS)[number]
    >();
    expectTypeOf<ExtensionPointInterfaces['agent']>().toEqualTypeOf<AgentAdapter>();
    expectTypeOf<ExtensionPointInterfaces['storage']>().toEqualTypeOf<StorageBackend>();
  });

  it('lets an extension register only the interface of the point it names', () => {
    const registered: string[] = [];
    const theme = {
      name: 'sample-light',
      mode: 'light' as const,
      tokens: { 'color.surface': '#ffffff' },
      fonts: [],
      defaultLanguage: 'en',
    };
    const extension: CutwrightExtension = {
      name: '@cutwright/sample-theme',
      points: ['theme'],
      register(api) {
        api.register('theme', theme);
      },
    };
    const api: ExtensionApi = {
      apiVersion: EXTENSION_API_VERSION,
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
      register(point) {
        registered.push(point);
      },
    };
    void extension.register(api);
    expect(registered).toEqual(['theme']);
    // @ts-expect-error a theme is not a storage backend
    api.register('storage', theme);
  });
});

describe('agent runner contract (architecture section 14)', () => {
  it('freezes the built-in adapters, roles and usage windows', () => {
    expect(AGENT_ADAPTER_NAMES).toEqual(['opencode', 'codex', 'claude', 'agy', 'fake']);
    expect(AGENT_ROLES).toEqual(['station', 'judge', 'learning', 'triage']);
    expect(USAGE_WINDOW_KINDS).toEqual(['5h', 'day', 'week']);
  });

  it('registers the rejected-output finding code', () => {
    expect(AGENT_OUTPUT_REJECTED_CODE).toBe('CR-E9301');
    expect(FINDINGS[AGENT_OUTPUT_REJECTED_CODE]?.severity).toBe('error');
  });

  it('accepts a minimal adapter that answers a job without changes', async () => {
    const adapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: (job: AgentJob): Promise<AgentResult> =>
        Promise.resolve({
          outcome: 'no-change',
          changedFiles: [],
          summary: `nothing to do for ${job.id}`,
          reportEvents: [],
        }),
    };
    const job: AgentJob = {
      id: 'job-1',
      role: 'station',
      station: 'captions',
      sandboxDir: '/tmp/sandbox',
      bundle: {
        skill: 'skill.md',
        playbook: 'playbook.md',
        preset: 'preset.yaml',
        examples: [],
        notes: [],
        stills: [],
        findings: [],
      },
      mcp: { command: 'cutwright', args: ['mcp', '--edit', '.', '--scope', 'captions'] },
      model: 'provider/model',
      account: 'main',
      maxSeconds: 600,
    };
    const result = await adapter.run(job, new AbortController().signal);
    expect(result).toEqual({
      outcome: 'no-change',
      changedFiles: [],
      summary: 'nothing to do for job-1',
      reportEvents: [],
    });
  });
});
