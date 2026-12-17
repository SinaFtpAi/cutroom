#!/usr/bin/env -S node --experimental-transform-types --no-warnings
// Source entry of the stdio MCP server (task P7.04): `cutwright mcp` spawns
// this file, so `cli` and `mcp` stay sibling packages with no import edge
// (architecture section 2). The loader below mirrors bin/cutwright so
// workspace TypeScript sources resolve without a build step.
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

const { runMcpServer } = await import('./entry.js');
// Two folders above the package root; the runner needs the checkout root
// to find packages/cli/bin/cutwright.
const repoRoot = new URL('../../../', import.meta.url).pathname;
process.exitCode = await runMcpServer(process.argv.slice(2), {
  cwd: process.cwd(),
  repoRoot,
});
