// Launches one TypeScript soak child with the same `.js` -> `.ts` resolver
// the Cutwright CLI bin registers, so child processes run the real workspace
// packages without a build step. Usage:
//   node --experimental-transform-types --no-warnings child-bootstrap.mjs <main.ts> [args...]
import { existsSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const loaderSource = `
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

register(`data:text/javascript,${encodeURIComponent(loaderSource)}`, import.meta.url);

const mainArg = process.argv[2];
if (mainArg === undefined) {
  throw new Error('child-bootstrap: missing main TypeScript path');
}
const mainPath = resolve(dirname(fileURLToPath(import.meta.url)), mainArg);
if (!existsSync(mainPath)) {
  throw new Error(`child-bootstrap: main file not found: ${mainPath}`);
}
// Present the main script's own args at argv[2..] to the imported module.
process.argv = [process.argv[0], process.argv[1], ...process.argv.slice(3)];
await import(pathToFileURL(join(mainPath)).href);
