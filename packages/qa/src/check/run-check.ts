import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { auditPageSnapshot } from './audit.js';
import { openCheckBrowser, resolveChromeExecutable } from './browser.js';
import { resolveExportSafeZones } from './safe-zones.js';
import { CHECK_BROWSER_FAILED_CODE } from './types.js';
import type { ExportSafeZone, PageSnapshot } from './types.js';

/**
 * Browser page audit runner for `cutwright check` (task P7.01): opens
 * one browser session for every generated layer page and sample frame,
 * snapshots each frame, runs every page audit, and writes a PNG still
 * when a snapshot folder is given. Findings keep their frame, selector
 * and still path so a reviewer can open the exact frame.
 */

/** One page to audit: its static path, label, size and sample frames. */
export interface PageAuditRequest {
  /** Path relative to the session's static root. */
  relativePath: string;
  /** Label recorded in findings and still file names. */
  label: string;
  /** Composition width in pixels. */
  width: number;
  /** Composition height in pixels. */
  height: number;
  /** Timeline frames to sample. */
  frames: readonly number[];
}

/** One still captured during a page audit run. */
export interface CheckStill {
  /** Page label the still came from. */
  label: string;
  /** Frame the still shows. */
  frame: number;
  /** Absolute PNG path. */
  path: string;
}

/** Result of one page audit run. */
export interface RunPageAuditsResult {
  /** Every page finding, in page and frame order. */
  findings: Finding[];
  /** Stills written when a snapshot folder was given. */
  stills: CheckStill[];
  /** Every still captured for parity, including internal scratch captures. */
  capturedStills: CheckStill[];
  /** Page snapshots in page and frame order, for framing guards. */
  snapshots: PageSnapshot[];
  /** Number of page-frame snapshots audited. */
  framesAudited: number;
}

/** Options for {@link runPageAudits}. */
export interface RunPageAuditsOptions {
  /** Chrome executable path. */
  executablePath: string;
  /** Folder served as the static site root. */
  staticRoot: string;
  /** Pages and sample frames to audit. */
  pages: readonly PageAuditRequest[];
  /** Export safe zones the pages must respect. */
  safeZones: readonly ExportSafeZone[];
  /** Folder to write PNG stills into; omitted when `--snapshots` is off. */
  snapshotDir?: string;
  /**
   * Internal folder to capture stills into for still-vs-video parity
   * even when the user did not ask for `--snapshots`. Those stills are
   * listed under `capturedStills` and carry no finding still path.
   */
  captureStillDir?: string;
  /**
   * HyperFrames browser runtime script injected into served HTML pages,
   * needed when auditing generated layer pages whose blocks are mounted
   * through `data-composition-src`. Fixture pages omit it.
   */
  runtimeScriptPath?: string;
  /** Cancellation signal. */
  signal?: AbortSignal;
}

/**
 * Replaces characters a file name cannot hold so a page label becomes
 * one safe still file stem.
 *
 * @param label - Page label, such as a layer name.
 * @returns A safe file stem.
 */
function safeStillStem(label: string): string {
  const cleaned = label.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned === '' ? 'page' : cleaned;
}

/**
 * Runs the page audits for every requested page and sample frame inside
 * one browser session. A frame list with duplicates samples once.
 *
 * @param options - Browser, pages, safe zones, snapshot folder and signal.
 * @returns Findings, written stills and the frame count.
 */
export async function runPageAudits(options: RunPageAuditsOptions): Promise<RunPageAuditsResult> {
  const findings: Finding[] = [];
  const stills: CheckStill[] = [];
  const capturedStills: CheckStill[] = [];
  const snapshots: PageSnapshot[] = [];
  let framesAudited = 0;
  const captureDir = options.snapshotDir ?? options.captureStillDir;
  if (options.captureStillDir !== undefined) {
    mkdirSync(options.captureStillDir, { recursive: true });
  }
  const session = await openCheckBrowser({
    executablePath: options.executablePath,
    staticRoot: options.staticRoot,
    ...(options.runtimeScriptPath === undefined
      ? {}
      : { runtimeScriptPath: options.runtimeScriptPath }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  try {
    for (const page of options.pages) {
      const handle = await session.openPage(page.relativePath, page.label, {
        width: page.width,
        height: page.height,
      });
      try {
        const frames = [...new Set(page.frames)].sort((left, right) => left - right);
        for (const frame of frames) {
          if (options.snapshotDir !== undefined) {
            mkdirSync(options.snapshotDir, { recursive: true });
          }
          const stillPath =
            options.snapshotDir === undefined
              ? undefined
              : join(options.snapshotDir, `${safeStillStem(page.label)}-f${String(frame)}.png`);
          const capturePath =
            captureDir === undefined
              ? undefined
              : join(captureDir, `${safeStillStem(page.label)}-f${String(frame)}.png`);
          const snapshot = await handle.snapshotAt(frame);
          snapshots.push(snapshot);
          findings.push(
            ...auditPageSnapshot(snapshot, {
              safeZones: options.safeZones,
              ...(stillPath === undefined ? {} : { stillPath }),
            }),
          );
          if (capturePath !== undefined) {
            writeFileSync(capturePath, await handle.screenshotPng());
            const still = { label: page.label, frame, path: capturePath };
            capturedStills.push(still);
            if (stillPath !== undefined) {
              stills.push(still);
            }
          }
          framesAudited += 1;
        }
      } finally {
        await handle.close();
      }
    }
  } finally {
    await session.close();
  }
  return { findings, stills, capturedStills, snapshots, framesAudited };
}

/** Options for {@link auditHtmlPage}. */
export interface AuditHtmlPageOptions {
  /** Chrome executable path; resolved from the environment when omitted. */
  executablePath?: string;
  /** Export safe zones to enforce; defaults to the reel preset. */
  safeZones?: readonly ExportSafeZone[];
  /** Folder to write a still into when set. */
  snapshotDir?: string;
  /** Frame number recorded in findings; defaults to 0. */
  frame?: number;
  /** Page label; defaults to the file name. */
  label?: string;
  /** Cancellation signal. */
  signal?: AbortSignal;
}

/**
 * Audits one standalone HTML page (used by the faulty fixture suite and
 * by callers that want to audit a layer page directly). It resolves the
 * Chrome executable from the environment when none is passed.
 *
 * @param filePath - Absolute HTML file path.
 * @param options - Safe zones, snapshot folder, frame and browser options.
 * @returns Findings and stills from the one page.
 */
export async function auditHtmlPage(
  filePath: string,
  options: AuditHtmlPageOptions = {},
): Promise<RunPageAuditsResult> {
  const executablePath =
    options.executablePath === undefined || options.executablePath === ''
      ? resolveChromeExecutable(process.env)
      : options.executablePath;
  if (executablePath === undefined) {
    throw new CutwrightError(
      finding(CHECK_BROWSER_FAILED_CODE, {
        message: 'No Chrome browser was found for the check page audit.',
        data: { reason: 'no-browser' },
      }),
    );
  }
  return runHtmlAudit(filePath, { ...options, executablePath });
}

/**
 * Runs one standalone HTML audit once the executable is known.
 *
 * @param filePath - Absolute HTML file path.
 * @param options - Options with the executable path.
 * @returns Findings and stills from the one page.
 */
async function runHtmlAudit(
  filePath: string,
  options: AuditHtmlPageOptions & { executablePath: string },
): Promise<RunPageAuditsResult> {
  const safeZones = options.safeZones ?? resolveExportSafeZones(undefined);
  const firstZone = safeZones[0];
  return runPageAudits({
    executablePath: options.executablePath,
    staticRoot: dirname(filePath),
    pages: [
      {
        relativePath: basename(filePath),
        label: options.label ?? basename(filePath),
        width: firstZone?.width ?? 1080,
        height: firstZone?.height ?? 1920,
        frames: [options.frame ?? 0],
      },
    ],
    safeZones,
    ...(options.snapshotDir === undefined ? {} : { snapshotDir: options.snapshotDir }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}
