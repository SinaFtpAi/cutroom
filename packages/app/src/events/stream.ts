import type { FetchLike } from '../api/client.js';
import type { ConnectionState } from '../connection/connection.js';

/**
 * The event stream client with resume (task P10.01): it reads
 * Server-Sent Events from `GET /api/events`, remembers the last event
 * id, and after any drop, including a server restart, reconnects
 * with a `Last-Event-ID` header so the server replays what was
 * missed. Reconnect delays double from a base to a cap, with no
 * randomness, so behaviour stays deterministic and testable.
 */

/**
 * One parsed Server-Sent Event block.
 */
export interface ServerSentEvent {
  id?: string;
  event?: string;
  data: string;
}

/**
 * Parses one SSE block (the text between blank lines) into its
 * fields. Comment lines (starting with `:`) are keep-alive noise and
 * yield nothing on their own; multiple `data:` lines join with a
 * newline, as the SSE format specifies.
 *
 * @param block - One block without its trailing blank line.
 * @returns The parsed event, or `undefined` for an empty or
 * comment-only block.
 */
export function parseServerSentEventBlock(block: string): ServerSentEvent | undefined {
  let id: string | undefined;
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) {
      continue;
    }
    const colonIndex = line.indexOf(':');
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    // A field value loses exactly one leading space in SSE framing.
    const rawValue = colonIndex === -1 ? '' : line.slice(colonIndex + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
    if (field === 'id') {
      id = value;
    } else if (field === 'event') {
      event = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }
  if (id === undefined && event === undefined && dataLines.length === 0) {
    return undefined;
  }
  return {
    ...(id === undefined ? {} : { id }),
    ...(event === undefined ? {} : { event }),
    data: dataLines.join('\n'),
  };
}

/**
 * Whether a run signal has aborted. A helper (instead of reading
 * `signal.aborted` inline) because TypeScript narrows the property
 * at the loop head and then reports the in-loop check as always
 * false, while an `await` in between can of course abort it.
 *
 * @param signal - The run signal.
 * @returns True when the run should stop.
 */
function isRunAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * The reconnect delay for one attempt: doubled each time from the
 * base, capped, with no jitter so tests can pin the exact sequence.
 *
 * @param attempt - Zero-based attempt number.
 * @param baseMs - First delay in milliseconds.
 * @param maxMs - Longest delay in milliseconds.
 * @returns The delay in milliseconds.
 */
export function nextBackoffMs(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** attempt);
}

/**
 * Options for {@link createEventStreamClient}.
 */
export interface EventStreamOptions {
  /** Stream URL, normally `/api/events`. */
  url: string;
  /** Fetch to use; the browser `fetch` by default. */
  fetchFn?: FetchLike;
  /** How to wait between attempts; a timer by default. Tests pass an instant sleep. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** First reconnect delay in milliseconds. Default 250. */
  baseDelayMs?: number;
  /** Longest reconnect delay in milliseconds. Default 5000. */
  maxDelayMs?: number;
  /** Called for every parsed event, in arrival order. */
  onEvent: (event: ServerSentEvent) => void;
  /** Called whenever the connection state changes. */
  onState: (state: ConnectionState) => void;
}

/**
 * The running event stream client.
 */
export interface EventStreamClient {
  /**
   * Connects and keeps reconnecting until `signal` aborts. Resolves
   * when aborted; it never rejects for a dropped connection, because
   * a drop is a normal state to report, not a caller error.
   *
   * @param signal - Aborts the run, including an in-flight fetch.
   */
  run(signal: AbortSignal): Promise<void>;
}

/**
 * Splits a growing text buffer into complete SSE blocks. Blocks end
 * at a blank line; CRLF is normalised first so clients work with
 * either framing.
 *
 * @param buffer - Text received so far, which may end mid-block.
 * @returns The complete blocks and the leftover partial block.
 */
function splitBlocks(buffer: string): { blocks: string[]; rest: string } {
  const normalised = buffer.replace(/\r\n/g, '\n');
  const parts = normalised.split('\n\n');
  return { blocks: parts.slice(0, -1), rest: parts.at(-1) ?? '' };
}

/**
 * Creates the resuming event stream client.
 *
 * @param options - URL, fetch, sleep and the event and state sinks.
 * @returns The client; nothing connects until {@link EventStreamClient.run}.
 */
export function createEventStreamClient(options: EventStreamOptions): EventStreamClient {
  const fetchFn: FetchLike =
    options.fetchFn ??
    ((url, init) =>
      fetch(url, {
        ...(init?.headers === undefined ? {} : { headers: init.headers }),
        ...(init?.signal === undefined ? {} : { signal: init.signal }),
      }));
  const sleep =
    options.sleep ??
    ((ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      }));
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 5_000;

  return {
    async run(signal: AbortSignal): Promise<void> {
      let lastEventId: string | undefined;
      let attempt = 0;
      options.onState('connecting');
      while (!isRunAborted(signal)) {
        try {
          const response = await fetchFn(options.url, {
            headers: lastEventId === undefined ? {} : { 'Last-Event-ID': lastEventId },
            signal,
          });
          if (!response.ok) {
            throw new Error('The event stream could not be opened.');
          }
          options.onState('connected');
          await readStream(response, signal, (event) => {
            // The backoff resets only once a stream proves useful by
            // delivering an event. Resetting on an HTTP-ok reply would
            // pin every reconnect at the base delay when a server
            // accepts and immediately closes (a crash loop), so the
            // doubling would never engage.
            attempt = 0;
            if (event.id !== undefined) {
              lastEventId = event.id;
            }
            options.onEvent(event);
          });
        } catch {
          // Any failure (network, abort of one attempt, a closed
          // stream) falls through to the reconnect path; an abort of
          // the whole run is caught by the loop condition and the
          // sleep below resolving immediately.
        }
        if (isRunAborted(signal)) {
          break;
        }
        options.onState('reconnecting');
        await sleep(nextBackoffMs(attempt, baseDelayMs, maxDelayMs), signal);
        attempt += 1;
      }
      options.onState('closed');
    },
  };
}

/**
 * Reads one streaming response to its end, dispatching each complete
 * SSE block. Uses the real `Response` body reader when present (the
 * browser and Node fetch both provide it); the structural minimum is
 * checked so a fake without a body fails into the reconnect path.
 *
 * @param response - The streaming response.
 * @param signal - The run signal, passed to the reader loop.
 * @param dispatch - Called for each parsed event.
 */
async function readStream(
  response: { body?: unknown },
  signal: AbortSignal,
  dispatch: (event: ServerSentEvent) => void,
): Promise<void> {
  const body = response.body as
    { getReader: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }> } } | undefined;
  if (body === undefined || typeof body.getReader !== 'function') {
    throw new Error('The event stream has no readable body.');
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    if (signal.aborted) {
      throw new Error('The event stream run was aborted.');
    }
    const chunk = await reader.read();
    if (chunk.done) {
      // A final block with no blank-line terminator is incomplete: the
      // connection dropped mid-event. Per the SSE spec it is discarded,
      // never dispatched, so a truncated payload is not applied and its
      // id never advances `Last-Event-ID`. The server resends the whole
      // event on reconnect from the last complete id.
      return;
    }
    buffer += decoder.decode(chunk.value, { stream: true });
    const { blocks, rest } = splitBlocks(buffer);
    buffer = rest;
    for (const block of blocks) {
      const event = parseServerSentEventBlock(block);
      if (event !== undefined) {
        dispatch(event);
      }
    }
  }
}
