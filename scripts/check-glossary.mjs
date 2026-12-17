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
 *   - string literals under every `py/tools/<tool>/src/**\/*.py` Python
 *     file, except module, class, function and attribute docstrings:
 *     finding messages and hints, CLI help, logs and error text;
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
    const before = text.slice(0, matchIndex);
    const after = text.slice(matchIndex + matchedWord.length);
    if (/^-(?:change|threshold)\b/i.test(after)) {
      return true;
    }
    // ffmpeg's scene score in a filter expression, such as
    // `select='gt(scene,0.3)'`, is a filter argument, not a cue.
    if (/\bgt\($/.test(before) && /^[,)]/.test(after)) {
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
 * Tests whether a character can continue a Python identifier.
 *
 * @param {string | undefined} character - One source character.
 * @returns {boolean} True for ASCII letters, digits and underscore.
 */
function isPythonIdentifierChar(character) {
  return character !== undefined && /[A-Za-z0-9_]/.test(character);
}

/**
 * Recognizes a Python string literal start, including raw, byte and
 * f-string prefixes, at one source offset.
 *
 * @param {string} text - Python source text.
 * @param {number} index - Source offset to test.
 * @returns {{prefix: string, quote: string, contentStart: number} | null} Literal start, or null.
 */
function matchPythonStringStart(text, index) {
  const first = text[index];
  if (first === '"' || first === "'") {
    const quote = text.startsWith(first.repeat(3), index) ? first.repeat(3) : first;
    return { prefix: '', quote, contentStart: index + quote.length };
  }
  if (!/[rRbBuUfF]/.test(first) || isPythonIdentifierChar(text[index - 1])) {
    return null;
  }
  let prefixLength = 1;
  if (/[rRbBuUfF]/.test(text[index + 1] ?? '')) {
    prefixLength = 2;
  }
  const quoteIndex = index + prefixLength;
  const quoteChar = text[quoteIndex];
  if (quoteChar !== '"' && quoteChar !== "'") {
    return null;
  }
  const quote = text.startsWith(quoteChar.repeat(3), quoteIndex) ? quoteChar.repeat(3) : quoteChar;
  return {
    prefix: text.slice(index, quoteIndex),
    quote,
    contentStart: quoteIndex + quote.length,
  };
}

/**
 * Skips one `{...}` interpolation inside an f-string, including nested
 * braces and quoted strings, so expression names are never scanned as
 * user-visible text.
 *
 * @param {string} text - Python source text.
 * @param {number} start - Offset just after the opening brace.
 * @returns {number} Offset just after the matching closing brace.
 */
function skipPythonFStringExpression(text, start) {
  let pos = start;
  let depth = 1;
  while (pos < text.length) {
    const character = text[pos];
    if (character === '"' || character === "'") {
      const quote = text.startsWith(character.repeat(3), pos) ? character.repeat(3) : character;
      pos += quote.length;
      while (pos < text.length) {
        if (text[pos] === '\\') {
          pos += 2;
        } else if (text.startsWith(quote, pos)) {
          pos += quote.length;
          break;
        } else {
          pos += 1;
        }
      }
      continue;
    }
    if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        return pos + 1;
      }
    }
    pos += 1;
  }
  return pos;
}

/**
 * Reads one Python string literal and returns its user-visible text
 * parts with their source offsets. F-string interpolations are split
 * out because their expression text is code, not visible copy.
 *
 * @param {string} text - Python source text.
 * @param {number} contentStart - Offset just after the opening quote.
 * @param {string} quote - Opening quote sequence, single or triple.
 * @param {boolean} isFString - Whether the literal is an f-string.
 * @returns {{parts: {text: string, start: number}[], end: number}} Text parts and offset after the closing quote.
 */
function readPythonString(text, contentStart, quote, isFString) {
  const parts = [];
  let pos = contentStart;
  let segmentStart = contentStart;
  const isTriple = quote.length === 3;
  while (pos < text.length) {
    if (text[pos] === '\\') {
      pos += 2;
      continue;
    }
    const closed = isTriple ? text.startsWith(quote, pos) : text[pos] === quote;
    if (closed) {
      if (pos > segmentStart) {
        parts.push({ text: text.slice(segmentStart, pos), start: segmentStart });
      }
      return { parts, end: pos + quote.length };
    }
    if (isFString && text[pos] === '{') {
      if (text[pos + 1] === '{') {
        pos += 2;
        continue;
      }
      if (pos > segmentStart) {
        parts.push({ text: text.slice(segmentStart, pos), start: segmentStart });
      }
      pos = skipPythonFStringExpression(text, pos + 1);
      segmentStart = pos;
      continue;
    }
    if (isFString && text[pos] === '}' && text[pos + 1] === '}') {
      pos += 2;
      continue;
    }
    pos += 1;
  }
  if (pos > segmentStart) {
    parts.push({ text: text.slice(segmentStart, pos), start: segmentStart });
  }
  return { parts, end: pos };
}

/**
 * Extracts user-visible string literal parts from a Python source file.
 * Module, class, function and attribute docstrings are skipped, as are
 * bare technical tokens such as a node kind or flag name.
 *
 * @param {string} text - Python source text.
 * @returns {{text: string, start: number}[]} Literal text with its source start offset.
 */
function pythonTextParts(text) {
  const parts = [];
  let index = 0;
  let bracketDepth = 0;
  while (index < text.length) {
    const character = text[index];
    if (character === '#') {
      const newline = text.indexOf('\n', index);
      index = newline === -1 ? text.length : newline;
      continue;
    }
    if (character === '(' || character === '[' || character === '{') {
      bracketDepth += 1;
      index += 1;
      continue;
    }
    if (character === ')' || character === ']' || character === '}') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      index += 1;
      continue;
    }
    const literalStart = matchPythonStringStart(text, index);
    if (literalStart !== null) {
      const { parts: stringParts, end } = readPythonString(
        text,
        literalStart.contentStart,
        literalStart.quote,
        /f/i.test(literalStart.prefix),
      );
      const lineStart = text.lastIndexOf('\n', index - 1) + 1;
      const isDocstring =
        literalStart.quote.length === 3 &&
        bracketDepth === 0 &&
        /^\s*$/.test(text.slice(lineStart, index));
      if (!isDocstring) {
        for (const part of stringParts) {
          if (!isBareToken(part.text)) {
            parts.push(part);
          }
        }
      }
      index = end;
      continue;
    }
    index += 1;
  }
  return parts;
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
 * Scans the repository's docs, package TypeScript text and Python tool
 * source strings for banned synonyms.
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
  const pythonToolsDirectory = join(repoRoot, 'py', 'tools');
  let toolEntries = [];
  try {
    toolEntries = readdirSync(pythonToolsDirectory, { withFileTypes: true });
  } catch {
    // A repository without Python tools still runs the docs and package checks.
    toolEntries = [];
  }
  for (const entry of toolEntries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const sourceDirectory = join(pythonToolsDirectory, entry.name, 'src');
    for (const filePath of collectFiles(sourceDirectory, '.py')) {
      const relativePath = relative(repoRoot, filePath).split('\\').join('/');
      const text = readFileSync(filePath, 'utf8');
      for (const part of pythonTextParts(text)) {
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
