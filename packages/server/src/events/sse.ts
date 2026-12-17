import { CutwrightError, finding } from '@cutwright/core';

import type { EventHub, Subscription } from './hub.js';
import type { EventViewer } from './membership.js';
import type { StoredStreamEvent } from './types.js';

/**
 * Server-Sent Events framing for `GET /api/events` (P9.08): each
 * stored event becomes one frame carrying its sequence number as the
 * SSE `id:`, so a reconnecting client resumes with `Last-Event-ID`
 * (section 12). A resume cursor that fell out of the bounded log gets
 * one `stream.resync` frame first, telling the app to refetch state
 * instead of trusting a partial replay. Comment heartbeats keep
 * proxies from idling the connection closed.
 */

/** Finding code for a `Last-Event-ID` that is not a sequence number (400). */
export const INVALID_EVENT_ID_CODE = 'CR-E9512';

/** Comment heartbeat interval, so idle streams survive proxy timeouts. */
export const SSE_HEARTBEAT_MS = 15_000;

/**
 * The slice of the HTTP response the stream writer needs (`reply.raw`
 * in Fastify): send headers once, write frames, notice the close.
 */
export interface SseRawResponse {
  /**
   * Sends the status line and headers; called once by the writer.
   *
   * @param statusCode - HTTP status code (always 200 here).
   * @param headers - Response headers.
   */
  writeHead(statusCode: number, headers: Record<string, string>): void;
  /**
   * Flushes the status line and headers at once, when the response
   * supports it: an SSE client waits for headers before its first
   * frame, so buffering them until the first event would deadlock
   * the subscribe-then-publish order.
   */
  flushHeaders?(): void;
  /**
   * Writes one frame chunk.
   *
   * @param chunk - The framed text to send.
   * @returns False when the socket buffer is full (ignored: frames are tiny).
   */
  write(chunk: string): boolean;
  /**
   * Registers the connection-close or socket-error callback.
   *
   * @param event - The event name.
   * @param listener - Called when the client disconnects or the socket errors.
   */
  on(event: 'close' | 'error', listener: () => void): void;
  /**
   * Ends the response, when the underlying response supports it
   * (Node's `ServerResponse` does): closing the stream during app
   * shutdown ends the response so `app.close()` can finish instead
   * of waiting for systemd to kill the process (fix round).
   */
  end?(): void;
  /**
   * The underlying socket, when the response exposes it: ending it
   * after the response closes an idle keep-alive connection that
   * began its response after `server.close()` started, so graceful
   * shutdown does not wait for the keep-alive timeout.
   */
  socket?: { end?(): void } | null;
}

/**
 * Parses a `Last-Event-ID` header into a resume cursor. An absent
 * header means "live only" (undefined); anything that is not a
 * non-negative safe integer is refused with `CR-E9512`, because
 * guessing at a corrupted cursor would silently skip or replay
 * events.
 *
 * @param header - The raw header value (string, repeated header, or absent).
 * @returns The cursor, or undefined when the header is absent.
 * @throws {CutwrightError} `CR-E9512` when the value is not a sequence number.
 */
export function parseLastEventId(header: string | string[] | undefined): number | undefined {
  if (header === undefined) {
    return undefined;
  }
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new CutwrightError(
      finding(INVALID_EVENT_ID_CODE, {
        message: `Invalid Last-Event-ID "${raw ?? ''}": send the numeric id of the last event received, or omit the header.`,
      }),
    );
  }
  const cursor = Number(raw);
  if (!Number.isSafeInteger(cursor)) {
    throw new CutwrightError(
      finding(INVALID_EVENT_ID_CODE, {
        message: `Invalid Last-Event-ID "${raw}": send the numeric id of the last event received, or omit the header.`,
      }),
    );
  }
  return cursor;
}

/**
 * Frames one stored event as one SSE message: `id:` (the resume
 * cursor), `event:` (the payload type) and `data:` (the payload as
 * JSON; the app parses it against the stream schemas).
 *
 * @param stored - The stored event to frame.
 * @returns The SSE frame text, ending with a blank line.
 */
export function formatEventFrame(stored: StoredStreamEvent): string {
  return `id: ${String(stored.seq)}\nevent: ${stored.event.type}\ndata: ${JSON.stringify(stored.event)}\n\n`;
}

/**
 * Frames the resync control message sent when a resume cursor fell
 * out of the bounded log: the app must refetch state, then continue
 * with the replayed and live frames that follow.
 *
 * @returns The resync frame text.
 */
export function formatResyncFrame(): string {
  return 'event: stream.resync\ndata: {"type":"stream.resync"}\n\n';
}

/**
 * Attaches one viewer to the hub over a response that the caller may
 * not have hijacked yet: subscribes first (buffering resync and replay
 * frames), calls `onReady`, sends the SSE headers, then releases the
 * buffered frames, live events and comment heartbeats. Subscribing
 * before the headers means a live-only client still receives events
 * published while memberships are read, a membership failure still
 * reaches the caller's error envelope, and a disconnect during the read
 * tears the stream down. The returned closer unsubscribes and stops the
 * heartbeat; it also runs automatically when the client disconnects or
 * the socket errors.
 *
 * @param raw - The response to write frames to.
 * @param hub - The hub to subscribe to.
 * @param viewer - The signed-in viewer (memberships are re-read on a bounded interval).
 * @param afterSeq - Resume cursor from `Last-Event-ID`, when sent.
 * @param options - Heartbeat interval and the ready callback (hijack here).
 * @returns The closer function.
 */
export async function attachEventStream(
  raw: SseRawResponse,
  hub: EventHub,
  viewer: EventViewer,
  afterSeq: number | undefined,
  options: { heartbeatMs?: number; onReady?: () => void } = {},
): Promise<() => void> {
  /** Live state: closed flag, subscription and heartbeat. */
  const streamState: {
    closed: boolean;
    subscription: Subscription | undefined;
    heartbeat: ReturnType<typeof setInterval> | undefined;
  } = { closed: false, subscription: undefined, heartbeat: undefined };
  /** Frames produced before the headers go out (resync, then replay). */
  const held: string[] = [];
  let streaming = false;
  /**
   * Writes one frame; frames wait for the headers, and a dead socket
   * ends the stream instead of throwing into the hub's delivery loop.
   *
   * @param frame - The framed text to write.
   */
  function writeFrame(frame: string): void {
    if (streamState.closed) {
      return;
    }
    if (!streaming) {
      held.push(frame);
      return;
    }
    try {
      raw.write(frame);
    } catch {
      close();
    }
  }
  /**
   * Ends the stream: stops the heartbeat and unsubscribes. Idempotent,
   * because the socket close, an attach failure and the app shutdown can
   * all call it.
   */
  function close(): void {
    if (streamState.closed) {
      return;
    }
    streamState.closed = true;
    if (streamState.heartbeat !== undefined) {
      clearInterval(streamState.heartbeat);
      streamState.heartbeat = undefined;
    }
    streamState.subscription?.unsubscribe();
    // Ending the response is what lets a graceful shutdown finish:
    // an open stream with only the subscription closed would still
    // hold Fastify's server open. A dead socket makes end() a no-op
    // or a throw the caller never needs to see.
    try {
      raw.end?.();
      raw.socket?.end?.();
    } catch {
      // The socket is already gone; the goal state is reached.
    }
  }
  // Register before the membership await: a disconnect during the
  // lookup must not leak the subscription or the heartbeat.
  raw.on('close', close);
  raw.on('error', close);
  // Take the log position before the lookup so a live-only client
  // replays what was published while memberships were read; a resume
  // cursor is already that position.
  const cursor = afterSeq ?? hub.log.latestSeq;
  const started = await hub.subscribe(
    viewer,
    (stored) => {
      writeFrame(formatEventFrame(stored));
    },
    {
      afterSeq: cursor,
      onResync: (): void => {
        writeFrame(formatResyncFrame());
      },
    },
  );
  streamState.subscription = started;
  if (streamState.closed) {
    started.unsubscribe();
    return close;
  }
  // Hijack only now that the subscription is live, so a membership
  // failure above still reaches the normal envelope error path.
  options.onReady?.();
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  raw.flushHeaders?.();
  streaming = true;
  for (const frame of held.splice(0)) {
    writeFrame(frame);
  }
  streamState.heartbeat = setInterval(() => {
    writeFrame(': heartbeat\n\n');
  }, options.heartbeatMs ?? SSE_HEARTBEAT_MS);
  streamState.heartbeat.unref();
  return close;
}
