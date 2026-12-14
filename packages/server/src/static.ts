import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';

/**
 * Static serving for the built factory app (task P10.01): the server
 * sends the Vite bundle from `packages/app/dist`, falls back to
 * `index.html` for client-side routes, and never serves a file
 * outside the app folder. This module is framework-free on purpose:
 * P9.03 wires it into the HTTP server when the routes land, and the
 * path rules are testable here without one.
 */

/**
 * Content types for the bundle files the app ships.
 */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

/**
 * The content type for a static file path.
 *
 * @param filePath - The file path (only its extension is read).
 * @returns The MIME type, or `application/octet-stream` when unknown.
 */
export function staticContentType(filePath: string): string {
  return CONTENT_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * The outcome of resolving one request path against the app folder.
 */
export type StaticResolution =
  { status: 200; filePath: string; contentType: string } | { status: 404 } | { status: 400 };

/**
 * Whether `candidate` stays inside `rootDir` after all `.` and `..`
 * segments are resolved. This, not a substring check, is what keeps
 * `../` and encoded traversal out of the app folder.
 *
 * @param rootDir - The resolved app folder.
 * @param candidate - The resolved requested file.
 * @returns True when the candidate is the root or inside it.
 */
function isInside(rootDir: string, candidate: string): boolean {
  return candidate === rootDir || candidate.startsWith(`${rootDir}${sep}`);
}

/**
 * Whether a path looks like a file request (it carries an extension)
 * rather than a client route. A missing file request is a 404; a
 * missing route falls back to `index.html`.
 *
 * @param requestPath - The decoded request path.
 * @returns True when the last segment carries a dot.
 */
function looksLikeFile(requestPath: string): boolean {
  const lastSegment = requestPath.split('/').at(-1) ?? '';
  return lastSegment.includes('.');
}

/**
 * Resolves one request path to a file inside the app folder.
 *
 * @param appDir - The built app folder (Vite output).
 * @param requestPath - The raw request path, possibly percent-encoded.
 * @returns A 200 with the file to serve, 404 when nothing matches,
 * or 400 when the path escapes the app folder.
 */
export async function resolveStaticRequest(
  appDir: string,
  requestPath: string,
): Promise<StaticResolution> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return { status: 400 };
  }
  const rootDir = resolve(appDir);
  const candidate = resolve(rootDir, `.${decoded.startsWith('/') ? decoded : `/${decoded}`}`);
  if (!isInside(rootDir, candidate)) {
    return { status: 400 };
  }
  const fileInfo = await stat(candidate).catch(() => undefined);
  if (fileInfo?.isFile() === true) {
    return { status: 200, filePath: candidate, contentType: staticContentType(candidate) };
  }
  if (looksLikeFile(decoded)) {
    return { status: 404 };
  }
  // SPA fallback: client routes are answered by the app itself.
  const indexPath = join(rootDir, 'index.html');
  const indexInfo = await stat(indexPath).catch(() => undefined);
  if (indexInfo?.isFile() === true) {
    return { status: 200, filePath: indexPath, contentType: staticContentType(indexPath) };
  }
  return { status: 404 };
}

/**
 * The outcome of reading one static request.
 */
export interface StaticFileResult {
  status: number;
  contentType?: string;
  body?: Buffer;
}

/**
 * Resolves and reads one request path, for handlers that want the
 * bytes instead of the file path.
 *
 * @param appDir - The built app folder (Vite output).
 * @param requestPath - The raw request path.
 * @returns The status, and on 200 the content type and file bytes.
 */
export async function readStaticFile(
  appDir: string,
  requestPath: string,
): Promise<StaticFileResult> {
  const resolution = await resolveStaticRequest(appDir, requestPath);
  if (resolution.status !== 200) {
    return { status: resolution.status };
  }
  const body = await readFile(resolution.filePath).catch(() => undefined);
  if (body === undefined) {
    return { status: 404 };
  }
  return { status: 200, contentType: resolution.contentType, body };
}
