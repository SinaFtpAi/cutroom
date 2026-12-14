import { CutroomError, finding } from '@cutroom/core';

import type { EventHub } from './hub.js';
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
   * Registers the connection-close callback.
   *
   * @param event - The close event name.
   * @param listener - Called when the client disconnects.
   */
  on(event: 'close', listener: () => void): void;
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
 * @throws {CutroomError} `CR-E9512` when the value is not a sequence number.
 */
export function parseLastEventId(header: string | string[] | undefined): number | undefined {
  if (header === undefined) {
    return undefined;
  }
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new CutroomError(
      finding(INVALID_EVENT_ID_CODE, {
        message: `Invalid Last-Event-ID "${raw ?? ''}": send the numeric id of the last event received, or omit the header.`,
      }),
    );
  }
  const cursor = Number(raw);
  if (!Number.isSafeInteger(cursor)) {
    throw new CutroomError(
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
 * Attaches one viewer to the hub over a hijacked response: sends the
 * SSE headers, writes the resync frame and replay (when resuming),
 * then every live event the viewer may receive, plus comment
 * heartbeats. The returned closer unsubscribes and stops the
 * heartbeat; it also runs automatically when the client disconnects.
 *
 * @param raw - The response to write frames to.
 * @param hub - The hub to subscribe to.
 * @param viewer - The signed-in viewer (membership snapshot is taken here).
 * @param afterSeq - Resume cursor from `Last-Event-ID`, when sent.
 * @param options - Heartbeat interval override (tests use a short one).
 * @returns The closer function.
 */
export async function attachEventStream(
  raw: SseRawResponse,
  hub: EventHub,
  viewer: EventViewer,
  afterSeq: number | undefined,
  options: { heartbeatMs?: number } = {},
): Promise<() => void> {
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  raw.flushHeaders?.();
  let closed = false;
  /**
   * Writes one frame; a dead socket ends the stream instead of
   * throwing into the hub's delivery loop.
   *
   * @param frame - The framed text to write.
   */
  function writeFrame(frame: string): void {
    if (closed) {
      return;
    }
    try {
      raw.write(frame);
    } catch {
      close();
    }
  }
  const subscription = await hub.subscribe(
    viewer,
    (stored) => {
      writeFrame(formatEventFrame(stored));
    },
    {
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      onResync: (): void => {
        writeFrame(formatResyncFrame());
      },
    },
  );
  const heartbeat = setInterval(() => {
    writeFrame(': heartbeat\n\n');
  }, options.heartbeatMs ?? SSE_HEARTBEAT_MS);
  heartbeat.unref();
  /**
   * Ends the stream: stops the heartbeat and unsubscribes. Idempotent,
   * because the socket close and the app shutdown can both call it.
   */
  function close(): void {
    if (closed) {
      return;
    }
    closed = true;
    clearInterval(heartbeat);
    subscription.unsubscribe();
  }
  raw.on('close', close);
  return close;
}
