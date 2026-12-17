#!/usr/bin/env -S node --experimental-transform-types --no-warnings
// Source entry of the server-mode stdio MCP server (task P10.12):
// `cutwright mcp --server <url>` spawns this file, so `cli` and `mcp` stay
// sibling packages with no import edge (architecture section 2). The
// loader below mirrors the local stdio entry so workspace TypeScript
// sources resolve without a build step.
import { register } from 'node:module';

const LOADER_SOURCE = `
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js')) {
    const parentPath = context.parentURL ? fileURLToPath(context.parentURL) : process.cwd();
    const tsPath = join(dirname(parentPath), specifier.slice(0, -3) + '.ts');
    if (existsSync(tsPath)) {
      return { url: pathToFileURL(tsPath).href, shortCircuit: true };
    }
  }
  return nextResolve(specifier, context);
}
`;

register(`data:text/javascript,${encodeURIComponent(LOADER_SOURCE)}`, import.meta.url);

const { runServerModeMcpServer } = await import('./entry.js');
process.exitCode = await runServerModeMcpServer(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
});
