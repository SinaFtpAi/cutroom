/** Every `__CUTWRIGHT__.vars` source expression, for the dynamic scan. */
export const CUTWRIGHT_VARS_SOURCE_PATTERN = /__CUTWRIGHT__\s*(?:\?\.\s*|\.\s*)vars\b/g;

/** Keywords after which a `/` opens a regex literal instead of division. */
export const REGEX_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

/**
 * Converts a character offset in the composition text to its 1-based
 * line number, for precise mismatch findings.
 *
 * @param text - Composition source text.
 * @param offset - Character offset of the use.
 * @returns The 1-based line number.
 */
export function lineAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text[index] === '\n') {
      line += 1;
    }
  }
  return line;
}

/**
 * Blanks every HTML comment (`<!-- ... -->`, plus an unterminated
 * comment running to end of text) with spaces, preserving offsets
 * and newlines, so structural scans over the masked copy never see
 * commented-out markup while line numbers stay aligned with the
 * original text.
 *
 * @param text - Composition source text.
 * @returns The masked text, the same length as the input.
 */
export function maskHtmlComments(text: string): string {
  const masked: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    masked.push(text.charAt(index));
  }
  const blankRange = (start: number, end: number): void => {
    for (let index = start; index < end && index < masked.length; index += 1) {
      if (masked[index] !== '\n') {
        masked[index] = ' ';
      }
    }
  };
  let searchFrom = 0;
  for (;;) {
    const commentStart = text.indexOf('<!--', searchFrom);
    if (commentStart === -1) {
      break;
    }
    const commentEnd = text.indexOf('-->', commentStart + 4);
    if (commentEnd === -1) {
      blankRange(commentStart, text.length);
      break;
    }
    blankRange(commentStart, commentEnd + 3);
    searchFrom = commentEnd + 3;
  }
  return masked.join('');
}

/**
 * Masks every non-code character of one JavaScript source (comments,
 * string and template-literal text, and regex literals) with spaces,
 * preserving offsets and newlines, so the API patterns below only
 * ever match executable code. Template interpolations stay code (the
 * text around `${...}` is masked), and a `/` opens a regex literal
 * only where an operand cannot precede it, so division keeps the
 * code after it scannable. This is a lexical mask, not a parser: it
 * knows nothing of scopes, and a regex after a closing brace (a
 * block end) reads as division. Both limits can only over-mask
 * exotic code, never invent a call.
 *
 * @param scriptText - JavaScript source to mask.
 * @returns The masked text, the same length as the input.
 */
export function maskJavaScriptNonCode(scriptText: string): string {
  const masked: string[] = Array.from({ length: scriptText.length }, (_unused, index) =>
    scriptText.charAt(index),
  );
  const blank = (index: number): void => {
    if (masked[index] !== '\n') {
      masked[index] = ' ';
    }
  };
  // Frame stack: 'code' frames carry a brace depth (only the
  // interpolation frames opened by `${` ever pop on `}` at depth 0);
  // 'template' frames mask literal text.
  const frames: ('code' | 'template')[] = ['code'];
  const braceDepths: number[] = [0];
  let index = 0;
  let previousToken: 'operand' | 'operator' | 'start' = 'start';
  let currentWord = '';
  const finishWord = (): void => {
    if (currentWord !== '') {
      previousToken = REGEX_PREFIX_KEYWORDS.has(currentWord) ? 'operator' : 'operand';
      currentWord = '';
    }
  };
  while (index < masked.length) {
    const character = scriptText.charAt(index);
    if (frames[frames.length - 1] === 'template') {
      if (character === '\\') {
        blank(index);
        if (index + 1 < masked.length) {
          blank(index + 1);
        }
        index += 2;
        continue;
      }
      if (character === '`') {
        blank(index);
        frames.pop();
        braceDepths.pop();
        previousToken = 'operand';
        index += 1;
        continue;
      }
      if (character === '$' && scriptText.charAt(index + 1) === '{') {
        blank(index);
        blank(index + 1);
        frames.push('code');
        braceDepths.push(0);
        previousToken = 'operator';
        currentWord = '';
        index += 2;
        continue;
      }
      blank(index);
      index += 1;
      continue;
    }
    // Code frame.
    const nextCharacter = scriptText.charAt(index + 1);
    if (character === '/' && nextCharacter === '/') {
      finishWord();
      while (index < masked.length && scriptText.charAt(index) !== '\n') {
        blank(index);
        index += 1;
      }
      continue;
    }
    if (character === '/' && nextCharacter === '*') {
      finishWord();
      blank(index);
      blank(index + 1);
      index += 2;
      while (
        index < masked.length &&
        !(scriptText.charAt(index) === '*' && scriptText.charAt(index + 1) === '/')
      ) {
        blank(index);
        index += 1;
      }
      if (index < masked.length) {
        blank(index);
        blank(index + 1);
        index += 2;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      finishWord();
      const quote = character;
      blank(index);
      index += 1;
      while (index < masked.length) {
        const stringCharacter = scriptText.charAt(index);
        blank(index);
        index += 1;
        if (stringCharacter === '\\') {
          if (index < masked.length) {
            blank(index);
            index += 1;
          }
        } else if (stringCharacter === quote || stringCharacter === '\n') {
          break;
        }
      }
      previousToken = 'operand';
      continue;
    }
    if (character === '`') {
      finishWord();
      blank(index);
      frames.push('template');
      braceDepths.push(0);
      index += 1;
      continue;
    }
    if (character === '/' && previousToken !== 'operand') {
      // A regex literal: mask to its closing slash, honouring escapes
      // and character classes, then mask the flags.
      finishWord();
      blank(index);
      index += 1;
      let inClass = false;
      while (index < masked.length) {
        const regexCharacter = scriptText.charAt(index);
        blank(index);
        const wasEscape = regexCharacter === '\\';
        index += 1;
        if (regexCharacter === '\n') {
          break;
        }
        if (wasEscape) {
          if (index < masked.length) {
            blank(index);
            index += 1;
          }
        } else if (regexCharacter === '[') {
          inClass = true;
        } else if (regexCharacter === ']') {
          inClass = false;
        } else if (regexCharacter === '/' && !inClass) {
          break;
        }
      }
      while (index < masked.length && /[A-Za-z]/.test(scriptText.charAt(index))) {
        blank(index);
        index += 1;
      }
      previousToken = 'operand';
      continue;
    }
    if (character === '{') {
      finishWord();
      braceDepths[braceDepths.length - 1] = (braceDepths[braceDepths.length - 1] ?? 0) + 1;
      previousToken = 'operator';
      index += 1;
      continue;
    }
    if (character === '}') {
      finishWord();
      const depth = braceDepths[braceDepths.length - 1] ?? 0;
      if (depth === 0 && frames.length > 1) {
        blank(index);
        frames.pop();
        braceDepths.pop();
        previousToken = 'operator';
      } else {
        braceDepths[braceDepths.length - 1] = Math.max(0, depth - 1);
        previousToken = 'operand';
      }
      index += 1;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(character)) {
      currentWord += character;
      index += 1;
      continue;
    }
    finishWord();
    if (!/\s/.test(character)) {
      previousToken = '(),=:[]!&|?;+-*%~^<>'.includes(character) ? 'operator' : 'operand';
    }
    index += 1;
  }
  return masked.join('');
}

/** One `<script>` tag found in a composition, with its body range. */
interface CompositionScriptTag {
  /** Offset just past the opening tag. */
  contentStart: number;
  /** Offset where the closing tag starts. */
  contentEnd: number;
  /** Tag attributes, for the `src` check and extraction. */
  attributes: string;
}

/**
 * Finds every `<script>` tag body in one composition, in document
 * order. A `>` inside a quoted attribute value would end the opening
 * tag early for this scan; starter and registry compositions never
 * carry one, and the miss only skips that script body.
 *
 * @param compositionText - Composition source text.
 * @returns The script tag bodies with their attribute text.
 */
function compositionScriptTags(compositionText: string): CompositionScriptTag[] {
  const tags: CompositionScriptTag[] = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  // HTML comments are masked first (Codex R2 finding 3): a
  // commented-out script tag is inert and must not be scanned. The
  // mask preserves offsets, so match ranges index the original text.
  const commentMaskedText = maskHtmlComments(compositionText);
  for (const match of commentMaskedText.matchAll(pattern)) {
    const openingTag = match[0].slice(0, match[0].indexOf('>') + 1);
    tags.push({
      contentStart: match.index + openingTag.length,
      contentEnd: match.index + openingTag.length + (match[2] ?? '').length,
      attributes: match[1] ?? '',
    });
  }
  return tags;
}

/**
 * One external script a composition references with
 * `<script src="...">`, at the 1-based line of its tag.
 */
export interface CompositionExternalScript {
  /** The `src` value exactly as written. */
  src: string;
  /** 1-based line of the opening tag. */
  line: number;
}

/**
 * Extracts the external script references of one composition, in
 * document order, so the lint can analyse referenced files and
 * refuse remote ones. References inside HTML comments do not count:
 * a commented-out tag is inert markup (Codex R2 finding 3), so the
 * scan runs on the comment-masked text.
 *
 * @param compositionText - Composition source text.
 * @returns The `src` references with their tag lines.
 */
export function compositionExternalScripts(compositionText: string): CompositionExternalScript[] {
  const references: CompositionExternalScript[] = [];
  for (const tag of compositionScriptTags(compositionText)) {
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag.attributes);
    if (srcMatch === null) {
      continue;
    }
    // The tag line is the line of its `<script` opener, found by
    // walking back from the body start over the opening tag itself.
    const openerStart = compositionText.lastIndexOf('<script', tag.contentStart);
    references.push({
      src: srcMatch[1] ?? srcMatch[2] ?? '',
      line: lineAtOffset(compositionText, openerStart === -1 ? tag.contentStart : openerStart),
    });
  }
  return references;
}

/**
 * Builds the executable-code mask of one whole composition: inline
 * script bodies pass through {@link maskJavaScriptNonCode} and
 * everything else (markup, prose, comments) is blanked, so banned
 * APIs mentioned in inert text never flag. A fragment with no
 * script tags at all is treated as bare script source, which keeps
 * the direct unit-test shape working; real compositions always
 * carry script tags.
 *
 * @param compositionText - Composition source text.
 * @returns The masked text, the same length as the input.
 */
export function maskExecutableCompositionText(compositionText: string): string {
  const tags = compositionScriptTags(compositionText);
  if (tags.length === 0) {
    return maskJavaScriptNonCode(compositionText);
  }
  const masked: string[] = Array.from({ length: compositionText.length }, (_unused, index) =>
    compositionText.charAt(index) === '\n' ? '\n' : ' ',
  );
  for (const tag of tags) {
    if (/\bsrc\s*=/i.test(tag.attributes)) {
      continue;
    }
    const body = compositionText.slice(tag.contentStart, tag.contentEnd);
    const maskedBody = maskJavaScriptNonCode(body);
    for (let bodyIndex = 0; bodyIndex < maskedBody.length; bodyIndex += 1) {
      masked[tag.contentStart + bodyIndex] = maskedBody.charAt(bodyIndex);
    }
  }
  return masked.join('');
}
