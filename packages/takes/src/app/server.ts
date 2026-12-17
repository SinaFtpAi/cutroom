import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join } from 'node:path';

import { CutwrightError, finding as buildFinding } from '@cutwright/core';

import { portInUseError } from '../finding.js';
import { recordChoicesFeedback, savedLineChoices } from './choices-feedback.js';
import type { PicksFeedbackTarget } from './choices-feedback.js';
import {
  MAXIMUM_CHOICES_BODY_BYTES,
  readChoicesText,
  validateChoices,
  writeChoices,
} from './choices.js';
import type { ChoicesData } from './choices.js';
import { CLIP_NAME_PATTERN, manifestClipFiles } from './manifest.js';
import type { PicksManifest } from './manifest.js';
import { readPicksPageAssets, renderPicksPage } from './page.js';

/**
 * The loopback picks server (task P4.02): the page, its script and
 * styles, the preview clips with HTTP Range support so the browser
 * can seek, and the saved choices. Only 127.0.0.1 is bound, routes
 * are a fixed set, and everything else answers 404 (the legacy
 * take-pick server, behaviour for behaviour). A choices POST is
 * origin-checked, size-capped, validated against the manifest, and
 * stored atomically. This file runs past the 300-line guide on
 * purpose: page, clip and choices routes are one fixed route set
 * over one server, and splitting it would scatter that set across
 * modules with no gain.
 */

/** Address the server binds: loopback only, never a public interface. */
const BIND_ADDRESS = '127.0.0.1';
/** Routes serving the generated page. */
const PAGE_ROUTES: ReadonlySet<string> = new Set(['/', '/picks.html']);
/** Content type of the generated page. */
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';
/** Content type of the saved choices JSON. */
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
/** Content type of the page script asset. */
const SCRIPT_CONTENT_TYPE = 'application/javascript; charset=utf-8';
/** Content type of the page style asset. */
const STYLES_CONTENT_TYPE = 'text/css; charset=utf-8';
/** A single `bytes=start-end` or `bytes=start-` range; anything else gets the whole file. */
const RANGE_PATTERN = /^bytes=([0-9]+)-([0-9]*)$/;

/**
 * Options for {@link startPicksServer}.
 */
export interface PicksServerOptions {
  /** Manifest the page was built from, for the choices checks. */
  manifest: PicksManifest;
  /** Folder holding every preview clip and poster. */
  clipsDir: string;
  /** Path of the saved `choices.json` file. */
  choicesPath: string;
  /** Loopback port to bind; 0 picks a free port (tests). */
  port: number;
  /** Hash of the takes document served; reported by the health route so a caller can tell a stale server from a fresh one. */
  takesHash?: string;
  /**
   * Instance id of this server process, reported by the health route
   * (with the pid) so a caller can prove the answering process is the
   * recorded instance before reusing or stopping it.
   */
  instanceId?: string;
  /**
   * Where each saved line change is recorded as picks feedback. When
   * absent (no workspace found), choices still save and no feedback
   * is recorded.
   */
  feedback?: PicksFeedbackTarget;
}

/**
 * A running picks server.
 */
export interface PicksServerHandle {
  /** Port the server actually listens on. */
  port: number;
  /** Base URL of the page, without a trailing slash. */
  url: string;
  /** Stops listening and resolves when the socket is closed. */
  close: () => Promise<void>;
}

/**
 * Sends a plain body with a status, always advertising byte ranges
 * (the takepick server advertises ranges on every response).
 *
 * @param response - The response to write.
 * @param status - HTTP status code.
 * @param body - Body text (empty for no body).
 * @param contentType - Content type header, when a body is sent.
 */
function sendText(
  response: ServerResponse,
  status: number,
  body: string,
  contentType?: string,
): void {
  response.writeHead(status, {
    'Accept-Ranges': 'bytes',
    ...(contentType === undefined ? {} : { 'Content-Type': contentType }),
    'Content-Length': String(Buffer.byteLength(body)),
  });
  response.end(body);
}

/**
 * Sends one file whole (200) or as the requested byte range (206),
 * mirroring the takepick range rules: a start past the end answers
 * 416, a reversed range falls back to the whole file.
 *
 * @param response - The response to write.
 * @param filePath - The file to send.
 * @param contentType - Content type header.
 * @param rangeHeader - The request Range header, when any.
 */
async function sendFile(
  response: ServerResponse,
  filePath: string,
  contentType: string,
  rangeHeader: string | undefined,
): Promise<void> {
  let size: number;
  try {
    size = (await stat(filePath)).size;
  } catch {
    sendText(response, 404, 'Not found');
    return;
  }
  const rangeMatch = rangeHeader === undefined ? null : RANGE_PATTERN.exec(rangeHeader.trim());
  if (rangeMatch === null) {
    response.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Content-Length': String(size),
    });
    pipeFile(response, createReadStream(filePath));
    return;
  }
  const start = Number(rangeMatch[1]);
  if (start >= size) {
    response.writeHead(416, {
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes */${String(size)}`,
      'Content-Length': '0',
    });
    response.end();
    return;
  }
  const lastText = rangeMatch[2] ?? '';
  const end = lastText.length > 0 ? Math.min(Number(lastText), size - 1) : size - 1;
  if (end < start) {
    response.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Content-Length': String(size),
    });
    pipeFile(response, createReadStream(filePath));
    return;
  }
  response.writeHead(206, {
    'Accept-Ranges': 'bytes',
    'Content-Type': contentType,
    'Content-Range': `bytes ${String(start)}-${String(end)}/${String(size)}`,
    'Content-Length': String(end - start + 1),
  });
  pipeFile(response, createReadStream(filePath, { start, end }));
}

/**
 * Pipes a file stream into the response, swallowing the broken-pipe
 * errors a browser causes when it cancels a range on pause or seek.
 *
 * @param response - The response to write.
 * @param stream - The file stream to copy.
 */
function pipeFile(response: ServerResponse, stream: ReturnType<typeof createReadStream>): void {
  stream.on('error', () => {
    response.destroy();
  });
  stream.pipe(response);
}

/**
 * Reads the whole request body (bounded by the caller beforehand).
 *
 * @param request - The incoming request.
 * @returns The body bytes.
 */
function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      resolvePromise(Buffer.concat(chunks));
    });
    request.on('error', rejectPromise);
  });
}

/**
 * Starts the picks server on loopback and resolves with its handle.
 * The page HTML and browser assets are read once at startup; the
 * saved choices are read fresh on every request, never cached.
 *
 * @param options - Manifest, clip folder, choices path and port.
 * @returns The running server handle.
 * @throws {CutwrightError} `CR-E4308` when the port is already taken (a
 *   picks server is already running); `CR-E2001` for any other listen
 *   failure. A page-asset read failure is `CR-E4303`.
 */
export async function startPicksServer(options: PicksServerOptions): Promise<PicksServerHandle> {
  const pageHtml = renderPicksPage(options.manifest);
  const assets = await readPicksPageAssets();
  // The bound port is known only after listening (port 0 in tests); the
  // POST origin check reads it per request through this holder.
  const boundPortHolder = { port: options.port };
  const server: Server = createServer((request, response) => {
    void handleRequest(request, response, options, pageHtml, assets, boundPortHolder.port).catch(
      (error: unknown) => {
        if (!response.headersSent) {
          // A finding from below (for example an unreadable saved
          // choices file) keeps its reason text at a 500 instead of
          // collapsing to a bare "Internal error".
          const body = error instanceof CutwrightError ? error.finding.message : 'Internal error';
          sendText(response, 500, body);
        } else {
          response.destroy();
        }
      },
    );
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      // Only an address-in-use bind means another server is already
      // running, and it gets the dedicated picks-port code; any other
      // listen failure (permission, bad address) is a plain start
      // failure, so the code names the real cause.
      if (error.code === 'EADDRINUSE') {
        rejectPromise(portInUseError(BIND_ADDRESS, options.port, error));
        return;
      }
      rejectPromise(
        new CutwrightError(
          buildFinding('CR-E2001', {
            message: `Cannot listen on ${BIND_ADDRESS}:${String(options.port)}: ${error.message}`,
            hint: 'Check the port in takes.yaml, then run cutwright picks --open again.',
            data: { address: BIND_ADDRESS, port: options.port, code: error.code ?? 'unknown' },
          }),
          { cause: error },
        ),
      );
    });
    server.listen(options.port, BIND_ADDRESS, () => {
      resolvePromise();
    });
  });
  const address = server.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : options.port;
  boundPortHolder.port = boundPort;
  return {
    port: boundPort,
    url: `http://${BIND_ADDRESS}:${String(boundPort)}`,
    close: () =>
      new Promise<void>((resolvePromise, rejectPromise) => {
        server.close((error) => {
          if (error !== undefined) {
            rejectPromise(error);
            return;
          }
          resolvePromise();
        });
        // Drop idle keep-alive sockets (fetch pools them) so close settles.
        server.closeIdleConnections();
      }),
  };
}

/**
 * Handles one HTTP request against the fixed route set.
 *
 * @param request - The incoming request.
 * @param response - The response to write.
 * @param options - Server options.
 * @param pageHtml - The generated page.
 * @param assets - The browser assets.
 */
async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: PicksServerOptions,
  pageHtml: string,
  assets: { js: string; css: string },
  boundPort: number,
): Promise<void> {
  // Loopback Host authority on EVERY request, before routing: a
  // DNS-rebinding page reaches this server under its own host name,
  // so no GET read (page, choices, clips, health) may answer unless
  // the Host is the loopback address this server bound. The POST
  // route repeats the check with Origin, as before.
  if (request.headers.host !== `${BIND_ADDRESS}:${String(boundPort)}`) {
    sendText(response, 400, 'host does not match this local page');
    return;
  }
  const route = new URL(request.url ?? '/', `http://${BIND_ADDRESS}`).pathname;
  if (request.method === 'GET') {
    if (route === '/health') {
      const body = `${JSON.stringify({
        ok: true,
        port: boundPort,
        pid: process.pid,
        ...(options.takesHash === undefined ? {} : { takesHash: options.takesHash }),
        ...(options.instanceId === undefined ? {} : { instanceId: options.instanceId }),
      })}\n`;
      sendText(response, 200, body, JSON_CONTENT_TYPE);
      return;
    }
    if (route === '/choices.json') {
      const body = await readChoicesText(options.choicesPath);
      response.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Content-Type': JSON_CONTENT_TYPE,
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': 'no-store',
      });
      response.end(body);
      return;
    }
    if (PAGE_ROUTES.has(route)) {
      sendText(response, 200, pageHtml, HTML_CONTENT_TYPE);
      return;
    }
    if (route === '/picks.js') {
      sendText(response, 200, assets.js, SCRIPT_CONTENT_TYPE);
      return;
    }
    if (route === '/picks.css') {
      sendText(response, 200, assets.css, STYLES_CONTENT_TYPE);
      return;
    }
    if (route.startsWith('/clips/')) {
      const name = route.slice('/clips/'.length);
      // Only files this manifest lists are served: a pattern-shaped
      // name alone never suffices, so a stale or planted clip file in
      // the folder stays private to the manifest that rendered it.
      if (!CLIP_NAME_PATTERN.test(name) || !manifestClipFiles(options.manifest).includes(name)) {
        sendText(response, 404, 'Not found');
        return;
      }
      const contentType = name.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg';
      const rangeHeader = name.endsWith('.mp4') ? request.headers.range : undefined;
      await sendFile(response, join(options.clipsDir, name), contentType, rangeHeader);
      return;
    }
    sendText(response, 404, 'Not found');
    return;
  }
  if (request.method === 'POST' && route === '/choices') {
    await handleChoicesPost(request, response, options, boundPort);
    return;
  }
  sendText(response, 404, 'Not found');
}

/**
 * Handles the choices POST: declared-length and size checks, the
 * origin check against this server's own host, JSON parsing, manifest
 * validation, then the atomic store, then (when a feedback target is
 * set) one picks feedback event per changed line. A validation refusal answers
 * 400 with its reason and stores nothing; a filesystem failure
 * answers 500 but still carries the finding's reason text, so the
 * page can show what went wrong either way.
 *
 * @param request - The incoming request.
 * @param response - The response to write.
 * @param options - Server options.
 */
async function handleChoicesPost(
  request: IncomingMessage,
  response: ServerResponse,
  options: PicksServerOptions,
  boundPort: number,
): Promise<void> {
  const declared = request.headers['content-length'];
  const length = declared !== undefined && /^[0-9]+$/.test(declared) ? Number(declared) : undefined;
  if (length === undefined || length > MAXIMUM_CHOICES_BODY_BYTES) {
    sendText(
      response,
      400,
      `body must declare a length of at most ${String(MAXIMUM_CHOICES_BODY_BYTES)} bytes`,
    );
    return;
  }
  // Origin and Host must both equal the address this server bound. The
  // request's own Host is never trusted: a DNS-rebinding page is
  // same-origin under its own host and would pass a self-check.
  const expectedOrigin = `http://${BIND_ADDRESS}:${String(boundPort)}`;
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (
    origin === undefined ||
    origin !== expectedOrigin ||
    host !== `${BIND_ADDRESS}:${String(boundPort)}`
  ) {
    sendText(response, 400, 'origin does not match this local page');
    return;
  }
  const contentType = request.headers['content-type'] ?? '';
  if (!/^application\/json(;.*)?$/i.test(contentType.trim())) {
    sendText(response, 400, 'content type must be application/json');
    return;
  }
  const body = await readBody(request);
  let data: unknown;
  try {
    data = JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    sendText(response, 400, 'body is not valid JSON');
    return;
  }
  let choices: ChoicesData;
  let previousLines: Record<string, unknown> | undefined;
  try {
    choices = validateChoices(data, options.manifest);
    previousLines = await previousLineChoices(options);
    await writeChoices(options.choicesPath, choices);
  } catch (error) {
    if (error instanceof CutwrightError) {
      // A validation refusal is the page's 400 with its reason; a
      // filesystem failure is a server problem, answered 500 but
      // still with the finding's reason text, never a bare status.
      const status = error.finding.code === 'CR-E3701' ? 400 : 500;
      sendText(response, status, error.finding.message);
      return;
    }
    throw error;
  }
  if (options.feedback !== undefined && previousLines !== undefined) {
    // Best-effort: the choices are already stored, so a feedback
    // failure goes to the target's onError and never changes the 204.
    await recordChoicesFeedback(options.feedback, previousLines, choices);
  }
  response.writeHead(204, { 'Accept-Ranges': 'bytes' });
  response.end();
}

/**
 * Reads the line choices saved before this POST, for the feedback
 * diff. Only read when feedback is on; an unreadable or malformed
 * file yields undefined (no feedback this save) and never blocks it.
 *
 * @param options - Server options.
 * @returns The earlier line choices, or undefined.
 */
async function previousLineChoices(
  options: PicksServerOptions,
): Promise<Record<string, unknown> | undefined> {
  if (options.feedback === undefined) {
    return undefined;
  }
  try {
    return savedLineChoices(await readChoicesText(options.choicesPath));
  } catch {
    return undefined;
  }
}
