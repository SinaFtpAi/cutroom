import { describe, expect, expectTypeOf, it } from 'vitest';

import type { Finding } from '@cutwright/core';

import type { BridgeLogLine, BridgeRequest, BridgeResponse } from '../src/index.js';
import { BRIDGE_PROTOCOL_VERSION } from '../src/index.js';

describe('@cutwright/bridge protocol (architecture section 6)', () => {
  it('pins protocol version 1', () => {
    expect(BRIDGE_PROTOCOL_VERSION).toBe(1);
    expectTypeOf(BRIDGE_PROTOCOL_VERSION).toEqualTypeOf<1>();
  });

  it('types the stdin request object exactly as section 6', () => {
    expectTypeOf<BridgeRequest>().toEqualTypeOf<{
      protocol: 1;
      operation: string;
      params: Record<string, unknown>;
      inputs: Record<string, string>;
      out_dir: string;
      tmp_dir: string;
    }>();
    const request: BridgeRequest = {
      protocol: BRIDGE_PROTOCOL_VERSION,
      operation: 'transcribe',
      params: { language: 'fa' },
      inputs: { audio: '/tmp/in/audio.wav' },
      out_dir: '/tmp/out',
      tmp_dir: '/tmp/tmp',
    };
    expect(request.protocol).toBe(1);
    expect(request.inputs.audio).toBe('/tmp/in/audio.wav');
  });

  it('types the single stdout response object with core findings', () => {
    expectTypeOf<BridgeResponse>().toEqualTypeOf<{
      protocol: 1;
      ok: boolean;
      outputs: Record<string, string>;
      findings: Finding[];
      tool_version: string;
      stderrTail?: readonly string[] | undefined;
    }>();
    const finding: Finding = {
      code: 'CR-E2001',
      severity: 'error',
      message: 'Tool crashed.',
      hint: 'Run cutwright doctor.',
    };
    const response: BridgeResponse = {
      protocol: 1,
      ok: false,
      outputs: {},
      findings: [finding],
      tool_version: '1.2.3',
    };
    expect(response.ok).toBe(false);
    expect(response.findings[0]?.code).toBe('CR-E2001');
  });

  it('types stderr log lines as level and message JSON lines', () => {
    expectTypeOf<BridgeLogLine>().toEqualTypeOf<{
      level: string;
      msg: string;
      [key: string]: unknown;
    }>();
    expectTypeOf<BridgeLogLine['level']>().toEqualTypeOf<string>();
    expectTypeOf<BridgeLogLine['msg']>().toEqualTypeOf<string>();
    expectTypeOf<BridgeLogLine['node']>().toEqualTypeOf<unknown>();
    const line: BridgeLogLine = { level: 'info', msg: 'started', node: 'transcribe' };
    expect(line.level).toBe('info');
    expect(line.extra).toBeUndefined();
  });
});
