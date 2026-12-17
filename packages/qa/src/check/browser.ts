import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import type { AddressInfo } from 'node:net';

import { CutwrightError, finding } from '@cutwright/core';

import { snapshotExpression } from './extractor.js';
import { parsePageSnapshot } from './snapshot-parse.js';
import { CHECK_BROWSER_FAILED_CODE } from './types.js';
import type { PageSnapshot } from './types.js';

/**
 * One headless Chrome session for the `cutwright check` page audits (task
 * P7.01): one browser process, one static HTTP server for the staged
 * layer pages, and one page per layer opened through the Chrome
 * DevTools Protocol over Node's built-in WebSocket. No Playwright or
 * Puppeteer dependency is needed, and the browser executable is the
 * Chrome that HyperFrames already manages.
 */

/** Default milliseconds a browser launch or page operation may take. */
const BROWSER_TIMEOUT_MS = 30_000;

/** MIME type table for the static files a layer page loads. */
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
};

/**
 * Builds one browser-session failure carrying the registered finding code.
 *
 * @param message - One sentence saying what failed.
 * @param data - Machine-readable detail.
 * @param cause - Underlying error when one exists.
 * @returns The error to throw.
 */
function browserFailure(
  message: string,
  data: Record<string, unknown> = {},
  cause?: unknown,
): CutwrightError {
  const failure = finding(CHECK_BROWSER_FAILED_CODE, { message, data });
  return cause === undefined ? new CutwrightError(failure) : new CutwrightError(failure, { cause });
}

/**
 * Finds the headless Chrome executable the check session launches. An
 * explicit `CUTWRIGHT_CHROME_PATH` wins; otherwise the HyperFrames-managed
 * Chrome cache is searched first, then Playwright's Chromium cache, so
 * a checkout that ran setup or the e2e tests already has a browser.
 *
 * @param env - Environment variables to read.
 * @returns Absolute executable path, or undefined when none is found.
 */
export function resolveChromeExecutable(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const explicit = env.CUTWRIGHT_CHROME_PATH;
  if (explicit !== undefined && explicit !== '' && existsSync(explicit)) {
    return explicit;
  }
  const home = env.HOME ?? homedir();
  const roots = [
    join(home, '.cache', 'hyperframes', 'chrome'),
    join(home, '.cache', 'ms-playwright'),
  ];
  for (const root of roots) {
    const found = findBrowserUnder(root, 0);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/**
 * Walks a cache folder for a Chrome executable, preferring the headless
 * shell and stopping at a bounded depth so a large cache stays cheap.
 *
 * @param directory - Folder to search.
 * @param depth - Current recursion depth.
 * @returns Executable path, or undefined.
 */
function findBrowserUnder(directory: string, depth: number): string | undefined {
  if (!existsSync(directory) || depth > 6) {
    return undefined;
  }
  let entries: string[];
  try {
    entries = readdirSync(directory).sort();
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const candidate = join(directory, entry);
    let isDirectory = false;
    try {
      isDirectory = statSync(candidate).isDirectory();
    } catch {
      continue;
    }
    if (isDirectory) {
      const nested = findBrowserUnder(candidate, depth + 1);
      if (nested !== undefined) {
        return nested;
      }
      continue;
    }
    if (entry === 'chrome-headless-shell' || entry === 'chrome' || entry === 'chromium') {
      return candidate;
    }
  }
  return undefined;
}

/** One page opened in the browser session. */
export interface CheckPageHandle {
  /** Label recorded in findings, usually the layer name. */
  readonly label: string;
  /** Captures one frame snapshot. */
  snapshotAt(frame: number): Promise<PageSnapshot>;
  /** Captures one PNG screenshot of the current page state. */
  screenshotPng(): Promise<Uint8Array>;
  /** Closes this page without ending the browser session. */
  close(): Promise<void>;
}

/** One open headless browser session shared by all pages of a check run. */
export interface CheckBrowserSession {
  /** Opens one page served from the session's static root. */
  openPage(
    relativePath: string,
    label: string,
    viewport: { width: number; height: number },
  ): Promise<CheckPageHandle>;
  /** Stops the browser and the static server. */
  close(): Promise<void>;
}

/** Options for {@link openCheckBrowser}. */
export interface CheckBrowserOptions {
  /** Chrome executable path. */
  executablePath: string;
  /** Folder served as the static site root. */
  staticRoot: string;
  /**
   * HyperFrames browser runtime script injected into every served HTML
   * page. Generated layer pages mount blocks by `data-composition-src`,
   * so the runtime is what fetches and renders those sub-compositions
   * inside the check browser session.
   */
  runtimeScriptPath?: string;
  /** Cancellation signal; aborts launch and page operations. */
  signal?: AbortSignal;
  /** Operation timeout in milliseconds. */
  timeoutMs?: number;
}

/** Virtual path the session serves the injected HyperFrames runtime from. */
const RUNTIME_SCRIPT_ROUTE = '/__cutwright__/hyperframes-runtime.js';

/** A pending CDP call resolver. */
interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

/** Minimal structural view of one CDP message. */
interface CdpMessage {
  id?: number;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

/**
 * Starts a tiny static HTTP server for one staged project folder, so
 * layer pages load their module scripts and fonts with ordinary HTTP
 * rules instead of file URL restrictions. When a HyperFrames runtime
 * script is given, it is served under a virtual path and injected into
 * every HTML page so the page's `data-composition-src` mounts render.
 *
 * @param root - Folder to serve.
 * @param runtimeScriptPath - HyperFrames browser runtime script, when page audits need it.
 * @returns The server and its origin URL.
 */
async function startStaticServer(
  root: string,
  runtimeScriptPath?: string,
): Promise<{ server: Server; origin: string }> {
  const resolvedRoot = resolve(root);
  const runtimeSource =
    runtimeScriptPath === undefined ? undefined : readFileSync(runtimeScriptPath);
  const runtimeTag = `<script src="${RUNTIME_SCRIPT_ROUTE}"></script>`;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const rawPath = decodeURIComponent((request.url ?? '/').split('?')[0] ?? '/');
    if (rawPath === RUNTIME_SCRIPT_ROUTE && runtimeSource !== undefined) {
      response.statusCode = 200;
      response.setHeader('content-type', MIME_TYPES['.js'] ?? 'text/javascript; charset=utf-8');
      response.end(runtimeSource);
      return;
    }
    const filePath = resolve(resolvedRoot, `.${rawPath}`);
    if (filePath !== resolvedRoot && !filePath.startsWith(`${resolvedRoot}${sep}`)) {
      response.statusCode = 403;
      response.end('Forbidden');
      return;
    }
    try {
      const extension = extname(filePath).toLowerCase();
      const body = readFileSync(filePath);
      response.statusCode = 200;
      if (extension === '.html' && runtimeSource !== undefined) {
        response.setHeader('content-type', MIME_TYPES['.html'] ?? 'text/html; charset=utf-8');
        const html = body.toString('utf8');
        const injected = html.includes('</head>')
          ? html.replace('</head>', `${runtimeTag}</head>`)
          : `${runtimeTag}${html}`;
        response.end(injected);
        return;
      }
      response.setHeader('content-type', MIME_TYPES[extension] ?? 'application/octet-stream');
      response.end(body);
    } catch {
      response.statusCode = 404;
      response.end('Not found');
    }
  });
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => {
      resolveReady();
    });
  });
  const address = server.address() as AddressInfo | null;
  if (address === null) {
    server.close();
    throw browserFailure('The check static server did not get a port.');
  }
  return { server, origin: `http://127.0.0.1:${String(address.port)}` };
}

/**
 * Opens one check browser session: launches headless Chrome with a
 * temporary profile, connects to its DevTools WebSocket, starts the
 * static server for the staged pages, and returns the session handle.
 *
 * @param options - Executable, static root, cancellation and timeout.
 * @returns The open session, to close after all pages are audited.
 */
export async function openCheckBrowser(options: CheckBrowserOptions): Promise<CheckBrowserSession> {
  const timeoutMs = options.timeoutMs ?? BROWSER_TIMEOUT_MS;
  if (!existsSync(options.executablePath)) {
    throw browserFailure(
      `The check browser executable does not exist: ${options.executablePath}.`,
      {
        executablePath: options.executablePath,
      },
    );
  }
  if (options.runtimeScriptPath !== undefined && !existsSync(options.runtimeScriptPath)) {
    throw browserFailure(
      `The HyperFrames runtime script does not exist: ${options.runtimeScriptPath}.`,
      { runtimeScriptPath: options.runtimeScriptPath },
    );
  }
  const profileDir = mkdtempSync(join(tmpdir(), 'cutwright-check-profile-'));
  let staticServer: { server: Server; origin: string };
  try {
    staticServer = await startStaticServer(options.staticRoot, options.runtimeScriptPath);
  } catch (error) {
    rmSync(profileDir, { recursive: true, force: true });
    throw error;
  }
  const { server, origin } = staticServer;
  const child = spawn(
    options.executablePath,
    [
      '--headless',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  // Every launch failure path below discards the same three resources:
  // the browser child, the static server and the temporary profile.
  const discardFailedLaunch = (): void => {
    child.kill('SIGKILL');
    server.close();
    rmSync(profileDir, { recursive: true, force: true });
  };
  let stderrText = '';
  let browserSocketUrl: string | undefined;
  const launched = new Promise<string>((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => {
      rejectUrl(
        browserFailure(`The check browser did not start within ${String(timeoutMs)} ms.`, {
          executablePath: options.executablePath,
        }),
      );
    }, timeoutMs);
    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8');
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderrText);
      if (match?.[1] !== undefined) {
        browserSocketUrl = match[1];
        clearTimeout(timer);
        resolveUrl(match[1]);
      }
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      rejectUrl(
        browserFailure(
          `Could not start the check browser: ${error.message}`,
          { executablePath: options.executablePath },
          error,
        ),
      );
    });
    child.once('exit', (code) => {
      if (browserSocketUrl === undefined) {
        clearTimeout(timer);
        rejectUrl(
          browserFailure(`The check browser exited before starting (code ${String(code)}).`, {
            executablePath: options.executablePath,
            stderrTail: stderrText.slice(-1000),
          }),
        );
      }
    });
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        rejectUrl(browserFailure('The check browser launch was cancelled.', { aborted: true }));
      } else {
        options.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            rejectUrl(browserFailure('The check browser launch was cancelled.', { aborted: true }));
          },
          { once: true },
        );
      }
    }
  });
  let socketUrl: string;
  try {
    socketUrl = await launched;
  } catch (error) {
    discardFailedLaunch();
    throw error;
  }
  const pending = new Map<number, PendingCall>();
  let nextMessageId = 1;
  // The socket is built in its own guarded block: `new WebSocket` throws
  // synchronously on a malformed DevTools URL, and that failure must take
  // the same cleanup path as a socket that never opens.
  let socket: WebSocket;
  try {
    socket = new WebSocket(socketUrl);
  } catch (error) {
    discardFailedLaunch();
    const detail = error instanceof Error ? error.message : String(error);
    throw browserFailure(
      `The check browser DevTools socket could not open: ${detail}`,
      { socketUrl },
      error,
    );
  }
  try {
    await new Promise<void>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => {
        rejectOpen(browserFailure('The check browser DevTools socket did not open.'));
      }, timeoutMs);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolveOpen();
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        rejectOpen(browserFailure('The check browser DevTools socket failed to open.'));
      });
    });
  } catch (error) {
    try {
      socket.close();
    } catch {
      // Socket failed before it ever opened.
    }
    discardFailedLaunch();
    throw error;
  }
  socket.addEventListener('message', (event) => {
    const data = typeof event.data === 'string' ? event.data : String(event.data);
    let message: CdpMessage;
    try {
      message = JSON.parse(data) as CdpMessage;
    } catch {
      return;
    }
    if (message.id === undefined) {
      return;
    }
    const call = pending.get(message.id);
    if (call === undefined) {
      return;
    }
    pending.delete(message.id);
    if (message.error !== undefined) {
      call.reject(new Error(message.error.message ?? 'CDP call failed'));
    } else {
      call.resolve(message.result ?? {});
    }
  });
  socket.addEventListener('close', () => {
    for (const call of pending.values()) {
      call.reject(browserFailure('The check browser connection closed.'));
    }
    pending.clear();
  });

  const send = async (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> => {
    if (options.signal?.aborted === true) {
      throw browserFailure('The check browser operation was cancelled.', { aborted: true });
    }
    const id = nextMessageId;
    nextMessageId += 1;
    const payload = { id, method, params, ...(sessionId === undefined ? {} : { sessionId }) };
    return new Promise<Record<string, unknown>>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectCall(browserFailure(`Check browser operation ${method} timed out.`, { method }));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveCall(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectCall(error);
        },
      });
      socket.send(JSON.stringify(payload));
    });
  };

  const evaluate = async (
    sessionId: string,
    expression: string,
    awaitPromise: boolean,
  ): Promise<unknown> => {
    const response = await send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise },
      sessionId,
    );
    const resultRecord = response.result;
    if (typeof resultRecord !== 'object' || resultRecord === null) {
      throw browserFailure('The check browser returned no evaluation result.', { expression });
    }
    const result = resultRecord as Record<string, unknown>;
    if (response.exceptionDetails !== undefined) {
      throw browserFailure('A page script failed while the check browser read it.', {
        exception: JSON.stringify(response.exceptionDetails),
      });
    }
    return result.value;
  };

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    try {
      await send('Browser.close');
    } catch {
      // Browser.close often closes the socket before its reply arrives.
    }
    try {
      socket.close();
    } catch {
      // Socket may already be closed.
    }
    child.kill('SIGKILL');
    server.close();
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveExit();
        return;
      }
      const timer = setTimeout(resolveExit, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // Chrome may still hold a lock on profile files; a temp profile is harmless.
    }
  };

  const openPage = async (
    relativePath: string,
    label: string,
    viewport: { width: number; height: number },
  ): Promise<CheckPageHandle> => {
    const created = await send('Target.createTarget', { url: 'about:blank' });
    const targetId = created.targetId;
    if (typeof targetId !== 'string') {
      throw browserFailure('The check browser did not create a page target.');
    }
    const attached = await send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = attached.sessionId;
    if (typeof sessionId !== 'string') {
      throw browserFailure('The check browser did not attach to a page target.');
    }
    await send('Page.enable', {}, sessionId);
    // Keep unpainted layer-page pixels transparent in still captures, so
    // parity composites real layers over footage instead of a white sheet.
    await send(
      'Emulation.setDefaultBackgroundColorOverride',
      { color: { r: 0, g: 0, b: 0, a: 0 } },
      sessionId,
    );
    await send(
      'Emulation.setDeviceMetricsOverride',
      { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
    await send('Page.navigate', { url: `${origin}/${relativePath}` }, sessionId);
    const deadline = Date.now() + timeoutMs;
    let ready = false;
    while (!ready) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      const state = await evaluate(sessionId, 'document.readyState', false);
      ready = state === 'complete';
      if (!ready && Date.now() > deadline) {
        throw browserFailure(
          `Page ${label} did not finish loading within ${String(timeoutMs)} ms.`,
          { page: label },
        );
      }
    }
    await evaluate(
      sessionId,
      '(async () => { await document.fonts.ready; await new Promise((resolve) => requestAnimationFrame(() => resolve(true))); return true; })()',
      true,
    );
    // Generated layer pages mount blocks through the HyperFrames runtime.
    // Wait for it to fetch the sub-compositions and build the player so
    // the first snapshot sees the rendered frame, not the empty host.
    if (options.runtimeScriptPath !== undefined) {
      const runtimeDeadline = Date.now() + timeoutMs;
      for (;;) {
        const state = await evaluate(
          sessionId,
          '(function () { return { ready: window.__playerReady === true && typeof window.__player === "object", error: typeof window.__hfStartupError === "string" ? window.__hfStartupError : null }; })()',
          false,
        );
        const stateRecord =
          typeof state === 'object' && state !== null
            ? (state as { ready?: unknown; error?: unknown })
            : {};
        if (typeof stateRecord.error === 'string') {
          throw browserFailure(`HyperFrames could not render page ${label}: ${stateRecord.error}`, {
            page: label,
            startupError: stateRecord.error,
          });
        }
        if (stateRecord.ready === true) {
          break;
        }
        if (Date.now() > runtimeDeadline) {
          throw browserFailure(
            `HyperFrames did not finish rendering page ${label} within ${String(timeoutMs)} ms.`,
            { page: label },
          );
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      }
    }
    return {
      label,
      async snapshotAt(frame: number): Promise<PageSnapshot> {
        const value = await evaluate(sessionId, snapshotExpression(frame, label), true);
        try {
          return parsePageSnapshot(value);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw browserFailure(
            `The page snapshot for ${label} at frame ${String(frame)} is invalid: ${detail}`,
            {
              page: label,
              frame,
            },
          );
        }
      },
      async screenshotPng(): Promise<Uint8Array> {
        // Layer pages have transparent backgrounds; keeping alpha lets still
        // parity composite the real layers over footage without a fake matte.
        const shot = await send(
          'Page.captureScreenshot',
          { format: 'png', omitBackground: true },
          sessionId,
        );
        const data = shot.data;
        if (typeof data !== 'string') {
          throw browserFailure(`The check browser returned no screenshot for ${label}.`, {
            page: label,
          });
        }
        return new Uint8Array(Buffer.from(data, 'base64'));
      },
      async close(): Promise<void> {
        try {
          await send('Target.closeTarget', { targetId });
        } catch {
          // A target already closed by the browser is fine.
        }
      },
    };
  };

  return {
    openPage,
    close,
  };
}
