#!/usr/bin/env node
/**
 * Generates the Cutwright skill pack references and `skills/INDEX.md` from live
 * sources (task P11.20, `plan/skills.md`): schemas, finding registry, CLI
 * commands, MCP tools, the block catalogue, and the pinned HyperFrames
 * features from `plan/parity.md` plus the pinned CLI's own help.
 *
 * Run `node scripts/skills/gen-references.mjs` to rewrite the generated files,
 * or `node scripts/skills/drift.mjs` to fail when they drifted.
 *
 * File-size reason (quality section 1): the task names one generator script
 * and every renderer here shares the same `renderGeneratedFiles` manifest,
 * so the small page renderers stay together instead of spreading one output
 * table across extra files.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { parseRegistrySource } from '../findings-registry.mjs';
import { formatSchemaType } from '../gen-docs.mjs';
import { renderSkillIndex } from './graph.mjs';

const execFileAsync = promisify(execFile);

/**
 * Child script that reads the live TypeScript data tables (CLI commands, MCP
 * tools, block catalogue, script schema) with Node's TypeScript transform
 * enabled, returning one JSON object. Running it in a child keeps this
 * generator usable from plain Node and from Vitest without loader flags.
 */
const TS_DATA_CHILD_SOURCE = `
import { existsSync } from 'node:fs';
import { createRequire, register } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const loader = \`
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
\`;
register('data:text/javascript,' + encodeURIComponent(loader), import.meta.url);
const root = process.env.CUTWRIGHT_GEN_ROOT;
const commands = await import(pathToFileURL(join(root, 'packages', 'cli', 'src', 'commands.ts')).href);
const tools = await import(pathToFileURL(join(root, 'packages', 'mcp', 'src', 'tools.ts')).href);
const actions = await import(pathToFileURL(join(root, 'packages', 'mcp', 'src', 'actions.ts')).href);
const graphics = await import(pathToFileURL(join(root, 'packages', 'graphics', 'src', 'index.ts')).href);
const schema = await import(pathToFileURL(join(root, 'packages', 'schema', 'src', 'index.ts')).href);
const requireFromSchema = createRequire(join(root, 'packages', 'schema', 'package.json'));
const zod = await import(pathToFileURL(requireFromSchema.resolve('zod')).href);
const discovered = graphics.discoverBlocks({ builtinBlocksDir: join(root, 'blocks') }, {});
const blocks = graphics.summarizeBlocks(discovered.blocks).map((summary) => ({
  name: summary.name,
  description: summary.description,
  source: summary.source,
  layers: summary.layers,
  variables: summary.variables.map((variable) => ({
    id: variable.id,
    type: variable.type,
    description: variable.description,
    ...(variable.values === undefined ? {} : { values: variable.values }),
    ...(variable.default === undefined ? {} : { default: variable.default }),
  })),
}));
const mcpTools = [...tools.MCP_TOOLS, ...actions.ACTION_MCP_TOOLS].map((tool) => ({
  name: tool.name,
  title: tool.title,
  description: tool.description,
  mode: tool.mode,
  inputKeys: Object.keys(tool.schema.shape ?? {}),
}));
const scriptSchema = zod.toJSONSchema(schema.ScriptFileSchema, {
  target: 'draft-2020-12',
  unrepresentable: 'any',
});
process.stdout.write(JSON.stringify({
  commands: commands.COMMANDS,
  globalFlags: commands.GLOBAL_FLAGS,
  mcpTools,
  blocks,
  scriptSchema,
}));
`;

/**
 * Runs the child data collector for one repository root.
 *
 * @param {string} targetRepoRoot - Cutwright repository root.
 * @returns {Promise<{commands: readonly Record<string, unknown>[], globalFlags: readonly Record<string, unknown>[], mcpTools: readonly Record<string, unknown>[], blocks: readonly Record<string, unknown>[], scriptSchema: unknown}>} Live data.
 */
async function collectTsSources(targetRepoRoot) {
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      '--experimental-transform-types',
      '--no-warnings',
      '--input-type=module',
      '-e',
      TS_DATA_CHILD_SOURCE,
    ],
    {
      env: { ...process.env, CUTWRIGHT_GEN_ROOT: targetRepoRoot },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
    },
  );
  return JSON.parse(stdout);
}

/** Repository root, derived from this script's location (`scripts/skills/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Generated reference paths relative to the repository root. */
const REFERENCE_PATHS = {
  spec: 'skills/cutwright-spec/references/generated/spec-keys.md',
  preset: 'skills/cutwright-presets/references/generated/preset-keys.md',
  findings: 'skills/cutwright-debug/references/generated/findings.md',
  cli: 'skills/cutwright/references/generated/cli.md',
  mcp: 'skills/cutwright/references/generated/mcp-tools.md',
  blocks: 'skills/cutwright-graphics/references/generated/blocks.md',
  hyperframes: 'skills/cutwright-blocks/references/generated/hyperframes-features.md',
};

/** Generated index path relative to the repository root. */
const INDEX_PATH = 'skills/INDEX.md';

/**
 * Collapses whitespace in one description so generated Markdown lines stay
 * stable across YAML and CLI help formatting.
 *
 * @param {string} text - Raw text.
 * @returns {string} Single-line trimmed text.
 */
function normalizeText(text) {
  return text.replace(/\s+/gu, ' ').trim();
}

/**
 * Tests whether a value is a plain JSON object record.
 *
 * @param {unknown} value - Value to test.
 * @returns {boolean} True for a non-null, non-array object.
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Collects one documented key entry per property of a JSON Schema, including
 * nested arrays and union branches. The key path uses `[]` for array items so
 * a reader can address it from the edit file.
 *
 * @param {unknown} rootSchema - Parsed JSON Schema document.
 * @returns {{path: string, type: string, required: boolean, description: string, details: string[]}[]} Entries.
 */
function collectSchemaEntries(rootSchema) {
  if (!isRecord(rootSchema)) {
    throw new Error('schema document must be a JSON object');
  }
  const entries = [];
  const seenPaths = new Set();
  const visitProperties = (node, prefix) => {
    if (!isRecord(node.properties)) {
      return;
    }
    const requiredKeys = new Set(
      Array.isArray(node.required) ? node.required.filter((key) => typeof key === 'string') : [],
    );
    for (const [key, propertySchema] of Object.entries(node.properties)) {
      if (!isRecord(propertySchema)) {
        continue;
      }
      const keyPath = prefix === '' ? key : `${prefix}.${key}`;
      if (seenPaths.has(keyPath)) {
        throw new Error(`schema key ${keyPath} appears more than once`);
      }
      seenPaths.add(keyPath);
      const description = normalizeText(
        typeof propertySchema.description === 'string' ? propertySchema.description : '',
      );
      if (description === '') {
        throw new Error(`schema key ${keyPath} has no description`);
      }
      const details = [];
      if (propertySchema.default !== undefined) {
        details.push(`Default: \`${JSON.stringify(propertySchema.default)}\`.`);
      }
      for (const boundKey of [
        'minimum',
        'maximum',
        'exclusiveMinimum',
        'exclusiveMaximum',
        'minLength',
        'maxLength',
        'minItems',
        'maxItems',
        'pattern',
      ]) {
        if (propertySchema[boundKey] !== undefined) {
          details.push(`${boundKey}: \`${JSON.stringify(propertySchema[boundKey])}\`.`);
        }
      }
      entries.push({
        path: keyPath,
        type: formatSchemaType(propertySchema),
        required: requiredKeys.has(key),
        description,
        details,
      });
      visitChildren(propertySchema, keyPath);
    }
  };
  const visitChildren = (node, prefix) => {
    visitProperties(node, prefix);
    if (isRecord(node.items)) {
      // Root arrays (cues, script) start their property paths at the item.
      visitChildren(node.items, prefix === '' ? '' : `${prefix}[]`);
    }
    if (isRecord(node.additionalProperties)) {
      visitChildren(node.additionalProperties, `${prefix}[]`);
    }
    for (const unionKey of ['anyOf', 'oneOf', 'allOf']) {
      if (Array.isArray(node[unionKey])) {
        for (const branch of node[unionKey]) {
          if (isRecord(branch)) {
            visitChildren(branch, prefix);
          }
        }
      }
    }
    if (Array.isArray(node.prefixItems)) {
      for (const item of node.prefixItems) {
        if (isRecord(item)) {
          visitChildren(item, `${prefix}[]`);
        }
      }
    }
  };
  visitChildren(rootSchema, '');
  return entries;
}

/**
 * Renders one generated schema key page for any list of schema files.
 *
 * @param {string} title - Page heading.
 * @param {readonly {file: string, schema: unknown}[]} schemaFiles - Schema sources to document.
 * @returns {string} Markdown page content ending with a newline.
 */
export function renderSchemaKeysPage(title, schemaFiles) {
  const lines = [
    `# ${title}`,
    '',
    'Generated by `node scripts/skills/gen-references.mjs` from the committed JSON Schemas. Edit the schema, not this page.',
    '',
  ];
  for (const { file, schema } of schemaFiles) {
    lines.push(`## ${file}`, '');
    for (const entry of collectSchemaEntries(schema)) {
      const requiredLabel = entry.required ? 'required' : 'optional';
      const detailText = entry.details.length === 0 ? '' : ` ${entry.details.join(' ')}`;
      lines.push(
        `- \`${entry.path}\` (${entry.type}, ${requiredLabel}): ${entry.description}${detailText}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Renders the finding reference page from the parsed registry.
 *
 * @param {Map<string, {severity: string, title: string, hint: string}>} findings - Registry entries.
 * @returns {string} Markdown page content ending with a newline.
 */
function renderFindingsReference(findings) {
  const lines = [
    '# Finding codes and fixes',
    '',
    'Generated by `node scripts/skills/gen-references.mjs` from `packages/core/src/findings/registry.ts`. Edit the registry, not this page.',
    '',
  ];
  for (const code of [...findings.keys()].sort()) {
    const entry = findings.get(code);
    if (entry === undefined) {
      continue;
    }
    lines.push(
      `- \`${code}\` (${entry.severity}): **${normalizeText(entry.title)}**. ${normalizeText(entry.hint)}`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Renders the CLI command reference from the live command table.
 *
 * @param {readonly Record<string, unknown>[]} commands - `COMMANDS` entries.
 * @param {readonly Record<string, unknown>[]} globalFlags - `GLOBAL_FLAGS` entries.
 * @returns {string} Markdown page content ending with a newline.
 */
function renderCliReference(commands, globalFlags) {
  const lines = [
    '# CLI commands',
    '',
    'Generated by `node scripts/skills/gen-references.mjs` from `packages/cli/src/commands.ts`. Edit the command table, not this page.',
    '',
    '## Global flags',
    '',
  ];
  for (const flag of globalFlags) {
    const valueName = typeof flag.valueName === 'string' ? ` ${flag.valueName}` : '';
    lines.push(`- \`${String(flag.name)}${valueName}\`: ${String(flag.description)}`);
  }
  lines.push('', '## Commands', '');
  for (const command of commands) {
    const args = typeof command.args === 'string' ? ` \`${command.args}\`` : '';
    lines.push(`### \`${String(command.name)}\`${args}`, '', String(command.description), '');
    const flags = Array.isArray(command.flags) ? command.flags : [];
    if (flags.length === 0) {
      lines.push('No flags.', '');
      continue;
    }
    for (const flag of flags) {
      if (!isRecord(flag)) {
        continue;
      }
      const valueName = typeof flag.valueName === 'string' ? ` ${flag.valueName}` : '';
      const choices =
        Array.isArray(flag.choices) && flag.choices.length > 0
          ? ` Choices: ${flag.choices.map((choice) => `\`${String(choice)}\``).join(', ')}.`
          : '';
      const repeated = flag.multiple === true ? ' Repeatable.' : '';
      lines.push(
        `- \`${String(flag.name)}${valueName}\`: ${String(flag.description)}.${choices}${repeated}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Renders the MCP tool reference from the live server tool tables.
 *
 * @param {readonly Record<string, unknown>[]} tools - MCP tool specs.
 * @returns {string} Markdown page content ending with a newline.
 */
function renderMcpReference(tools) {
  const lines = [
    '# MCP tools',
    '',
    'Generated by `node scripts/skills/gen-references.mjs` from `packages/mcp/src/tools.ts` and `packages/mcp/src/actions.ts`. Edit the tool tables, not this page.',
    '',
  ];
  for (const tool of tools) {
    const inputKeys = Array.isArray(tool.inputKeys)
      ? tool.inputKeys.filter((key) => typeof key === 'string')
      : [];
    lines.push(
      `- \`${String(tool.name)}\` (${String(tool.mode)}): **${String(tool.title)}**. ${String(tool.description)}`,
    );
    lines.push(
      `  Inputs: ${inputKeys.length === 0 ? 'none' : inputKeys.map((key) => `\`${key}\``).join(', ')}.`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Renders the block catalogue from the same discovery and summary functions
 * `cutwright blocks list` uses, so every block and variable matches the CLI.
 *
 * @param {readonly Record<string, unknown>[]} summaries - Summarised blocks from `blocks list`.
 * @returns {string} Markdown page content ending with a newline.
 */
function renderBlockCatalogue(summaries) {
  const lines = [
    '# Block catalogue',
    '',
    'Generated by `node scripts/skills/gen-references.mjs` from `cutwright blocks list` (built-in packs and any registry blocks under `blocks/registry`). Run `cutwright blocks list` in a workspace for workspace blocks too.',
    '',
  ];
  for (const summary of summaries) {
    const layers = Array.isArray(summary.layers) ? summary.layers : [];
    const variables = Array.isArray(summary.variables) ? summary.variables : [];
    lines.push(`## \`${String(summary.name)}\``, '');
    lines.push(`- Description: ${normalizeText(String(summary.description))}`);
    lines.push(`- Source: ${String(summary.source)}`);
    lines.push(`- Layers: ${layers.map((layer) => `\`${String(layer)}\``).join(', ')}`);
    if (variables.length === 0) {
      lines.push('- Variables: none');
    } else {
      lines.push('- Variables:');
      for (const rawVariable of variables) {
        const variable = isRecord(rawVariable) ? rawVariable : {};
        const values =
          Array.isArray(variable.values) && variable.values.length > 0
            ? ` Values: ${variable.values.map((value) => `\`${String(value)}\``).join(', ')}.`
            : '';
        const defaultValue =
          variable.default === undefined
            ? ''
            : ` Default: \`${JSON.stringify(variable.default)}\`.`;
        lines.push(
          `  - \`${String(variable.id)}\` (${String(variable.type)}): ${normalizeText(String(variable.description))}${values}${defaultValue}`,
        );
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Extracts a flag list and first-line purpose from one HyperFrames command's
 * `--help` text. Descriptions are collapsed to one line so Markdown is stable.
 *
 * @param {string} helpText - Captured `--help` output.
 * @returns {{purpose: string, flags: {spec: string, description: string}[]}} Parsed help.
 */
function parseHyperframesHelp(helpText) {
  const lines = helpText.split(/\r?\n/u);
  const purpose = normalizeText(lines[0] ?? '');
  const flags = [];
  const seen = new Set();
  for (const line of lines) {
    if (!line.trimStart().startsWith('-')) {
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed.includes('--')) {
      continue;
    }
    const split = /^(.+?)\s{2,}(.*)$/u.exec(trimmed);
    const spec = normalizeText(split === null ? trimmed : (split[1] ?? ''));
    const description = normalizeText(split === null ? '' : (split[2] ?? ''));
    if (!/^(?:-[A-Za-z0-9],\s+)?--[A-Za-z0-9-]+/u.test(spec)) {
      continue;
    }
    if (seen.has(spec)) {
      continue;
    }
    seen.add(spec);
    flags.push({ spec, description });
  }
  return { purpose, flags };
}

/**
 * Captures the pinned HyperFrames CLI help for every command in the parity
 * ledger and groups the parity rows as required by the skill reference.
 *
 * Size reason (quality section 1): reading the pinned ledger, capturing its
 * command help and rendering the three groups share the same row parser and
 * pinned-version check, so the flow stays in one function.
 *
 * @param {string} targetRepoRoot - Cutwright repository root.
 * @returns {Promise<{version: string, markdown: string}>} Pinned version and page.
 */
async function renderHyperframesFeatures(targetRepoRoot) {
  const requireFromRender = createRequire(
    join(targetRepoRoot, 'packages', 'render', 'package.json'),
  );
  const hyperframesPackagePath = requireFromRender.resolve('hyperframes/package.json');
  const hyperframesPackage = JSON.parse(readFileSync(hyperframesPackagePath, 'utf8'));
  const version = String(hyperframesPackage.version);
  const hyperframesBin = join(dirname(hyperframesPackagePath), 'bin', 'hyperframes.mjs');
  const parityPath = join(targetRepoRoot, 'plan', 'parity.md');
  const parityText = readFileSync(parityPath, 'utf8');
  if (!parityText.includes(version)) {
    throw new Error(`plan/parity.md does not name pinned HyperFrames ${version}`);
  }
  const start = parityText.indexOf('## HyperFrames');
  const end = parityText.indexOf("## The old Studio repo's tools");
  const section = parityText.slice(start, end === -1 ? undefined : end);
  const env = {
    ...process.env,
    HYPERFRAMES_NO_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
    HYPERFRAMES_NO_UPDATE_CHECK: '1',
  };
  const { stdout: topHelp } = await execFileAsync(process.execPath, [hyperframesBin, '--help'], {
    env,
    timeout: 120_000,
  });
  const topCommands = new Set();
  for (const line of topHelp.split(/\r?\n/u)) {
    const match = /^ {2,}([A-Za-z0-9][A-Za-z0-9_-]*)(?:\s|$)/u.exec(line);
    if (match?.[1] !== undefined) {
      topCommands.add(match[1]);
    }
  }
  const groups = { through: [], blocks: [], off: [] };
  let subsection = '';
  const commands = new Set();
  for (const line of section.split('\n')) {
    if (line.startsWith('### ')) {
      subsection = line.slice(4).trim();
      continue;
    }
    if (!line.startsWith('|')) {
      continue;
    }
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (
      cells.length < 2 ||
      /^-+$/u.test(cells[0] ?? '') ||
      cells[0] === 'Capability' ||
      cells[0] === 'Command'
    ) {
      continue;
    }
    const capability = cells[0] ?? '';
    const home = cells[1] ?? '';
    const suite = cells[2] ?? '';
    const firstCellNoParens = capability.replace(/\([^)]*\)/gu, '');
    const rowCommands = [];
    for (const token of firstCellNoParens.matchAll(/`([A-Za-z0-9][A-Za-z0-9_-]*)(?:\s[^`]*)?`/gu)) {
      const name = token[1];
      if (name !== undefined && topCommands.has(name)) {
        rowCommands.push(name);
        commands.add(name);
      }
    }
    const entry = { capability, home, suite, commands: rowCommands };
    if (subsection.includes('Off in Cutwright')) {
      groups.off.push(entry);
    } else if (
      /^In blocks/u.test(home) ||
      home.includes('Inside a block') ||
      /^`cutwright-blocks`/u.test(home) ||
      /^Optional for block authors/u.test(home)
    ) {
      groups.blocks.push(entry);
    } else if (/^(Not |Deprecated aliases)/u.test(home) || home.includes('not used')) {
      groups.off.push(entry);
    } else {
      groups.through.push(entry);
    }
  }

  const commandList = [...commands].sort();
  const helpByCommand = new Map();
  // Bounded parallel help calls keep generation quick without spawning all
  // commands at once on the shared machine (constitution C9).
  const concurrency = 8;
  for (let index = 0; index < commandList.length; index += concurrency) {
    const batch = commandList.slice(index, index + concurrency);
    const results = await Promise.all(
      batch.map(async (command) => {
        const { stdout } = await execFileAsync(
          process.execPath,
          [hyperframesBin, command, '--help'],
          { env, timeout: 120_000 },
        );
        return [command, parseHyperframesHelp(stdout)];
      }),
    );
    for (const [command, parsed] of results) {
      helpByCommand.set(command, parsed);
    }
  }

  const lines = [
    `# HyperFrames features (pinned ${version})`,
    '',
    `Generated by \`node scripts/skills/gen-references.mjs\` from \`plan/parity.md\` and the pinned HyperFrames ${version} CLI help. Edit the parity ledger or update the pin with its ADR, then regenerate.`,
    '',
    '## Through Cutwright',
    '',
  ];
  const renderEntries = (entries, homeLabel) => {
    for (const entry of entries) {
      lines.push(`### ${entry.capability}`, '');
      lines.push(`- ${homeLabel}: ${entry.home}`);
      if (entry.suite !== '') {
        lines.push(`- Suite: ${entry.suite}`);
      }
      if (entry.commands.length === 0) {
        lines.push('- Flags: none (engine capability, not a CLI command)');
        lines.push('');
        continue;
      }
      lines.push('- Flags:');
      for (const command of entry.commands) {
        const parsed = helpByCommand.get(command);
        if (parsed === undefined) {
          throw new Error(`no help captured for HyperFrames command ${command}`);
        }
        lines.push(`  - \`${command}\`: ${parsed.purpose}`);
        for (const flag of parsed.flags) {
          lines.push(
            `    - \`${flag.spec}\`: ${flag.description === '' ? '(no description)' : flag.description}`,
          );
        }
      }
      lines.push('');
    }
  };
  renderEntries(groups.through, 'Cutwright home');
  lines.push('## In blocks', '');
  renderEntries(groups.blocks, 'Cutwright home');
  lines.push('## Off', '');
  renderEntries(groups.off, 'Why off');
  return { version, markdown: lines.join('\n') };
}

/**
 * Renders every generated skill reference and the index from the live sources.
 *
 * @param {string} targetRepoRoot - Cutwright repository root.
 * @returns {Promise<Record<string, string>>} Page text keyed by repo-relative path.
 */
export async function renderGeneratedFiles(targetRepoRoot) {
  const pages = {};
  const live = await collectTsSources(targetRepoRoot);
  const editSchema = JSON.parse(
    readFileSync(join(targetRepoRoot, 'schemas', 'edit.schema.json'), 'utf8'),
  );
  const cuesSchema = JSON.parse(
    readFileSync(join(targetRepoRoot, 'schemas', 'cues.schema.json'), 'utf8'),
  );
  const presetSchema = JSON.parse(
    readFileSync(join(targetRepoRoot, 'schemas', 'preset.schema.json'), 'utf8'),
  );
  pages[REFERENCE_PATHS.spec] = renderSchemaKeysPage('Edit spec keys', [
    { file: 'schemas/edit.schema.json', schema: editSchema },
    { file: 'schemas/cues.schema.json', schema: cuesSchema },
    {
      file: 'packages/schema/src/script.ts (ScriptFileSchema)',
      schema: live.scriptSchema,
    },
  ]);
  pages[REFERENCE_PATHS.preset] = renderSchemaKeysPage('Preset keys', [
    { file: 'schemas/preset.schema.json', schema: presetSchema },
  ]);

  const registryPath = join(targetRepoRoot, 'packages', 'core', 'src', 'findings', 'registry.ts');
  const { findings } = parseRegistrySource(readFileSync(registryPath, 'utf8'));
  pages[REFERENCE_PATHS.findings] = renderFindingsReference(findings);

  pages[REFERENCE_PATHS.cli] = renderCliReference(live.commands, live.globalFlags);
  pages[REFERENCE_PATHS.mcp] = renderMcpReference(live.mcpTools);
  pages[REFERENCE_PATHS.blocks] = renderBlockCatalogue(live.blocks);
  const hyperframes = await renderHyperframesFeatures(targetRepoRoot);
  pages[REFERENCE_PATHS.hyperframes] = hyperframes.markdown;
  pages[INDEX_PATH] = renderSkillIndex(join(targetRepoRoot, 'skills'));
  return pages;
}

/**
 * Collects generated reference files currently in the tree.
 *
 * @param {string} targetRepoRoot - Cutwright repository root.
 * @returns {string[]} Repo-relative paths.
 */
export function listGeneratedFiles(targetRepoRoot) {
  const files = [];
  const skillsDir = join(targetRepoRoot, 'skills');
  if (!existsSync(skillsDir)) {
    return files;
  }
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const generatedDir = join(skillsDir, entry.name, 'references', 'generated');
    if (!existsSync(generatedDir)) {
      continue;
    }
    const walk = (directory) => {
      for (const child of readdirSync(directory, { withFileTypes: true })) {
        const childPath = join(directory, child.name);
        if (child.isDirectory()) {
          walk(childPath);
        } else if (child.isFile()) {
          files.push(relative(targetRepoRoot, childPath).split(sep).join('/'));
        }
      }
    };
    walk(generatedDir);
  }
  if (existsSync(join(targetRepoRoot, INDEX_PATH))) {
    files.push(INDEX_PATH);
  }
  return files.sort();
}

/**
 * Rewrites every generated reference and the index, removing stale generated
 * reference files and empty generated folders.
 *
 * @param {string} targetRepoRoot - Cutwright repository root.
 * @returns {Promise<string[]>} Written repo-relative paths.
 */
export async function writeGeneratedFiles(targetRepoRoot) {
  const expected = await renderGeneratedFiles(targetRepoRoot);
  for (const stalePath of listGeneratedFiles(targetRepoRoot)) {
    if (expected[stalePath] === undefined) {
      rmSync(join(targetRepoRoot, stalePath), { force: true });
    }
  }
  for (const [relativePath, content] of Object.entries(expected)) {
    const absolutePath = join(targetRepoRoot, relativePath);
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content, 'utf8');
  }
  return Object.keys(expected).sort();
}

/**
 * CLI entry point: writes the generated references or reports a failure.
 *
 * @returns {Promise<void>}
 */
async function main() {
  try {
    const written = await writeGeneratedFiles(repoRoot);
    console.log(`generated ${String(written.length)} skill reference files`);
  } catch (error) {
    console.error(
      `skill references generation failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  await main();
}
