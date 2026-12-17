import { toFrame } from '@cutwright/core';
import type { Frame, Rate } from '@cutwright/core';

import { isFourKInput } from './encode.js';
import { probeMedia } from './probe.js';
import { buildCappedCommand, detectMemoryCapKind, isOutOfMemoryOutcome } from './spawn.js';
import type { MemoryCapProbes } from './spawn.js';

import {
  DEFAULT_FRAME_CACHE_CAPACITY,
  DEFAULT_FRAME_MEMORY_MB,
  DEFAULT_FRAME_MEMORY_MB_4K,
  DEFAULT_FRAME_SEGMENT_FRAMES,
  buildFrameDecodeArgs,
  memoryCapOption,
  memoryLimitError,
  positiveFrameCountOption,
  processFailedError,
  runFramePipe,
  signalAborted,
  unreadableError,
} from './frames-decode.js';
import type { DecodedFrame, FrameServerOptions, GetFrameOptions } from './frames-decode.js';

export {
  DEFAULT_FRAME_CACHE_CAPACITY,
  DEFAULT_FRAME_MEMORY_MB,
  DEFAULT_FRAME_MEMORY_MB_4K,
  DEFAULT_FRAME_SEGMENT_FRAMES,
  buildFrameDecodeArgs,
} from './frames-decode.js';
export type {
  BuildFrameDecodeArgsOptions,
  DecodedFrame,
  FrameServerOptions,
  GetFrameOptions,
} from './frames-decode.js';

/**
 * Exact-frame server for one media file (task P2.05). Construct with
 * the file path, then either {@link FrameServer.open} it (probing via
 * `probeMedia`) or just call {@link FrameServer.getFrame}, which opens
 * lazily. Decoded frames live in a count-limited LRU keyed by frame
 * number; segment decodes are serialised, so one ffmpeg pipe runs at a
 * time per server (and 4K inputs stay under the machine rule, C9).
 *
 * Constant frame rate (CFR) is assumed: the probed `avg_frame_rate`
 * is the single rate segment timestamps and the `select` window are
 * measured at, so variable-frame-rate material can drift from the
 * requested frame. Rotated material is served in coded orientation
 * (`-noautorotate`; see {@link buildFrameDecodeArgs}).
 */
export class FrameServer {
  /** Media file this server decodes frames from, exactly as passed in. */
  readonly path: string;

  /** Effective LRU capacity in frames. */
  readonly cacheCapacity: number;

  /** Effective segment length in frames decoded per ffmpeg pipe. */
  readonly segmentFrames: number;

  /** Coded picture width in pixels; null until {@link FrameServer.open} probes. */
  width: number | null = null;

  /** Coded picture height in pixels; null until {@link FrameServer.open} probes. */
  height: number | null = null;

  /** Stream frame rate; null until {@link FrameServer.open} probes. */
  frameRate: Rate | null = null;

  /** Duration in frames at {@link FrameServer.frameRate}; 0 before opening. */
  durationFrames: Frame = toFrame(0);

  /** True when the probed picture counts as 4K (C9); false before opening. */
  isFourK = false;

  /** Effective ffmpeg memory cap in megabytes; null until opening sets the default. */
  memoryMb: number | null = null;

  /** Count-limited LRU, oldest entry first (Map insertion order). */
  readonly #cache = new Map<Frame, DecodedFrame>();

  /** Caller-supplied memory cap, or null to default after probing. */
  readonly #requestedMemoryMb: number | null;

  /** Cancellation signal for the opening probe, when given. */
  readonly #probeSignal: AbortSignal | undefined;

  /** Cap availability probes for segment decodes, when given. */
  readonly #memoryCapProbes: MemoryCapProbes | undefined;

  /** Shared opening probe, so concurrent first calls probe once. */
  #openPromise: Promise<void> | undefined;

  /** Serialises segment decodes: one ffmpeg pipe at a time per server. */
  #decodeQueue: Promise<void> = Promise.resolve();

  /**
   * Creates a frame server for one media file. Nothing is probed or
   * spawned until {@link FrameServer.open} or the first
   * {@link FrameServer.getFrame}.
   *
   * @param path - Media file to decode frames from.
   * @param options - Cache capacity, segment length, memory cap and signal.
   * @throws {CutwrightError} CR-E3002 when an option value is invalid.
   */
  constructor(path: string, options: FrameServerOptions = {}) {
    this.path = path;
    this.cacheCapacity = positiveFrameCountOption(
      options.cacheCapacity,
      DEFAULT_FRAME_CACHE_CAPACITY,
      'cacheCapacity',
      path,
    );
    this.segmentFrames = positiveFrameCountOption(
      options.segmentFrames,
      DEFAULT_FRAME_SEGMENT_FRAMES,
      'segmentFrames',
      path,
    );
    this.#requestedMemoryMb = memoryCapOption(options.memoryMb, path);
    this.#probeSignal = options.signal;
    this.#memoryCapProbes = options.memoryCapProbes;
    this.memoryMb = this.#requestedMemoryMb;
  }

  /**
   * Number of frames currently held in the LRU, at most
   * {@link FrameServer.cacheCapacity}.
   *
   * @returns The cached frame count.
   */
  get cacheSize(): number {
    return this.#cache.size;
  }

  /**
   * Cached frame numbers, most-recently-used first.
   *
   * @returns A copy of the LRU keys in most-recently-used-first order.
   */
  cachedFrames(): Frame[] {
    return [...this.#cache.keys()].reverse();
  }

  /**
   * Drops every cached frame. The next {@link FrameServer.getFrame}
   * decodes again.
   */
  clearCache(): void {
    this.#cache.clear();
  }

  /**
   * Probes the media file once and records its dimensions, rate, frame
   * count and effective memory cap. Safe to call repeatedly; a failed
   * probe is forgotten so a later call can retry.
   *
   * @throws {CutwrightError} CR-E3001 when the file does not exist;
   *   CR-E3002 when it has no decodable video stream (or probing fails).
   */
  async open(): Promise<void> {
    this.#openPromise ??= this.#probeAndStore().catch((error: unknown) => {
      this.#openPromise = undefined;
      throw error;
    });
    await this.#openPromise;
  }

  /**
   * Returns the exact frame `frame` as raw RGBA, decoding its segment
   * through one ffmpeg pipe on a cache miss. Concurrent calls are
   * serialised segment by segment.
   *
   * @param frame - Frame number to decode (0 is the first frame).
   * @param options - Optional cancellation signal for the decode.
   * @returns The decoded frame at its native coded size.
   * @throws {CutwrightError} CR-E1001 for an invalid frame number;
   *   CR-E3002 when the frame is past the end of the file or the file
   *   cannot be served; CR-E2001/CR-E9101 when ffmpeg fails or is
   *   cancelled or exceeds its memory cap. Cancellation is checked
   *   before a cached frame is returned, so an already-aborted signal
   *   throws CR-E2001 even when the frame is in the LRU.
   */
  async getFrame(frame: Frame, options: GetFrameOptions = {}): Promise<DecodedFrame> {
    const requestedFrame = toFrame(frame);
    await this.open();
    if (requestedFrame >= this.durationFrames) {
      throw unreadableError(
        `Frame ${String(requestedFrame)} is past the end of ${this.path} (${String(this.durationFrames)} frames).`,
        `Choose a frame between 0 and ${String(this.durationFrames - 1)}.`,
        this.path,
        requestedFrame,
        {
          requestedFrame: Number(requestedFrame),
          durationFrames: Number(this.durationFrames),
        },
      );
    }
    const signal = options.signal ?? this.#probeSignal;
    try {
      signal?.throwIfAborted();
    } catch (reason) {
      throw processFailedError(
        'Frame decode was cancelled before it started: ffmpeg.',
        {
          aborted: true,
          requestedFrame: Number(requestedFrame),
        },
        reason,
      );
    }
    const cached = this.#cacheGet(requestedFrame);
    if (cached !== undefined) {
      return cached;
    }
    const segmentStartFrame = toFrame(
      Math.floor(requestedFrame / this.segmentFrames) * this.segmentFrames,
    );
    const segmentFrameCount = Math.min(
      this.segmentFrames,
      Number(this.durationFrames) - Number(segmentStartFrame),
    );
    return this.#enqueueSegmentDecode(() =>
      this.#decodeSegment(segmentStartFrame, segmentFrameCount, requestedFrame, signal),
    );
  }

  /**
   * Probes the file and stores the metadata {@link FrameServer.getFrame}
   * decodes against, applying the default memory cap for the probed size.
   *
   * @throws {CutwrightError} Whatever `probeMedia` throws (CR-E3001/CR-E3002);
   *   CR-E3002 when the file has no usable video stream.
   */
  async #probeAndStore(): Promise<void> {
    const probe = await probeMedia(
      this.path,
      this.#probeSignal === undefined ? {} : { signal: this.#probeSignal },
    );
    if (
      probe.video === null ||
      probe.width === null ||
      probe.height === null ||
      probe.frameRate === null ||
      probe.durationFrames < 1
    ) {
      throw unreadableError(
        `No decodable video stream found in ${this.path}.`,
        'Check that the file is a video file with pictures, or re-export it and try again.',
        this.path,
        undefined,
        { durationFrames: Number(probe.durationFrames) },
      );
    }
    this.width = probe.width;
    this.height = probe.height;
    this.frameRate = probe.frameRate;
    this.durationFrames = probe.durationFrames;
    this.isFourK = isFourKInput(probe.width, probe.height);
    this.memoryMb =
      this.#requestedMemoryMb ??
      (this.isFourK ? DEFAULT_FRAME_MEMORY_MB_4K : DEFAULT_FRAME_MEMORY_MB);
  }

  /**
   * Looks up one frame, refreshing its recency on a hit.
   *
   * @param frame - Frame number to look up.
   * @returns The cached frame, or undefined on a miss.
   */
  #cacheGet(frame: Frame): DecodedFrame | undefined {
    const cached = this.#cache.get(frame);
    if (cached === undefined) {
      return undefined;
    }
    this.#cache.delete(frame);
    this.#cache.set(frame, cached);
    return cached;
  }

  /**
   * Inserts one decoded frame, evicting least-recently-used frames
   * until the cache is within {@link FrameServer.cacheCapacity}.
   *
   * @param decoded - Frame to cache.
   */
  #cachePut(decoded: DecodedFrame): void {
    this.#cache.delete(decoded.frame);
    this.#cache.set(decoded.frame, decoded);
    while (this.#cache.size > this.cacheCapacity) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.#cache.delete(oldest);
    }
  }

  /**
   * Runs one segment decode after all previously queued decodes settle,
   * so a segment can never run beside another. A failed decode does not
   * block the queue.
   *
   * @param task - The segment decode to run.
   * @returns The requested frame the task decoded.
   */
  #enqueueSegmentDecode(task: () => Promise<DecodedFrame>): Promise<DecodedFrame> {
    const result = this.#decodeQueue.then(task);
    this.#decodeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Decodes one segment through a single capped ffmpeg pipe, caching
   * every frame it yields and returning the requested one (which stays
   * reachable through that return value even if later segment frames
   * already evicted it from a small LRU).
   *
   * @param segmentStartFrame - First frame of the segment.
   * @param segmentFrameCount - Frames to decode from the segment start.
   * @param requestedFrame - Frame the caller asked for.
   * @param signal - Cancellation signal for this decode, when given.
   * @returns The decoded requested frame.
   * @throws {CutwrightError} CR-E2001/CR-E9101 on process failure, abort or
   *   cap kill; CR-E3002 when the pipe yields the wrong frame count.
   */
  async #decodeSegment(
    segmentStartFrame: Frame,
    segmentFrameCount: number,
    requestedFrame: Frame,
    signal: AbortSignal | undefined,
  ): Promise<DecodedFrame> {
    const { width, height, frameRate, memoryMb } = this;
    if (width === null || height === null || frameRate === null || memoryMb === null) {
      throw unreadableError(
        `Frame server for ${this.path} was used before it was opened.`,
        'Call open() first, or use getFrame which opens the server.',
        this.path,
        requestedFrame,
      );
    }
    const args = buildFrameDecodeArgs({
      inputPath: this.path,
      segmentStartFrame,
      segmentFrameCount,
      frameRate,
      width,
      height,
    });
    if (signalAborted(signal)) {
      throw processFailedError(
        'Frame decode was cancelled before it started: ffmpeg.',
        {
          argv: ['ffmpeg', ...args],
          capKind: 'none',
          memoryMb,
          aborted: true,
          segmentStartFrame: Number(segmentStartFrame),
          segmentFrameCount,
        },
        signal?.reason,
      );
    }
    const capKind =
      this.#memoryCapProbes === undefined
        ? await detectMemoryCapKind()
        : await detectMemoryCapKind(this.#memoryCapProbes);
    // Frame decoding always runs capped (a default cap is set at open):
    // when neither mechanism works, refuse before spawning instead of
    // silently running bare ffmpeg (R5b P2 finding 4).
    if (capKind === 'none') {
      throw processFailedError(
        `No memory cap mechanism is available for the requested ${String(memoryMb)} MB cap: ffmpeg.`,
        {
          argv: ['ffmpeg', ...args],
          capKind,
          memoryMb,
          reason: 'memory-cap-unavailable',
          segmentStartFrame: Number(segmentStartFrame),
          segmentFrameCount,
        },
      );
    }
    const capped = buildCappedCommand('ffmpeg', args, memoryMb, capKind);
    const argv = [capped.executable, ...capped.args];
    if (signalAborted(signal)) {
      throw processFailedError(
        'Frame decode was cancelled before it started: ffmpeg.',
        { argv, capKind, memoryMb, aborted: true, segmentStartFrame: Number(segmentStartFrame) },
        signal?.reason,
      );
    }

    const frameBytes = width * height * 4;
    let requestedDecoded: DecodedFrame | undefined;
    const outcome = await runFramePipe(
      capped.executable,
      capped.args,
      frameBytes,
      (data, frameIndex) => {
        const decoded: DecodedFrame = {
          frame: toFrame(Number(segmentStartFrame) + frameIndex),
          width,
          height,
          data,
        };
        this.#cachePut(decoded);
        if (decoded.frame === requestedFrame) {
          requestedDecoded = decoded;
        }
      },
      signal,
    );
    const failureData = {
      argv,
      capKind,
      memoryMb,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stderrTail: outcome.stderrTail,
      segmentStartFrame: Number(segmentStartFrame),
      segmentFrameCount,
      receivedFrames: outcome.receivedFrames,
    };
    if (outcome.aborted) {
      throw processFailedError('Frame decode was cancelled: ffmpeg.', {
        ...failureData,
        aborted: true,
      });
    }
    if (outcome.spawnError !== null) {
      throw processFailedError(
        'Could not start frame decode: ffmpeg.',
        {
          ...failureData,
          spawnError: outcome.spawnError,
        },
        outcome.spawnErrorCause,
      );
    }
    // `capKind` cannot be 'none' here: the decode was refused above
    // when no cap mechanism works.
    if ((outcome.exitCode !== 0 || outcome.signal !== null) && isOutOfMemoryOutcome(outcome)) {
      throw memoryLimitError(argv, memoryMb, capKind, outcome);
    }
    if (outcome.exitCode !== 0 || outcome.signal !== null) {
      const how =
        outcome.signal !== null
          ? `was killed by ${outcome.signal}`
          : `exited with code ${String(outcome.exitCode)}`;
      throw processFailedError(`Frame decode ${how}: ffmpeg.`, {
        ...failureData,
        aborted: false,
      });
    }
    if (outcome.receivedFrames !== segmentFrameCount) {
      throw unreadableError(
        `Frame decode for ${this.path} produced ${String(outcome.receivedFrames)} of ${String(segmentFrameCount)} segment frames.`,
        'Check that the file is a complete media file, or re-export it and try again.',
        this.path,
        segmentStartFrame,
        {
          segmentStartFrame: Number(segmentStartFrame),
          segmentFrameCount,
          receivedFrames: outcome.receivedFrames,
          stderrTail: outcome.stderrTail,
        },
      );
    }
    if (requestedDecoded === undefined) {
      throw unreadableError(
        `Frame decode for ${this.path} did not include frame ${String(requestedFrame)}.`,
        'Check that the file is a complete media file, or re-export it and try again.',
        this.path,
        requestedFrame,
        {
          segmentStartFrame: Number(segmentStartFrame),
          segmentFrameCount,
          receivedFrames: outcome.receivedFrames,
        },
      );
    }
    return requestedDecoded;
  }
}
