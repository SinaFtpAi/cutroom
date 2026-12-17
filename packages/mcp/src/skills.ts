import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/**
 * MCP resource support for the Cutwright skill pack (task P11.20, decision
 * D-45): an MCP-only agent can list and read every installed skill document
 * as a resource without the CLI installer.
 */

/** URI prefix for every skill pack resource. */
export const SKILL_PACK_URI_PREFIX = 'cutwright://skills/';

/** One markdown file served from the skill pack. */
export interface SkillResourceFile {
  /** URI a client passes to `resources/read`. */
  uri: string;
  /** Repo-relative path below `skills/`, used in the resource name. */
  relativePath: string;
  /** Absolute file path on disk. */
  absolutePath: string;
  /** Short description shown by MCP clients. */
  description: string;
}

/** Options for locating the skill pack. */
export interface SkillResourceOptions {
  /** Override the skill pack folder; defaults to the checkout `skills/`. */
  skillsDir?: string;
}

/**
 * Resolves the checkout root from this package's source location.
 *
 * @returns Absolute Cutwright checkout root.
 */
function defaultSkillsDirectory(): string {
  return join(resolve(fileURLToPath(new URL('../../../', import.meta.url))), 'skills');
}

/**
 * Collects the first heading of a Markdown file as a resource description,
 * falling back to the file path when the document has no heading.
 *
 * @param markdown - File text.
 * @param fallback - Text to use when no heading exists.
 * @returns One-line description.
 */
function headingDescription(markdown: string, fallback: string): string {
  for (const line of markdown.split(/\r?\n/u)) {
    const match = /^#{1,3}\s+(.+)$/u.exec(line.trim());
    if (match !== null) {
      return (match[1] ?? fallback).trim();
    }
  }
  return fallback;
}

/**
 * Lists every Markdown file in the skill pack as an MCP resource entry in
 * stable path order.
 *
 * @param options - Optional skill pack folder override.
 * @returns Resource files ready to register.
 */
export function listSkillResources(options: SkillResourceOptions = {}): SkillResourceFile[] {
  const skillsDir = resolve(options.skillsDir ?? defaultSkillsDirectory());
  if (!existsSync(skillsDir)) {
    return [];
  }
  const files: SkillResourceFile[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const relativePath = relative(skillsDir, entryPath).split(sep).join('/');
        const markdown = readFileSync(entryPath, 'utf8');
        files.push({
          uri: `${SKILL_PACK_URI_PREFIX}${relativePath}`,
          relativePath,
          absolutePath: entryPath,
          description: headingDescription(markdown, `Cutwright skill ${relativePath}`),
        });
      }
    }
  };
  walk(skillsDir);
  return files.sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  );
}

/**
 * Registers every skill pack Markdown file as a readable MCP resource.
 *
 * @param server - MCP server to register on.
 * @param options - Optional skill pack folder override.
 * @returns The number of resources registered.
 */
export function registerSkillResources(
  server: McpServer,
  options: SkillResourceOptions = {},
): number {
  const files = listSkillResources(options);
  for (const file of files) {
    server.registerResource(
      file.relativePath,
      file.uri,
      {
        description: file.description,
        mimeType: 'text/markdown',
      },
      (uri: URL) => {
        // Read on demand so a regenerated reference is served without
        // restarting a long-lived server.
        const text = readFileSync(file.absolutePath, 'utf8');
        return {
          contents: [{ uri: uri.href, mimeType: 'text/markdown', text }],
        };
      },
    );
  }
  return files.length;
}
