/**
 * Glossary check for task P7.07 (quality section 2 rule 8).
 *
 * The checker scans user-visible text for banned synonyms and reports
 * `file:line:column banned -> use canonical`. It scans:
 *   - `docs/**\/*.md` except `docs/adr/` historical decision records
 *     (fenced code blocks and inline code spans are ignored);
 *   - string and template literals under every `packages/<pkg>/src/**`
 *     TypeScript file: CLI text, finding messages and hints, schema
 *     descriptions, and other user-visible strings;
 *   - technical identifiers, markup and interchange format names are
 *     exempt (bare tokens, file paths, reason codes, HTML class names,
 *     the FCPXML `clip` element and the EDL `FROM CLIP NAME` keyword).
 *
 * The exported `scanGlossaryText` is pure so tests can verify banned words,
 * canonical words and technical compounds without touching the repository.
 * The checker stays one module longer than the usual 300-line guide so CI,
 * the CLI and the tests can load a single dependency-free script with no
 * build step. Run as `node scripts/check-glossary.mjs`; exits 0 on pass, 1
 * on findings.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

/** Banned synonym patterns and the canonical glossary word for each. */
const BANNED_SYNONYMS = [
  { pattern: /\bclips?\b/gi, canonical: 'segment' },
  { pattern: /\bscenes?\b/gi, canonical: 'cue' },
];

/**
 * Tests whether a matched word is part of an allowed technical compound
 * (cut detection says scene-change or --scene-threshold, never a cue), or
 * is an interchange format keyword the output file must keep byte for
 * byte (a CMX 3600 EDL line starts `* FROM CLIP NAME:`).
 *
 * @param {string} text - Text being scanned.
 * @param {number} matchIndex - Start index of the match in `text`.
 * @param {string} matchedWord - Matched word text.
 * @returns {boolean} True when the occurrence is an allowed compound.
 */
function isAllowedCompound(text, matchIndex, matchedWord) {
  if (/^scenes?$/i.test(matchedWord)) {
    const after = text.slice(matchIndex + matchedWord.length);
    if (/^-(?:change|threshold)\b/i.test(after)) {
      return true;
    }
  }
  if (matchedWord === 'CLIP') {
    const before = text.slice(0, matchIndex);
    const after = text.slice(matchIndex + matchedWord.length);
    return /\bFROM\s*$/.test(before) && /^\s+NAME:/.test(after);
  }
  return false;
}

/**
 * Tests whether a matched word sits inside an HTML/JSX tag or an element
 * attribute value such as `<div class="clip">`. Generated HyperFrames markup
 * carries the technical class name `clip`, so that occurrence is not the
 * banned synonym for a segment; prose beside the markup is still scanned.
 *
 * @param {string} text - Literal text being scanned.
 * @param {number} matchIndex - Start index of the match in `text`.
 * @param {number} matchLength - Length of the matched word.
 * @returns {boolean} True when the match sits inside markup.
 */
function isMarkupOccurrence(text, matchIndex, matchLength) {
  // An element name sits right after `<` or `</`. Template literals split
  // a tag at every interpolation, so the opening `<clip offset="...">` of
  // an FCPXML element arrives as a fragment with no closing bracket; the
  // element name is still a format name, never prose.
  if (text[matchIndex - 1] === '<') {
    return true;
  }
  if (matchIndex >= 2 && text.slice(matchIndex - 2, matchIndex) === '</') {
    return true;
  }
  const markupPatterns = [/<[^>]*>/g, /[A-Za-z][\w-]*\s*=\s*["'][^"']*["']/g];
  for (const pattern of markupPatterns) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (matchIndex >= start && matchIndex + matchLength <= end) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Tests whether a matched word belongs to a path or file name embedded in
 * prose, such as `broll/clip.mp4`, `clips.json` or `/clips/`. Those are
 * technical identifiers, not user-visible words for a segment.
 *
 * @param {string} text - Text being scanned.
 * @param {number} matchIndex - Start index of the match in `text`.
 * @param {string} matchedWord - Matched word text.
 * @returns {boolean} True when the match sits inside a path or file name.
 */
function isTechnicalPathOrFile(text, matchIndex, matchedWord) {
  const tokenChar = /[A-Za-z0-9_./\\-]/;
  let start = matchIndex;
  while (start > 0 && tokenChar.test(text[start - 1])) {
    start -= 1;
  }
  let end = matchIndex + matchedWord.length;
  while (end < text.length && tokenChar.test(text[end])) {
    end += 1;
  }
  const token = text.slice(start, end);
  if (token.includes('/') || token.includes('\\')) {
    return true;
  }
  return /\.[A-Za-z0-9]{1,5}$/.test(token);
}

/**
 * Finds banned synonyms in one text, returning match offsets and words.
 *
 * @param {string} text - Text to scan.
 * @returns {{index: number, banned: string, canonical: string}[]} Matches in text order.
 */
function findBannedMatches(text) {
  const matches = [];
  for (const rule of BANNED_SYNONYMS) {
    rule.pattern.lastIndex = 0;
    for (const match of text.matchAll(rule.pattern)) {
      const banned = match[0];
      const index = match.index ?? 0;
      if (
        isAllowedCompound(text, index, banned) ||
        isTechnicalPathOrFile(text, index, banned) ||
        isMarkupOccurrence(text, index, banned.length)
      ) {
        continue;
      }
      matches.push({ index, banned, canonical: rule.canonical });
    }
  }
  return matches.sort((left, right) => left.index - right.index);
}

/**
 * Converts one character offset in text to a 1-based line and column.
 *
 * @param {string} text - Text the offset belongs to.
 * @param {number} offset - 0-based character offset.
 * @returns {{line: number, column: number}} 1-based position.
 */
function positionAt(text, offset) {
  let line = 1;
  let column = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text[index] === '\n') {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

/**
 * Scans one plain text for banned glossary synonyms.
 *
 * @param {string} text - Text to scan.
 * @param {string} filePath - Path reported on each finding.
 * @returns {{filePath: string, lineNumber: number, column: number, banned: string, canonical: string}[]} Findings in text order.
 */
export function scanGlossaryText(text, filePath) {
  const safeText = typeof text === 'string' ? text : '';
  const safeFilePath = typeof filePath === 'string' ? filePath : '';
  return findBannedMatches(safeText).map((match) => {
    const position = positionAt(safeText, match.index);
    return {
      filePath: safeFilePath,
      lineNumber: position.line,
      column: position.column,
      banned: match.banned,
      canonical: match.canonical,
    };
  });
}

/**
 * Replaces fenced code blocks and inline code spans with spaces while
 * keeping every newline and character offset, so markdown examples and
 * flag names are not treated as prose.
 *
 * @param {string} text - Markdown text to mask.
 * @returns {string} Same-length text with code masked.
 */
function maskMarkdownCode(text) {
  const lines = text.split('\n');
  let inFence = false;
  return lines
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return ' '.repeat(line.length);
      }
      if (inFence) {
        return ' '.repeat(line.length);
      }
      return line.replace(/`[^`]*`/g, (span) => ' '.repeat(span.length));
    })
    .join('\n');
}

/**
 * Tests whether a string literal is a bare path or flag token rather than
 * user-visible prose (for example the internal folder name `clips`).
 *
 * @param {string} value - Literal text without quotes.
 * @returns {boolean} True when the literal is one bare token.
 */
function isBareToken(value) {
  return /^[A-Za-z0-9_./-]+$/.test(value);
}

/**
 * Extracts user-visible string literal text and its source offset from a
 * TypeScript file.
 *
 * @param {string} filePath - File path for parsing errors.
 * @param {string} text - TypeScript source text.
 * @returns {{text: string, start: number}[]} Literal text with its source start offset.
 */
function typescriptTextParts(filePath, text) {
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const parts = [];
  /**
   * Visits one AST node and its children, collecting string and template parts.
   *
   * @param {object} node - TypeScript AST node.
   */
  const visit = (node) => {
    if (ts.isStringLiteral(node)) {
      const rawStart = node.getStart(sourceFile);
      const rawEnd = node.getEnd();
      if (!isBareToken(node.text)) {
        parts.push({
          text: text.slice(rawStart + 1, Math.max(rawStart + 1, rawEnd - 1)),
          start: rawStart + 1,
        });
      }
    } else if (
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      let prefixLength = 0;
      let suffixLength = 0;
      if (ts.isNoSubstitutionTemplateLiteral(node)) {
        prefixLength = 1;
        suffixLength = 1;
      } else if (ts.isTemplateHead(node)) {
        prefixLength = 1;
        suffixLength = 2;
      } else if (ts.isTemplateMiddle(node)) {
        prefixLength = 1;
        suffixLength = 2;
      } else if (ts.isTemplateTail(node)) {
        prefixLength = 1;
        suffixLength = 1;
      }
      if (prefixLength > 0) {
        const rawStart = node.getStart(sourceFile);
        const rawEnd = node.getEnd();
        const contentStart = rawStart + prefixLength;
        const contentEnd = Math.max(contentStart, rawEnd - suffixLength);
        const rawText = text.slice(contentStart, contentEnd);
        if (!isBareToken(rawText)) {
          parts.push({ text: rawText, start: contentStart });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return parts;
}

/**
 * Scans an extracted part's text and maps matches back to file positions.
 *
 * @param {string} filePath - Path reported on each finding.
 * @param {string} fullText - Full source file text for position mapping.
 * @param {{text: string, start: number}} part - Extracted literal part.
 * @returns {{filePath: string, lineNumber: number, column: number, banned: string, canonical: string}[]} Findings.
 */
function scanExtractedPart(filePath, fullText, part) {
  return findBannedMatches(part.text).map((match) => {
    const position = positionAt(fullText, part.start + match.index);
    return {
      filePath,
      lineNumber: position.line,
      column: position.column,
      banned: match.banned,
      canonical: match.canonical,
    };
  });
}

/**
 * Lists files below a folder, sorted, matching a suffix.
 *
 * @param {string} directory - Folder to walk.
 * @param {string} suffix - File suffix to collect.
 * @returns {string[]} Sorted absolute paths.
 */
function collectFiles(directory, suffix) {
  const files = [];
  /**
   * Recursively walks one folder.
   *
   * @param {string} current - Folder to read.
   */
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        files.push(entryPath);
      }
    }
  };
  walk(directory);
  return files.sort();
}

/**
 * Scans the repository's docs and package TypeScript text for banned
 * synonyms.
 *
 * @param {string} repoRoot - Cutroom checkout root.
 * @returns {{filePath: string, lineNumber: number, column: number, banned: string, canonical: string}[]} Findings sorted by file, line and column.
 */
export function scanGlossaryRepository(repoRoot) {
  const findings = [];
  const docsDirectory = join(repoRoot, 'docs');
  for (const filePath of collectFiles(docsDirectory, '.md')) {
    const relativePath = relative(repoRoot, filePath).split('\\').join('/');
    if (relativePath.startsWith('docs/adr/')) {
      continue;
    }
    const text = readFileSync(filePath, 'utf8');
    findings.push(...scanGlossaryText(maskMarkdownCode(text), relativePath));
  }
  const packagesDirectory = join(repoRoot, 'packages');
  let packageEntries = [];
  try {
    packageEntries = readdirSync(packagesDirectory, { withFileTypes: true });
  } catch {
    // A repository without package sources still runs the docs check.
    packageEntries = [];
  }
  for (const entry of packageEntries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const sourceDirectory = join(packagesDirectory, entry.name, 'src');
    for (const filePath of collectFiles(sourceDirectory, '.ts')) {
      const relativePath = relative(repoRoot, filePath).split('\\').join('/');
      const text = readFileSync(filePath, 'utf8');
      for (const part of typescriptTextParts(filePath, text)) {
        findings.push(...scanExtractedPart(relativePath, text, part));
      }
    }
  }
  return findings.sort((left, right) => {
    if (left.filePath !== right.filePath) {
      return left.filePath < right.filePath ? -1 : 1;
    }
    if (left.lineNumber !== right.lineNumber) {
      return left.lineNumber - right.lineNumber;
    }
    return left.column - right.column;
  });
}

/**
 * CLI entry point: scans the repository and prints one line per finding,
 * exiting 1 when any banned synonym is used.
 *
 * @returns {void}
 */
function main() {
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const findings = scanGlossaryRepository(repoRoot);
  if (findings.length === 0) {
    console.log('glossary check passed');
    return;
  }
  for (const item of findings) {
    console.error(
      `${item.filePath}:${String(item.lineNumber)}:${String(item.column)} '${item.banned}' -> use '${item.canonical}'`,
    );
  }
  console.error(`glossary check failed: ${String(findings.length)} finding(s)`);
  process.exitCode = 1;
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  main();
}
