import { describe, expect, it } from 'vitest';

import type { FetchLike } from '../src/api/client.js';
import { createConnectionStore } from '../src/connection/connection.js';
import {
  createEventStreamClient,
  nextBackoffMs,
  parseServerSentEventBlock,
} from '../src/events/stream.js';

/**
 * Event stream client with resume and the global connection state
 * (task P10.01): after a server restart the client reconnects and sends
 * the last event id, so no update is lost or repeated silently.
 */

describe('parseServerSentEventBlock', () => {
  it('parses id, event and data lines', () => {
    expect(parseServerSentEventBlock('id: 42\nevent: station.changed\ndata: {"a":1}')).toEqual({
      id: '42',
      event: 'station.changed',
      data: '{"a":1}',
    });
  });

  it('joins multi-line data and ignores comments and blank blocks', () => {
    expect(parseServerSentEventBlock(': ping\ndata: one\ndata: two')).toEqual({
      data: 'one\ntwo',
    });
    expect(parseServerSentEventBlock('')).toBeUndefined();
    expect(parseServerSentEventBlock(': ping')).toBeUndefined();
  });
});

describe('nextBackoffMs', () => {
  it('doubles from the base and stops at the cap', () => {
    expect(nextBackoffMs(0, 250, 5_000)).toBe(250);
    expect(nextBackoffMs(1, 250, 5_000)).toBe(500);
    expect(nextBackoffMs(10, 250, 5_000)).toBe(5_000);
  });
});

describe('connection store', () => {
  it('notifies subscribers on change and stops after unsubscribe', () => {
    const store = createConnectionStore();
    const seen: string[] = [];
    const unsubscribe = store.subscribe((state) => {
      seen.push(state);
    });
    store.setState('connected');
    unsubscribe();
    store.setState('reconnecting');
    expect(seen).toEqual(['connected']);
    expect(store.getState()).toBe('reconnecting');
  });
});

/**
 * One fake streaming response whose body yields the given chunks, then ends.
 *
 * @param chunks - Text chunks to yield.
 * @returns A response-like object for the fake fetch.
 */
function streamResponse(chunks: string[]): {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array>;
} {
  const encoder = new TextEncoder();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(encoder.encode(chunk));
    },
  });
  return { ok: true, status: 200, body };
}

describe('event stream client resume', () => {
  it('reconnects after the stream ends and sends the last event id', async () => {
    const lastEventIds: (string | undefined)[] = [];
    let callCount = 0;
    const fetchFn: FetchLike = (url, init) => {
      callCount += 1;
      const headers = new Headers(init?.headers);
      lastEventIds.push(headers.get('Last-Event-ID') ?? undefined);
      expect(url).toContain('/api/events');
      if (callCount === 1) {
        return Promise.resolve(streamResponse(['id: 7\ndata: {"type":"station.changed"}\n\n']));
      }
      return Promise.resolve(streamResponse(['id: 8\ndata: {"type":"hold.acquired"}\n\n']));
    };
    const received: string[] = [];
    const states: string[] = [];
    const controller = new AbortController();
    const client = createEventStreamClient({
      url: '/api/events',
      fetchFn,
      sleep: () => Promise.resolve(),
      onEvent: (event) => {
        received.push(`${event.id ?? '?'}:${event.data}`);
        if (event.id === '8') {
          controller.abort();
        }
      },
      onState: (state) => {
        states.push(state);
      },
    });
    await client.run(controller.signal);
    expect(received).toEqual(['7:{"type":"station.changed"}', '8:{"type":"hold.acquired"}']);
    expect(lastEventIds).toEqual([undefined, '7']);
    expect(states).toContain('connected');
    expect(states).toContain('reconnecting');
    expect(states.at(-1)).toBe('closed');
  });

  it('drops an unterminated final block and resumes from the last complete id', async () => {
    // The first connection delivers event 7 whole, then drops halfway
    // through event 8 (no blank-line terminator). The truncated block
    // must not be dispatched, and the reconnect must resume from 7 so
    // the server resends 8 whole.
    const lastEventIds: (string | undefined)[] = [];
    let callCount = 0;
    const fetchFn: FetchLike = (_url, init) => {
      callCount += 1;
      lastEventIds.push(new Headers(init?.headers).get('Last-Event-ID') ?? undefined);
      if (callCount === 1) {
        return Promise.resolve(
          streamResponse([
            'id: 7\ndata: {"type":"station.changed"}\n\n',
            'id: 8\ndata: {"type":"ho',
          ]),
        );
      }
      return Promise.resolve(streamResponse(['id: 8\ndata: {"type":"hold.acquired"}\n\n']));
    };
    const received: string[] = [];
    const controller = new AbortController();
    const client = createEventStreamClient({
      url: '/api/events',
      fetchFn,
      sleep: () => Promise.resolve(),
      onEvent: (event) => {
        received.push(`${event.id ?? '?'}:${event.data}`);
        if (event.id === '8') {
          controller.abort();
        }
      },
      onState: () => undefined,
    });
    await client.run(controller.signal);
    expect(received).toEqual(['7:{"type":"station.changed"}', '8:{"type":"hold.acquired"}']);
    expect(lastEventIds).toEqual([undefined, '7']);
  });

  it('doubles the delay across immediate closes, with no reset on an HTTP-ok reply', async () => {
    // A crash-looping server accepts each connection and closes it
    // before sending any event. The delays must still double
    // (250, 500, 1000, 2000), never pin at the base delay.
    const delays: number[] = [];
    const controller = new AbortController();
    const fetchFn: FetchLike = () => Promise.resolve(streamResponse([]));
    const client = createEventStreamClient({
      url: '/api/events',
      fetchFn,
      baseDelayMs: 250,
      maxDelayMs: 5_000,
      sleep: (ms) => {
        delays.push(ms);
        if (delays.length >= 4) {
          controller.abort();
        }
        return Promise.resolve();
      },
      onEvent: () => undefined,
      onState: () => undefined,
    });
    await client.run(controller.signal);
    expect(delays).toEqual([250, 500, 1_000, 2_000]);
  });

  it('resets the backoff only after a stream delivers an event', async () => {
    // First connection closes with no event (delay 250), the second
    // delivers an event and then closes (delay back to 250), and the
    // third closes empty again (delay doubles to 500).
    const delays: number[] = [];
    let callCount = 0;
    const fetchFn: FetchLike = () => {
      callCount += 1;
      if (callCount === 2) {
        return Promise.resolve(streamResponse(['id: 9\ndata: {"type":"hold.acquired"}\n\n']));
      }
      return Promise.resolve(streamResponse([]));
    };
    const controller = new AbortController();
    const client = createEventStreamClient({
      url: '/api/events',
      fetchFn,
      baseDelayMs: 250,
      maxDelayMs: 5_000,
      sleep: (ms) => {
        delays.push(ms);
        if (delays.length >= 3) {
          controller.abort();
        }
        return Promise.resolve();
      },
      onEvent: () => undefined,
      onState: () => undefined,
    });
    await client.run(controller.signal);
    expect(delays).toEqual([250, 250, 500]);
    expect(callCount).toBe(3);
  });

  it('reports reconnecting after a failed fetch, then stops on abort', async () => {
    let calls = 0;
    const fetchFn: FetchLike = () => {
      calls += 1;
      return Promise.reject(new Error('server restarting'));
    };
    const states: string[] = [];
    const controller = new AbortController();
    const client = createEventStreamClient({
      url: '/api/events',
      fetchFn,
      sleep: () => {
        controller.abort();
        return Promise.resolve();
      },
      onEvent: () => undefined,
      onState: (state) => {
        states.push(state);
      },
    });
    await client.run(controller.signal);
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(states).toContain('reconnecting');
    expect(states.at(-1)).toBe('closed');
  });
});
