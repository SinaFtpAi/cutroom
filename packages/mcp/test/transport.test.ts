import { finding } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import { refusalResult } from '../src/transport.js';

/**
 * The shared refusal shape both MCP servers return (fix round
 * P10.12): one helper in `transport.ts` replaces the verbatim copies
 * that lived in `server.ts` and `server-mode/server.ts`, so a client
 * parses the same envelope from either server. The server-level
 * suites (`server.test.ts`, `server-mode.test.ts`) pin the same
 * shape through real tool calls on both servers.
 */
describe('shared MCP transport helpers', () => {
  it('wraps refusal findings in an error envelope naming the tool', () => {
    const refusal = finding('CR-E8001', {
      message: 'Refused for the test.',
      hint: 'Fix the test input.',
      data: { field: 'text' },
    });
    const result = refusalResult('nonexistent_tool', [refusal]);

    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    const parsed = JSON.parse(result.content[0]?.text ?? '{}') as {
      ok: boolean;
      command: string;
      findings: { code: string; data?: Record<string, unknown> }[];
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.command).toBe('nonexistent_tool');
    expect(parsed.findings.map((item) => item.code)).toEqual(['CR-E8001']);
    expect(parsed.findings[0]?.data).toMatchObject({ field: 'text' });
  });

  it('keeps every finding when a guard refuses with more than one', () => {
    const first = finding('CR-E8001', { message: 'First refusal.' });
    const second = finding('CR-E8104', { message: 'Second refusal.' });
    const result = refusalResult('inbox', [first, second]);

    const parsed = JSON.parse(result.content[0]?.text ?? '{}') as {
      findings: { code: string }[];
    };
    expect(parsed.findings.map((item) => item.code)).toEqual(['CR-E8001', 'CR-E8104']);
  });
});
