import type { AppLanguage } from '../i18n/messages.js';
import type { KeyValueStorage } from '../session/session.js';

/**
 * Resumable uploads (task P10.02): tus uploads (`plan/architecture.md`
 * section 12, `@tus/server` on the server) sent in chunks, so a phone
 * upload that is interrupted resumes from the server offset instead
 * of starting over. The pure chunk planning and the upload loop live
 * here with an injectable transport, so tests drive the whole loop
 * with a fake server and the page wires the same loop to `fetch`.
 * Where the upload URL goes is remembered in storage per file, which
 * is what makes a resume survive a page reload.
 */

/**
 * The chunk size uploads are sent in: small enough that one chunk
 * fits phone memory comfortably, large enough that a two-hour shoot
 * needs only a few hundred requests.
 */
export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * One byte range of a file to send.
 */
export interface ChunkRange {
  offset: number;
  length: number;
}

/**
 * Plans the consecutive chunk ranges that cover a file of
 * `totalBytes` exactly, in order.
 *
 * @param totalBytes - The file size in bytes.
 * @param chunkSize - The most bytes in one chunk.
 * @returns The ranges, empty for an empty file.
 * @throws {RangeError} When the size is negative or the chunk size
 *   is not positive; both are programming errors the page never
 *   produces.
 */
export function planChunkRanges(totalBytes: number, chunkSize: number): ChunkRange[] {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError(`Chunk size must be a positive integer, got ${String(chunkSize)}.`);
  }
  if (!Number.isInteger(totalBytes) || totalBytes < 0) {
    throw new RangeError(`File size must be a non-negative integer, got ${String(totalBytes)}.`);
  }
  const ranges: ChunkRange[] = [];
  for (let offset = 0; offset < totalBytes; offset += chunkSize) {
    ranges.push({ offset, length: Math.min(chunkSize, totalBytes - offset) });
  }
  return ranges;
}

/**
 * The sent share of an upload as a whole percent, clamped to 0 to
 * 100. An empty file reads as 100: there is nothing to send.
 *
 * @param bytesSent - Bytes the server has confirmed.
 * @param totalBytes - The file size in bytes.
 * @returns The percent, from 0 to 100.
 */
export function uploadPercent(bytesSent: number, totalBytes: number): number {
  if (totalBytes <= 0) {
    return 100;
  }
  return Math.min(100, Math.max(0, Math.round((bytesSent / totalBytes) * 100)));
}

/**
 * The identity of one picked file, for remembering its upload across
 * a reload: name, size and modification time. Two picks of the same
 * file give the same fingerprint; a different file never does.
 *
 * @param file - The picked file's info.
 * @returns The fingerprint string.
 */
export function uploadFingerprint(file: UploadFileInfo): string {
  return `${file.name}:${String(file.size)}:${String(file.lastModified)}`;
}

/**
 * The info about one picked file the upload loop needs. A browser
 * `File` satisfies it; tests pass plain objects.
 */
export interface UploadFileInfo {
  name: string;
  size: number;
  lastModified: number;
}

/**
 * The storage key of the resume record for one file fingerprint.
 *
 * @param fingerprint - Output of {@link uploadFingerprint}.
 * @returns The storage key.
 */
export function uploadStorageKey(fingerprint: string): string {
  return `cutwright.upload.${fingerprint}`;
}

/**
 * Where an interrupted upload resumes from: the tus URL the server
 * gave it and the edit it belongs to. The offset itself is never
 * trusted from storage; the loop asks the server with HEAD first.
 */
export interface UploadRecord {
  uploadUrl: string;
  editId: string;
}

/**
 * Saves the resume record of one upload.
 *
 * @param storage - The page storage.
 * @param key - Output of {@link uploadStorageKey}.
 * @param record - The upload URL and edit to remember.
 */
export function saveUploadRecord(
  storage: KeyValueStorage,
  key: string,
  record: UploadRecord,
): void {
  storage.setItem(key, JSON.stringify(record));
}

/**
 * Reads the resume record of one upload, or undefined when there is
 * none or the stored value is not a well-formed record.
 *
 * @param storage - The page storage.
 * @param key - Output of {@link uploadStorageKey}.
 * @returns The record, or undefined.
 */
export function loadUploadRecord(storage: KeyValueStorage, key: string): UploadRecord | undefined {
  const raw = storage.getItem(key);
  if (raw === null) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { uploadUrl?: unknown }).uploadUrl === 'string' &&
      typeof (parsed as { editId?: unknown }).editId === 'string'
    ) {
      const record = parsed as UploadRecord;
      return { uploadUrl: record.uploadUrl, editId: record.editId };
    }
  } catch {
    // A corrupt record is treated as no record: the upload restarts
    // with a fresh tus upload instead of resuming from garbage.
  }
  return undefined;
}

/**
 * Forgets the resume record of one upload (when it completes).
 *
 * @param storage - The page storage.
 * @param key - Output of {@link uploadStorageKey}.
 */
export function clearUploadRecord(storage: KeyValueStorage, key: string): void {
  storage.removeItem(key);
}

/**
 * The stored resume record usable for one edit: the record only when
 * it belongs to this edit. A record saved for a different edit is
 * cleared and ignored, so the same file picked on another edit page
 * starts its own tus upload instead of resuming the first edit's
 * upload and then being registered to the second edit.
 *
 * @param storage - The page storage.
 * @param key - Output of {@link uploadStorageKey}.
 * @param editId - The edit the file is about to be uploaded to.
 * @returns The record for this edit, or undefined.
 */
export function resumeRecordForEdit(
  storage: KeyValueStorage,
  key: string,
  editId: string,
): UploadRecord | undefined {
  const record = loadUploadRecord(storage, key);
  if (record === undefined) {
    return undefined;
  }
  if (record.editId !== editId) {
    clearUploadRecord(storage, key);
    return undefined;
  }
  return record;
}

/**
 * Encodes one metadata value as base64 over its UTF-8 bytes. The
 * plain `btoa` only accepts Latin-1 input: it throws for any
 * character outside that range (a Persian or emoji file name from a
 * phone) and silently mojibakes Latin-1 letters such as `é`. The
 * tus server decodes the base64 back to the original UTF-8 text, so
 * the bytes must be UTF-8 first. Encoding is chunked so a long
 * value never hits the argument limit of a spread call.
 *
 * @param value - The plain metadata value.
 * @returns The base64 text.
 */
export function base64EncodeUtf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

/**
 * A transfer speed in readable words, with the number in the
 * language's digits.
 *
 * @param bytesPerSecond - The speed in bytes per second.
 * @param language - The language for the number.
 * @returns Text like `1.5 MB/s`, or `0 B/s` for a stopped transfer.
 */
export function formatUploadSpeed(bytesPerSecond: number, language: AppLanguage): string {
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let value = Math.max(0, bytesPerSecond);
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const rounded = unitIndex === 0 ? Math.round(value) : Math.round(value * 10) / 10;
  const numberText = new Intl.NumberFormat(language === 'fa' ? 'fa-IR' : 'en-US', {
    useGrouping: false,
    maximumFractionDigits: 1,
  }).format(rounded);
  return `${numberText} ${units[unitIndex] ?? 'B/s'}`;
}

/**
 * One progress report of an upload loop: bytes the server has
 * confirmed so far, of the whole file.
 */
export interface UploadProgress {
  bytesSent: number;
  totalBytes: number;
}

/**
 * Thrown when an upload is paused or cancelled through its abort
 * signal, so the page can tell a deliberate pause (resumable) from a
 * failure (shown as a finding).
 */
export class UploadAbortedError extends Error {
  /**
   * Creates the aborted-upload error.
   */
  constructor() {
    super('The upload was stopped.');
    this.name = 'UploadAbortedError';
  }
}

/**
 * Thrown by a transport HEAD when the server no longer knows the tus
 * upload (HTTP 404 or 410: expired, deleted, or the server lost its
 * store). The upload loop treats it as "start over", never as a
 * failure, so a dead resume URL cannot block a file forever.
 */
export class UploadExpiredError extends Error {
  /**
   * Creates the expired-upload error.
   *
   * @param status - The HTTP status the server answered with.
   */
  constructor(status: number) {
    super(`The stored upload is gone on the server (status ${String(status)}).`);
    this.name = 'UploadExpiredError';
  }
}

/**
 * The tus version every request declares. The tus protocol requires
 * the `Tus-Resumable` header on every request except OPTIONS, and
 * `@tus/server` rejects a request without it with 412.
 */
export const TUS_RESUMABLE_VERSION = '1.0.0';

/**
 * The tus transport the upload loop talks to. The browser
 * implementation ({@link browserUploadTransport}) uses `fetch`;
 * tests use a fake that records calls.
 */
export interface UploadTransport {
  /**
   * Creates one upload on the server and gives its URL.
   *
   * @param metadata - The upload metadata as plain values.
   * @returns The tus upload URL.
   */
  create(metadata: Readonly<Record<string, string>>, totalBytes: number): Promise<string>;
  /**
   * Asks the server how many bytes it already holds for one upload.
   *
   * @param uploadUrl - The tus upload URL.
   * @param signal - Aborts the request (pause).
   * @returns The server offset in bytes.
   * @throws {UploadExpiredError} When the server no longer knows the
   *   upload, so the loop creates a fresh one.
   */
  head(uploadUrl: string, signal?: AbortSignal): Promise<number>;
  /**
   * Sends one chunk at one offset.
   *
   * @param uploadUrl - The tus upload URL.
   * @param offset - The byte offset this chunk starts at.
   * @param chunk - The chunk bytes.
   * @param signal - Aborts the request (pause).
   * @returns The server offset after this chunk.
   */
  patch(
    uploadUrl: string,
    offset: number,
    chunk: Uint8Array,
    signal?: AbortSignal,
  ): Promise<number>;
}

/**
 * Options of {@link uploadFileResumable}.
 */
export interface ResumableUploadOptions {
  /** The picked file's info. */
  file: UploadFileInfo;
  /** The edit the file belongs to (sent as tus metadata). */
  editId: string;
  /** The tus transport to use. */
  transport: UploadTransport;
  /**
   * Reads one chunk range of the file. The page reads it from the
   * `File` slice by slice, so a large file is never held in memory.
   *
   * @param offset - The byte offset to read from.
   * @param length - How many bytes to read.
   * @returns The chunk bytes.
   */
  readChunk: (offset: number, length: number) => Promise<Uint8Array>;
  /** Chunk size in bytes, default {@link UPLOAD_CHUNK_BYTES}. */
  chunkSize?: number | undefined;
  /**
   * An upload URL from an earlier, interrupted attempt of the same
   * file. When given, the loop asks the server for its offset and
   * continues there instead of creating a new upload.
   */
  resumeUrl?: string | undefined;
  /** Pause: aborting stops the loop with {@link UploadAbortedError}. */
  signal?: AbortSignal | undefined;
  /**
   * Called after each confirmed chunk.
   *
   * @param progress - Bytes confirmed so far and the file size.
   */
  onProgress?: ((progress: UploadProgress) => void) | undefined;
  /**
   * Called with the upload URL as soon as it exists (created or
   * resumed), so the page can remember it for a later resume.
   *
   * @param uploadUrl - The tus upload URL.
   */
  onUploadUrl?: ((uploadUrl: string) => void) | undefined;
  /**
   * Called when the server no longer knows `resumeUrl` (HEAD 404 or
   * 410), before a fresh upload is created, so the page can forget
   * the stale resume record.
   */
  onResumeExpired?: (() => void) | undefined;
}

/**
 * The outcome of one finished {@link uploadFileResumable} call.
 */
export interface ResumableUploadResult {
  uploadUrl: string;
  bytesSent: number;
}

/**
 * Uploads one file resumably: creates the tus upload (or resumes the
 * given one from the server offset), then patches chunk after chunk,
 * reporting confirmed progress. A resume URL the server no longer
 * knows ({@link UploadExpiredError}) starts a fresh upload from byte
 * zero. A server offset that disagrees with the bytes sent, or lies
 * beyond the file, is an error: showing progress the server does not
 * hold would lose footage silently.
 *
 * @param options - File, transport, chunk reader and hooks.
 * @returns The upload URL and the confirmed byte count.
 * @throws {UploadAbortedError} When the signal aborts (a pause).
 * @throws {Error} When the server offset disagrees with the bytes
 *   sent, when it lies beyond the file, or when the transport fails.
 */
export async function uploadFileResumable(
  options: ResumableUploadOptions,
): Promise<ResumableUploadResult> {
  const chunkSize = options.chunkSize ?? UPLOAD_CHUNK_BYTES;
  const ranges = planChunkRanges(options.file.size, chunkSize);
  // A helper, not a plain property check: the signal can abort while
  // a chunk is in flight, after any earlier check of the same flag.
  const isAborted = (): boolean => options.signal?.aborted === true;
  let uploadUrl: string | undefined;
  let offset = 0;
  if (options.resumeUrl !== undefined) {
    try {
      offset = await options.transport.head(options.resumeUrl, options.signal);
      uploadUrl = options.resumeUrl;
    } catch (caught) {
      if (isAborted()) {
        throw new UploadAbortedError();
      }
      if (!(caught instanceof UploadExpiredError)) {
        throw caught;
      }
      // The server dropped the upload: forget it and fall through to
      // a fresh create below, from byte zero.
      offset = 0;
      options.onResumeExpired?.();
    }
    if (offset > options.file.size) {
      throw new Error(
        `The server offset ${String(offset)} is beyond the ${String(options.file.size)} byte file.`,
      );
    }
  }
  uploadUrl ??= await options.transport.create(
    {
      editId: options.editId,
      filename: options.file.name,
    },
    options.file.size,
  );
  options.onUploadUrl?.(uploadUrl);
  for (const range of ranges) {
    if (range.offset + range.length <= offset) {
      continue;
    }
    if (isAborted()) {
      throw new UploadAbortedError();
    }
    const chunkStart = Math.max(range.offset, offset);
    const chunk = await options.readChunk(chunkStart, range.offset + range.length - chunkStart);
    let serverOffset: number;
    try {
      serverOffset = await options.transport.patch(uploadUrl, chunkStart, chunk, options.signal);
    } catch (caught) {
      // The browser fetch rejects with its own abort error; a pause
      // must read as a resumable stop, not as a failure finding.
      if (isAborted()) {
        throw new UploadAbortedError();
      }
      throw caught;
    }
    if (serverOffset !== chunkStart + chunk.length) {
      throw new Error(
        `The server offset ${String(serverOffset)} does not match the ${String(chunkStart + chunk.length)} bytes sent.`,
      );
    }
    offset = serverOffset;
    options.onProgress?.({ bytesSent: offset, totalBytes: options.file.size });
  }
  return { uploadUrl, bytesSent: offset };
}

/**
 * The running upload loops of one upload page, keyed by entry. It is
 * the one place that decides whether a loop may start, so two loops
 * never patch the same tus upload at once: a second start for the
 * same entry, or for another entry of the same file (same storage
 * key, so the same resume record and tus URL), is refused.
 */
export interface UploadRunRegistry {
  /**
   * Registers a new loop and gives its abort controller.
   *
   * @param entryId - The page entry the loop uploads.
   * @param fileKey - The file's storage key ({@link uploadStorageKey}).
   * @returns The controller for the new loop, or undefined when a loop
   *   for this entry or this file is already running.
   */
  start(entryId: number, fileKey: string): AbortController | undefined;
  /**
   * Forgets one finished loop. A stale call from an older loop of the
   * same entry is ignored, so it cannot drop a newer loop's record.
   *
   * @param entryId - The page entry.
   * @param controller - The controller {@link UploadRunRegistry.start} gave.
   */
  finish(entryId: number, controller: AbortController): void;
  /**
   * Aborts the loop of one entry (a pause), when one is running.
   *
   * @param entryId - The page entry.
   */
  abort(entryId: number): void;
  /** Aborts every running loop (the page unmounts). */
  abortAll(): void;
}

/**
 * Creates an empty {@link UploadRunRegistry}.
 *
 * @returns The registry.
 */
export function createUploadRunRegistry(): UploadRunRegistry {
  const runs = new Map<number, { controller: AbortController; fileKey: string }>();
  return {
    start(entryId, fileKey) {
      if (runs.has(entryId)) {
        return undefined;
      }
      for (const run of runs.values()) {
        if (run.fileKey === fileKey) {
          return undefined;
        }
      }
      const controller = new AbortController();
      runs.set(entryId, { controller, fileKey });
      return controller;
    },
    finish(entryId, controller) {
      if (runs.get(entryId)?.controller === controller) {
        runs.delete(entryId);
      }
    },
    abort(entryId) {
      runs.get(entryId)?.controller.abort();
    },
    abortAll() {
      for (const run of runs.values()) {
        run.controller.abort();
      }
    },
  };
}

/**
 * The fetch signature the browser transport needs.
 */
type TusFetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: Uint8Array;
    signal?: AbortSignal;
  },
) => Promise<{
  status: number;
  headers: { get: (name: string) => string | null };
}>;

/**
 * Builds the browser tus transport against one base URL (empty for
 * same-origin). Creation posts the upload length and metadata under
 * `/api/uploads/tus`, HEAD reads the `Upload-Offset` header, and
 * PATCH sends one chunk with `application/offset+octet-stream`, as
 * the tus protocol requires. Every request carries `Tus-Resumable`.
 * A non-success reply throws, so the upload loop stops instead of
 * reporting false progress; HEAD 404 or 410 throws
 * {@link UploadExpiredError} so the loop starts over.
 *
 * @param baseUrl - The server origin, or empty for same-origin.
 * @param fetchFn - The fetch to use; the browser `fetch` by default.
 * @returns The transport.
 */
export function browserUploadTransport(baseUrl: string, fetchFn?: TusFetchLike): UploadTransport {
  const doFetch: TusFetchLike =
    fetchFn ??
    ((url, init) =>
      fetch(url, {
        credentials: 'same-origin',
        ...(init?.method === undefined ? {} : { method: init.method }),
        ...(init?.headers === undefined ? {} : { headers: init.headers }),
        // A fresh copy of exactly these bytes, so the fetch body is
        // a plain ArrayBuffer view the browser accepts.
        ...(init?.body === undefined ? {} : { body: Uint8Array.from(init.body) }),
        ...(init?.signal === undefined ? {} : { signal: init.signal }),
      }));
  const createUrl = `${baseUrl}/api/uploads/tus`;

  /**
   * Reads the numeric `Upload-Offset` header of one reply. A missing,
   * unparseable or negative header throws instead of falling back to
   * an assumed offset: an assumed value would defeat the loop's
   * offset-mismatch check and send resume into a retry loop against
   * a server that never confirmed those bytes.
   *
   * @param headers - The reply headers.
   * @returns The offset in bytes.
   * @throws {Error} When the header is missing, not a plain
   *   non-negative integer, or too large to represent exactly.
   */
  function offsetFromHeaders(headers: { get: (name: string) => string | null }): number {
    const rawOffset = headers.get('Upload-Offset');
    if (rawOffset === null || !/^\d+$/u.test(rawOffset.trim())) {
      throw new Error('The server reply had no readable Upload-Offset header.');
    }
    const offset = Number(rawOffset.trim());
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('The server reply had no readable Upload-Offset header.');
    }
    return offset;
  }

  return {
    async create(metadata, totalBytes) {
      const metadataText = Object.entries(metadata)
        .map(([key, value]) => `${key} ${base64EncodeUtf8(value)}`)
        .join(',');
      const reply = await doFetch(createUrl, {
        method: 'POST',
        headers: {
          'Tus-Resumable': TUS_RESUMABLE_VERSION,
          'Upload-Length': String(totalBytes),
          'Upload-Metadata': metadataText,
        },
      });
      if (reply.status !== 201 && reply.status !== 200) {
        throw new Error(`Creating the upload failed with status ${String(reply.status)}.`);
      }
      const location = reply.headers.get('Location');
      if (location === null || location === '') {
        throw new Error('The server gave no upload address.');
      }
      return location;
    },
    async head(uploadUrl, signal) {
      const reply = await doFetch(uploadUrl, {
        method: 'HEAD',
        headers: { 'Tus-Resumable': TUS_RESUMABLE_VERSION },
        ...(signal === undefined ? {} : { signal }),
      });
      if (reply.status === 404 || reply.status === 410) {
        throw new UploadExpiredError(reply.status);
      }
      if (reply.status !== 200) {
        throw new Error(`Asking the upload offset failed with status ${String(reply.status)}.`);
      }
      return offsetFromHeaders(reply.headers);
    },
    async patch(uploadUrl, offset, chunk, signal) {
      const reply = await doFetch(uploadUrl, {
        method: 'PATCH',
        headers: {
          'Tus-Resumable': TUS_RESUMABLE_VERSION,
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': String(offset),
        },
        body: chunk,
        ...(signal === undefined ? {} : { signal }),
      });
      if (reply.status !== 200 && reply.status !== 204) {
        throw new Error(`Sending one upload chunk failed with status ${String(reply.status)}.`);
      }
      return offsetFromHeaders(reply.headers);
    },
  };
}
