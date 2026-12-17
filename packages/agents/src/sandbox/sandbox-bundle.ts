import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Finding } from '@cutwright/core';

import { sandboxPathProblem } from '../result.js';
import { sandboxError } from './sandbox-fs.js';
import { SANDBOX_BUNDLE_DIR, SANDBOX_MAX_FILE_BYTES } from './sandbox-types.js';

/**
 * Validates one named bundle part (an example or a still): the name
 * must be a clean sandbox-relative path and unique among its parts, so
 * writing it under the bundle folder can never escape the sandbox or
 * silently overwrite a sibling part.
 *
 * @param partKind - `example` or `still`, for the message.
 * @param names - Names seen so far in this part list.
 * @param name - Candidate part name.
 * @throws {CutwrightError} `CR-E1104` for an unclean or duplicate name.
 */
export function checkBundlePartName(partKind: string, names: Set<string>, name: string): void {
  // A hidden segment (`.notes`, `sub/.private/x`) would be written to
  // disk but skipped by directory scanners, so the input-bundle hash
  // could never see it. Reject hidden names outright instead of
  // shipping bundle bytes the audit hash misses.
  if (name.split('/').some((segment) => segment.startsWith('.'))) {
    throw sandboxError(
      'CR-E1104',
      `Sandbox ${partKind} name '${name}' is a hidden file name.`,
      'Name bundle files without a leading dot in any path segment.',
    );
  }
  const problem = sandboxPathProblem(name);
  if (problem !== undefined) {
    throw sandboxError(
      'CR-E1104',
      `Sandbox ${partKind} name '${name}' is not clean: ${problem}.`,
      'Name bundle files with a plain relative path inside the bundle folder.',
    );
  }
  if (names.has(name)) {
    throw sandboxError(
      'CR-E1104',
      `Sandbox has two ${partKind}s named '${name}'.`,
      'Give every bundle file a unique name.',
    );
  }
  // A file and a folder can never share one path prefix (`a` beside
  // `a/b`): reject the pair here, before any temp folder exists,
  // instead of failing halfway through writing the bundle.
  for (const seenName of names) {
    if (name.startsWith(`${seenName}/`) || seenName.startsWith(`${name}/`)) {
      throw sandboxError(
        'CR-E1104',
        `Sandbox ${partKind} names '${seenName}' and '${name}' collide as a file and a folder.`,
        'Give every bundle file a unique name that is not a folder of another bundle file.',
      );
    }
  }
  names.add(name);
}

/**
 * Writes one bundle text file under `.bundle/`, creating its folder.
 *
 * @param sandboxDir - Sandbox folder.
 * @param relativePath - Path inside `.bundle/`, already validated clean.
 * @param text - File text.
 */
export async function writeBundleText(
  sandboxDir: string,
  relativePath: string,
  text: string,
): Promise<void> {
  const destination = join(sandboxDir, SANDBOX_BUNDLE_DIR, ...relativePath.split('/'));
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, text, 'utf8');
}

/**
 * Projects one finding to the fields an agent may see. The `data`
 * payload (paths, counts, host details) and the docs link are dropped:
 * they travel verbatim in server records, but a sandbox bundle is
 * handed to an external CLI, so only the actionable text crosses.
 *
 * @param item - Finding to project.
 * @returns The agent-facing finding.
 */
export function agentFacingFinding(item: Finding): Finding {
  return {
    code: item.code,
    severity: item.severity,
    message: item.message,
    hint: item.hint,
    ...(item.location === undefined ? {} : { location: { ...item.location } }),
  };
}

/**
 * Refuses one oversized bundle text before any temp folder exists.
 *
 * @param label - Part name for the message, such as `skill text`.
 * @param byteLength - Part size in bytes.
 * @throws {CutwrightError} `CR-E1104` when the part exceeds the file limit.
 */
export function checkBundlePartSize(label: string, byteLength: number): void {
  if (byteLength > SANDBOX_MAX_FILE_BYTES) {
    throw sandboxError(
      'CR-E1104',
      `The sandbox ${label} is ${String(byteLength)} bytes, over the ${String(SANDBOX_MAX_FILE_BYTES)} byte limit.`,
      'Shrink the bundle part or raise the sandbox size limit deliberately.',
    );
  }
}
