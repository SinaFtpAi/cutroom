import { loginOperator } from './http-client.js';
import type { OperatorSession } from './http-client.js';
import { SoakServerProcess } from './server-process.js';
import type { SoakEventStreamObservation } from './types.js';

const PROBE_PROJECT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000a1';

/** One parsed SSE frame from the server events endpoint. */
interface ParsedSseFrame {
  id?: number;
  event?: string;
  data?: string;
}

/**
 * Parses one `\n\n`-delimited SSE frame into its id, event and data lines.
 *
 * @param frame - Raw frame text.
 * @returns The parsed fields.
 */
function parseSseFrame(frame: string): ParsedSseFrame {
  const parsed: ParsedSseFrame = {};
  for (const line of frame.split('\n')) {
    if (line.startsWith('id: ')) {
      const candidate = Number(line.slice(4).trim());
      if (Number.isInteger(candidate)) {
        parsed.id = candidate;
      }
    } else if (line.startsWith('event: ')) {
      parsed.event = line.slice(7).trim();
    } else if (line.startsWith('data: ')) {
      parsed.data = line.slice(6).trim();
    }
  }
  return parsed;
}

/**
 * Real SSE client for the soak: it keeps one operator subscription open
 * to the child server's `/api/events` route, aborts the HTTP stream at the
 * restart point, reconnects with `Last-Event-ID` after the OS process is
 * replaced, and counts replayed frames, missed events and resyncs.
 */
export class SoakEventStream {
  readonly #server: SoakServerProcess;
  readonly #operatorName: string;
  readonly #password: string | undefined;
  #session: OperatorSession | null = null;
  #abort: AbortController | null = null;
  #readerTask: Promise<void> | null = null;
  #lastReceivedSeq = 0;
  #disconnects = 0;
  #reconnects = 0;
  #replayedEvents = 0;
  #missedEvents = 0;
  #resyncs = 0;
  #restartProcessVerified = false;
  #reconnectBaseline: number | null = null;
  #reconnectSeqs = new Set<number>();
  #publishedEvents = 0;
  #latestPublishedSeq = 0;

  /**
   * @param input - Running server process, operator account and project ids.
   */
  constructor(input: {
    server: SoakServerProcess;
    operatorName: string;
    operatorId: string;
    projectIds: readonly string[];
    /** Password for the operator login; local soak default when unset. */
    password?: string;
  }) {
    this.#server = input.server;
    this.#operatorName = input.operatorName;
    this.#password = input.password;
  }

  /** Latest sequence number the SSE client has actually received. */
  get lastReceivedSeq(): number {
    return this.#lastReceivedSeq;
  }

  /** True once at least one SSE frame arrived over the live connection. */
  get receivedAny(): boolean {
    return this.#lastReceivedSeq > 0;
  }

  /**
   * Signs the operator in over HTTP and opens the live SSE stream.
   */
  async start(): Promise<void> {
    this.#session = await loginOperator(this.#server.baseUrl, this.#operatorName, this.#password);
    await this.#openStream();
  }

  /**
   * Opens one real HTTP `GET /api/events` stream with an optional
   * `Last-Event-ID` resume cursor.
   *
   * @param afterSeq - Last event id the client processed before reconnect.
   */
  async #openStream(afterSeq?: number): Promise<void> {
    const session = this.#session;
    if (session === null) {
      throw new Error('soak event stream has no session');
    }
    const controller = new AbortController();
    this.#abort = controller;
    const headers: Record<string, string> = { cookie: session.cookie };
    if (afterSeq !== undefined) {
      headers['Last-Event-ID'] = String(afterSeq);
    }
    const response = await fetch(`${this.#server.baseUrl}/api/events`, {
      headers,
      signal: controller.signal,
    });
    if (response.status !== 200 || response.body === null) {
      const text = await response.text().catch(() => '');
      throw new Error(`SSE reconnect failed with ${String(response.status)}: ${text}`);
    }
    this.#readerTask = this.#readFrames(response.body, controller);
  }

  /**
   * Reads SSE frames from one response body until the abort closes it.
   *
   * @param body - Response stream.
   * @param controller - Abort controller for this connection.
   */
  async #readFrames(body: ReadableStream<Uint8Array>, controller: AbortController): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';
    const reader = body.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        let separator = buffer.indexOf('\n\n');
        while (separator >= 0) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          this.#handleFrame(parseSseFrame(frame));
          separator = buffer.indexOf('\n\n');
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        throw error;
      }
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * Records one received SSE frame for replay accounting.
   *
   * @param frame - Parsed SSE frame.
   */
  #handleFrame(frame: ParsedSseFrame): void {
    if (frame.event === 'stream.resync') {
      this.#resyncs += 1;
      return;
    }
    if (frame.id === undefined) {
      return;
    }
    this.#lastReceivedSeq = Math.max(this.#lastReceivedSeq, frame.id);
    if (this.#reconnectBaseline !== null && frame.id > this.#reconnectBaseline) {
      this.#reconnectSeqs.add(frame.id);
    }
  }

  /**
   * Counts one event the server hub published, used by the restart step
   * to ensure at least one event lands while the client is disconnected.
   *
   * @param seq - Stored event sequence returned by the server.
   */
  notePublished(seq: number): void {
    this.#publishedEvents += 1;
    this.#latestPublishedSeq = Math.max(this.#latestPublishedSeq, seq);
  }

  /** Number of events published so far, for restart evidence. */
  get publishedEvents(): number {
    return this.#publishedEvents;
  }

  /** Newest event sequence the orchestrator published through the hub. */
  get latestPublishedSeq(): number {
    return this.#latestPublishedSeq;
  }

  /**
   * Waits briefly for the live subscriber to receive a frame at or after
   * a sequence, so the stream is proven live before it is aborted.
   *
   * @param seq - Sequence number to wait for.
   * @param timeoutMs - Maximum wait.
   * @returns True when the sequence arrived before the timeout.
   */
  async waitForSeq(seq: number, timeoutMs = 1000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.#lastReceivedSeq >= seq) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return this.#lastReceivedSeq >= seq;
  }

  /**
   * Aborts the live HTTP SSE stream and records one disconnect.
   *
   * @returns The last sequence received before disconnecting.
   */
  async disconnect(): Promise<number> {
    const baseline = this.#lastReceivedSeq;
    this.#disconnects += 1;
    this.#abort?.abort();
    const task = this.#readerTask;
    this.#abort = null;
    this.#readerTask = null;
    if (task !== null) {
      await task.catch(() => undefined);
    }
    return baseline;
  }

  /**
   * Re-opens the SSE stream with `Last-Event-ID` after a real process
   * restart and counts what the persistent server log replayed.
   *
   * @param baseline - Last sequence the client received before disconnecting.
   * @param expectedThroughSeq - Newest server log sequence expected on replay.
   * @returns Replay counts for this reconnect.
   */
  async reconnect(
    baseline: number,
    expectedThroughSeq: number,
  ): Promise<{ replayed: number; missed: number; resync: boolean }> {
    this.#reconnectBaseline = baseline;
    this.#reconnectSeqs = new Set<number>();
    const resyncBefore = this.#resyncs;
    await this.#openStream(baseline);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && this.#lastReceivedSeq < expectedThroughSeq) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Give a resync frame a moment to arrive when the log lost the cursor.
    if (expectedThroughSeq <= baseline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this.#reconnectBaseline = null;
    const replayed = this.#reconnectSeqs.size;
    this.#reconnectSeqs = new Set<number>();
    const expectedCount = Math.max(0, expectedThroughSeq - baseline);
    const missed = Math.max(0, expectedCount - replayed);
    this.#reconnects += 1;
    this.#replayedEvents += replayed;
    this.#missedEvents += missed;
    return { replayed, missed, resync: this.#resyncs > resyncBefore };
  }

  /**
   * Marks whether the restart was verified to replace the OS process.
   *
   * @param verified - True when old and new pids are both set and differ.
   */
  setRestartVerified(verified: boolean): void {
    this.#restartProcessVerified = verified;
  }

  /**
   * Closes the stream without counting a disconnect and returns the
   * event-stream observation.
   *
   * @returns Observation for the evaluator.
   */
  async finish(): Promise<SoakEventStreamObservation> {
    this.#abort?.abort();
    const task = this.#readerTask;
    this.#abort = null;
    this.#readerTask = null;
    if (task !== null) {
      await task.catch(() => undefined);
    }
    return {
      disconnects: this.#disconnects,
      reconnects: this.#reconnects,
      replayedEvents: this.#replayedEvents,
      missedEvents: this.#missedEvents,
      resyncs: this.#resyncs,
      restartProcessVerified: this.#restartProcessVerified,
    };
  }
}

/**
 * Runs a focused real-process SSE restart probe for regression tests:
 * connects, publishes one event, restarts the OS server process and
 * reconnects with `Last-Event-ID`, optionally removing the persistent log
 * to prove replay failure is reported rather than hidden.
 *
 * @param options - Whether to keep the persistent event log across restart.
 * @returns The event-stream observation from the probe.
 */
export async function runEventStreamRestartProbe(options: {
  dataDir: string;
  eventLogPath: string;
  wipePersistentLog?: boolean;
  /** Operator password override, for staging-password coverage. */
  password?: string;
}): Promise<SoakEventStreamObservation> {
  const { mkdirSync, rmSync } = await import('node:fs');
  mkdirSync(options.dataDir, { recursive: true });
  const server = new SoakServerProcess({
    dataDir: options.dataDir,
    eventLogPath: options.eventLogPath,
  });
  await server.start();
  let stream: SoakEventStream | null = null;
  try {
    const setupPayload = {
      operatorNames: ['operator-1'],
      projects: [{ id: PROBE_PROJECT_ID, name: 'Probe', priority: 'normal' as const }],
      edits: [],
      ...(options.password === undefined ? {} : { password: options.password }),
    };
    const setup = await server.setup(setupPayload);
    const operator = setup.operators[0];
    if (operator === undefined) {
      throw new Error('SSE probe has no operator');
    }
    stream = new SoakEventStream({
      server,
      operatorName: 'operator-1',
      operatorId: operator.id,
      projectIds: [],
      ...(options.password === undefined ? {} : { password: options.password }),
    });
    await stream.start();
    const firstSeq = await server.publishProgress(PROBE_PROJECT_ID, {
      type: 'progress',
      job: 'probe-job',
      edit: 'probe-edit',
      node: 'n1',
      stage: 'running',
      unit: 'frames',
    });
    const secondSeq = await server.publishProgress(PROBE_PROJECT_ID, {
      type: 'progress',
      job: 'probe-job',
      edit: 'probe-edit',
      node: 'n2',
      stage: 'running',
      unit: 'frames',
    });
    stream.notePublished(firstSeq);
    stream.notePublished(secondSeq);
    await stream.waitForSeq(secondSeq, 1000);
    const baseline = await stream.disconnect();
    if (options.wipePersistentLog === true) {
      rmSync(options.eventLogPath, { force: true });
    }
    const pids = await server.restart();
    stream.setRestartVerified(pids.before > 0 && pids.after > 0 && pids.before !== pids.after);
    await server.setup(setupPayload);
    await server.publishProgress(PROBE_PROJECT_ID, {
      type: 'progress',
      job: 'probe-job',
      edit: 'probe-edit',
      node: 'n2',
      stage: 'running',
      unit: 'frames',
    });
    const latestSeq = await server.latestEventSeq();
    await stream.reconnect(baseline, latestSeq);
    return await stream.finish();
  } finally {
    if (stream !== null) {
      await stream.finish().catch(() => undefined);
    }
    await server.stop();
  }
}
