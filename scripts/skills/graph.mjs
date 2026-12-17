#!/usr/bin/env node
/**
 * Skill pack link graph check (task P11.20, `plan/skills.md`).
 *
 * Every skill lives in `skills/<name>/SKILL.md`. The graph check fails on a
 * broken local link, an orphan skill not reachable from `cutwright`, two skills
 * claiming the same name or description job, or frontmatter without a matching
 * name and Cutwright version range. Skills the pack plan still lists as planned
 * (`plan/skills.md`) may be linked before their task creates them, so a
 * dependency can point at a later skill without a false broken link.
 *
 * Usage: node scripts/skills/graph.mjs [--skills <dir>]
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root, derived from this script's location (`scripts/skills/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Parses one skill file's YAML frontmatter. Frontmatter here is a flat map of
 * scalar strings, so a small line parser avoids a YAML dependency and keeps
 * the output deterministic.
 *
 * @param {string} markdown - Full skill or reference document text.
 * @returns {{data: Record<string, string>, body: string}} Parsed frontmatter and body.
 */
export function parseFrontmatter(markdown) {
  const lines = markdown.split(/\r?\n/u);
  if (lines[0] !== '---') {
    throw new Error('missing opening frontmatter delimiter');
  }
  const closingIndex = lines.indexOf('---', 1);
  if (closingIndex === -1) {
    throw new Error('missing closing frontmatter delimiter');
  }
  const data = {};
  for (const line of lines.slice(1, closingIndex)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) {
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/u.exec(line);
    if (match === null) {
      throw new Error(`malformed frontmatter line: ${line}`);
    }
    const key = match[1] ?? '';
    let value = (match[2] ?? '').trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    data[key] = value;
  }
  return { data, body: lines.slice(closingIndex + 1).join('\n') };
}

/**
 * Reads skill names the pack plan lists in its `## The pack` table. These are
 * the future skills a current skill may link to before their task lands.
 *
 * @param {string} skillsDir - Repository `skills` folder.
 * @returns {string[]} Planned skill names sorted alphabetically.
 */
function readPlannedSkills(skillsDir) {
  const skillsPlanPath = resolve(skillsDir, '..', 'plan', 'skills.md');
  if (!existsSync(skillsPlanPath)) {
    return [];
  }
  const text = readFileSync(skillsPlanPath, 'utf8');
  const names = new Set();
  const start = text.indexOf('## The pack');
  const end = text.indexOf('## ', Math.max(0, start + 1));
  const section = start === -1 ? '' : text.slice(start, end === -1 ? undefined : end);
  for (const line of section.split('\n')) {
    if (!line.startsWith('|')) {
      continue;
    }
    const cells = line.split('|').map((cell) => cell.trim());
    const skillCell = cells[2] ?? '';
    for (const token of skillCell.matchAll(/`([a-z0-9-]+)`/gu)) {
      if (token[1] !== undefined) {
        names.add(token[1]);
      }
    }
  }
  return [...names].sort();
}

/**
 * Collects every Markdown file under one skill folder in stable order.
 *
 * @param {string} directory - Skill folder to walk.
 * @returns {string[]} Absolute Markdown file paths.
 */
function collectMarkdownFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectMarkdownFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

/**
 * Extracts local Markdown link targets and backticked Markdown path mentions
 * from one document. External URLs and placeholder paths such as
 * `docs/findings/<code>.md` are data, not links to resolve.
 *
 * @param {string} markdown - Document text.
 * @returns {string[]} Candidate local targets in source order.
 */
function extractLinkTargets(markdown) {
  const targets = [];
  const seen = new Set();
  const add = (raw) => {
    const target = raw.trim().replace(/#.*$/u, '');
    if (target === '' || target.startsWith('http:') || target.startsWith('https:')) {
      return;
    }
    if (/[<>{}]/u.test(target) || target.startsWith('mailto:')) {
      return;
    }
    if (!target.endsWith('.md')) {
      return;
    }
    if (!seen.has(target)) {
      seen.add(target);
      targets.push(target);
    }
  };
  for (const match of markdown.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/gu)) {
    add(match[1] ?? '');
  }
  for (const match of markdown.matchAll(/`([^`\n]+)`/gu)) {
    const token = (match[1] ?? '').trim();
    // Only skill-pack paths are links here. Backticked repo docs
    // (`plan/…`, `docs/…`) and station bundle files (`.bundle/…`) are
    // context paths, not files in the installed skill tree.
    if (token.endsWith('SKILL.md') || /(?:^|\/)references\/[A-Za-z0-9._/-]+\.md$/u.test(token)) {
      add(token);
    }
  }
  return targets;
}

/**
 * Resolves one link target relative to the source file, then falls back to
 * the owning skill root because reference files sometimes write a path the
 * way the SKILL.md author did (`../cutwright-blocks/SKILL.md`).
 *
 * @param {string} sourceFile - File holding the link.
 * @param {string} skillRoot - Owning skill folder.
 * @param {string} target - Relative link target.
 * @returns {string} Candidate absolute path when a fallback was needed.
 */
function resolveLinkTarget(sourceFile, skillRoot, target) {
  const fromFile = resolve(dirname(sourceFile), target);
  if (existsSync(fromFile)) {
    return fromFile;
  }
  const fromSkillRoot = resolve(skillRoot, target);
  if (existsSync(fromSkillRoot)) {
    return fromSkillRoot;
  }
  return fromFile;
}

/**
 * Finds which skill owns one resolved absolute file path.
 *
 * @param {Map<string, {directory: string}>} skills - Skills by name.
 * @param {string} filePath - Absolute path to locate.
 * @returns {string | undefined} Owning skill name, when any.
 */
function ownerSkillOf(skills, filePath) {
  const resolvedPath = resolve(filePath);
  for (const [name, skill] of skills) {
    const prefix = `${resolve(skill.directory)}${sep}`;
    if (resolvedPath === resolve(skill.directory) || resolvedPath.startsWith(prefix)) {
      return name;
    }
  }
  return undefined;
}

/**
 * Tests whether one link target names a skill the pack plan still lists as
 * planned, so a planned `../cutwright-blocks/SKILL.md` is allowed.
 *
 * @param {string} target - Link target.
 * @param {ReadonlySet<string>} plannedSkills - Planned skill names.
 * @returns {boolean} True when the target is a planned SKILL.md.
 */
function isPlannedSkillLink(target, plannedSkills) {
  const parts = target.split('/').filter((part) => part !== '' && part !== '.' && part !== '..');
  if (parts.at(-1) !== 'SKILL.md' || parts.length < 2) {
    return false;
  }
  return plannedSkills.has(parts.at(-2) ?? '');
}

/**
 * Normalises free text into a job key so two skills with the same
 * description are caught as claiming one job.
 *
 * @param {string} text - Description or job text.
 * @returns {string} Lowercase collapsed key.
 */
function jobKey(text) {
  return text.toLowerCase().replace(/\s+/gu, ' ').trim();
}

/**
 * Collects skills and validates the link graph.
 *
 * Size reason (quality section 1): frontmatter validation, job uniqueness,
 * link resolution and reachability walk the same collected skill map, so the
 * checks stay together and report one deterministic problem list.
 *
 * @param {string} skillsDir - Repository `skills` folder.
 * @param {{plannedSkills?: readonly string[]}} [options] - Planned skill names override.
 * @returns {{
 *   ok: boolean,
 *   problems: string[],
 *   skills: {name: string, description: string, versionRange: string, directory: string}[],
 *   reachable: string[],
 * }} Graph check result.
 */
export function checkGraph(skillsDir, options = {}) {
  const problems = [];
  const plannedList = options.plannedSkills ?? readPlannedSkills(skillsDir);
  const plannedSkills = new Set(plannedList);
  const skillDirectories = readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(skillsDir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();

  const skills = [];
  const byName = new Map();
  const jobOwners = new Map();
  for (const folderName of skillDirectories) {
    const directory = join(skillsDir, folderName);
    const skillFile = join(directory, 'SKILL.md');
    let parsed;
    try {
      parsed = parseFrontmatter(readFileSync(skillFile, 'utf8'));
    } catch (error) {
      problems.push(`invalid frontmatter in ${relative(skillsDir, skillFile)}: ${error.message}`);
      continue;
    }
    const declaredName = parsed.data.name ?? '';
    if (declaredName !== folderName) {
      problems.push(
        `frontmatter name '${declaredName}' does not match folder '${folderName}' in ${relative(skillsDir, skillFile)}`,
      );
    }
    const description = (parsed.data.description ?? '').trim();
    if (description === '') {
      problems.push(`skill ${folderName} has no description`);
    }
    const versionRange = parsed.data['cutwright-version'] ?? parsed.data.version ?? '';
    if (versionRange.trim() === '') {
      problems.push(
        `skill ${folderName} has no Cutwright version range (cutwright-version in frontmatter)`,
      );
    }
    if (byName.has(folderName)) {
      problems.push(`two skills claim the same name: ${folderName}`);
    }
    const job = parsed.data.job ?? description;
    const key = jobKey(job);
    if (key !== '') {
      const existingOwner = jobOwners.get(key);
      if (existingOwner !== undefined) {
        problems.push(
          `two skills claim the same job: ${existingOwner} and ${folderName} (${JSON.stringify(job.trim())})`,
        );
      } else {
        jobOwners.set(key, folderName);
      }
    }
    const entry = { name: folderName, description, versionRange, directory };
    skills.push(entry);
    byName.set(folderName, entry);
  }

  if (!byName.has('cutwright')) {
    problems.push('the entry skill cutwright is missing');
  }

  const edges = new Map(skills.map((skill) => [skill.name, new Set()]));
  for (const skill of skills) {
    for (const filePath of collectMarkdownFiles(skill.directory)) {
      const markdown = readFileSync(filePath, 'utf8');
      const displayFile = relative(skillsDir, filePath).split(sep).join('/');
      for (const target of extractLinkTargets(markdown)) {
        const resolvedTarget = resolveLinkTarget(filePath, skill.directory, target);
        if (!existsSync(resolvedTarget)) {
          if (isPlannedSkillLink(target, plannedSkills)) {
            continue;
          }
          problems.push(`broken link in ${displayFile}: ${target}`);
          continue;
        }
        const targetSkill = ownerSkillOf(byName, resolvedTarget);
        if (targetSkill !== undefined && targetSkill !== skill.name) {
          edges.get(skill.name)?.add(targetSkill);
        }
      }
      // A skill name written in prose is a routing edge too: skills rarely
      // repeat the full path in Next/Related tables.
      for (const other of skills) {
        if (other.name === skill.name) {
          continue;
        }
        const escaped = other.name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        if (new RegExp(`(^|[^A-Za-z0-9_-])${escaped}([^A-Za-z0-9_-]|$)`, 'u').test(markdown)) {
          edges.get(skill.name)?.add(other.name);
        }
      }
    }
  }

  const reachable = [];
  if (byName.has('cutwright')) {
    const queue = ['cutwright'];
    const visited = new Set(queue);
    while (queue.length > 0) {
      const current = queue.shift();
      reachable.push(current);
      for (const next of edges.get(current) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    for (const skill of skills) {
      if (!visited.has(skill.name)) {
        problems.push(`orphan skill not reachable from cutwright: ${skill.name}`);
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    skills: skills.map(({ name, description, versionRange, directory }) => ({
      name,
      description,
      versionRange,
      directory,
    })),
    reachable: reachable.sort(),
  };
}

/**
 * Renders the generated `skills/INDEX.md` graph and catalogue.
 *
 * @param {string} skillsDir - Repository `skills` folder.
 * @param {{plannedSkills?: readonly string[]}} [options] - Planned skill names override.
 * @returns {string} Markdown index ending with a newline.
 */
export function renderSkillIndex(skillsDir, options = {}) {
  const result = checkGraph(skillsDir, options);
  const lines = [
    '# Cutwright skill pack index',
    '',
    'Generated by `node scripts/skills/gen-references.mjs` from the skill frontmatter and links. Edit skills, not this page.',
    '',
    `Skills: ${String(result.skills.length)}. Reachable from \`cutwright\`: ${String(result.reachable.length)}.`,
    '',
    '## Skills',
    '',
  ];
  for (const skill of result.skills) {
    lines.push(
      `- [${skill.name}](${skill.name}/SKILL.md) (${skill.versionRange}): ${skill.description}`,
    );
  }
  lines.push(
    '',
    '## Reachable from cutwright',
    '',
    result.reachable.map((name) => `\`${name}\``).join(', '),
    '',
  );
  return lines.join('\n');
}

/**
 * CLI entry point: validates the committed pack and prints every problem.
 *
 * @returns {void}
 */
function main() {
  const args = process.argv.slice(2);
  let skillsDir = join(repoRoot, 'skills');
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--skills') {
      const value = args[index + 1];
      if (value === undefined) {
        console.error('graph: --skills needs a folder');
        process.exitCode = 1;
        return;
      }
      skillsDir = resolve(value);
      index += 1;
    } else {
      console.error(`graph: unknown argument ${args[index] ?? ''}`);
      process.exitCode = 1;
      return;
    }
  }
  const result = checkGraph(skillsDir);
  if (!result.ok) {
    console.error(`skill graph: ${String(result.problems.length)} problem(s):`);
    for (const problem of result.problems) {
      console.error(`- ${problem}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    `skill graph: ${String(result.skills.length)} skills, all reachable from cutwright (${basename(skillsDir)})`,
  );
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  main();
}
