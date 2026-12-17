import type { CompositionVariableExtraction, CompositionVariableUse } from './manifest-load.js';
import { compositionDeclaredVariables } from './manifest-declared.js';
import { CUTWRIGHT_VARS_SOURCE_PATTERN, lineAtOffset, maskHtmlComments } from './manifest-text.js';

/**
 * `data-var-<kind>="id"` bindings: HyperFrames binds the named variable
 * without script, so each match is a direct use of that variable.
 */
const DATA_VAR_PATTERN = /\bdata-var-[A-Za-z0-9_-]+\s*=\s*["']([^"']+)["']/g;
/** CSS custom property reads, `var(--id)`. */
const CSS_VAR_PATTERN = /\bvar\(\s*--([A-Za-z0-9_-]+)/g;
/**
 * CSS custom property definitions, `--id:` in a style rule or an
 * inline style. A property the composition defines itself inside a
 * `<style>` block or `style` attribute and then consumes locally is
 * styling, not a cue binding, so reads of a locally defined
 * property normally never count as variable uses; a property the
 * composition declares as a cue variable in
 * `data-composition-variables` stays a cue read even when the
 * stylesheet also carries a default definition for it (Codex R2
 * finding 5). A use site always has `)` or `,` after the id, never
 * this definition colon.
 */
const CSS_VAR_DEFINITION_PATTERN = /--([A-Za-z0-9_-]+)\s*:/g;
/**
 * `window.__CUTWRIGHT__.vars.<id>` and `vars["<id>"]` reads, the Cutwright
 * runtime variable access (task P5.02). Optional chaining is tolerated
 * because compositions guard against a missing runtime in previews.
 */
const CUTWRIGHT_VARS_PATTERN =
  /__CUTWRIGHT__\s*(?:\?\.\s*|\.\s*)vars\s*(?:(?:\?\.\s*|\.\s*)([A-Za-z_$][\w$]*)|(?:\?\.\s*)?\[\s*["']([^"']+)["']\s*\])/g;
/** Every `__CUTWRIGHT__.vars` source expression, for the dynamic scan. */
/** One whole `__CUTWRIGHT__.vars` expression, for assignment classification. */
const CUTWRIGHT_VARS_EXPRESSION_PATTERN =
  /^(?:[A-Za-z_$][\w$]*\s*(?:\?\.\s*|\.\s*))*__CUTWRIGHT__\s*(?:\?\.\s*|\.\s*)vars(?:\s*\?\?\s*\{\s*\})?\s*$/;
/** `data-composition-variables='[...]'` declarations on the root element. */
/**
 * One `getVariables()` call with its receiver chain, such as
 * `window.__hyperframes.getVariables()` or a bare `getVariables()`.
 * The receiver chain is part of the match so a scan can tell the whole
 * source expression from the assignment context around it.
 */
const GET_VARIABLES_CALL_PATTERN =
  /\b(?:[A-Za-z_$][\w$]*\s*(?:\?\.\s*|\.\s*))*getVariables\s*(?:\?\.\s*)?\(\s*\)/g;
/** A `getVariables()` call read straight through a member or literal bracket. */
const GET_VARIABLES_DIRECT_PATTERN =
  /\b(?:[A-Za-z_$][\w$]*\s*(?:\?\.\s*|\.\s*))*getVariables\s*(?:\?\.\s*)?\(\s*\)\s*(?:(?:\?\.\s*|\.\s*)([A-Za-z_$][\w$]*)|(?:\?\.\s*)?\[\s*["']([^"']+)["']\s*\])/g;
/** One whole `getVariables()` call, for assignment classification. */
const GET_VARIABLES_SOURCE_PATTERN =
  /^(?:[A-Za-z_$][\w$]*\s*(?:\?\.\s*|\.\s*))*getVariables\s*(?:\?\.\s*)?\(\s*\)(?:\s*\?\?\s*\{\s*\})?\s*$/;
/** Any `getVariables(...)` call, so a call with arguments counts dynamic. */
const GET_VARIABLES_WITH_ARGS_PATTERN = /\bgetVariables\s*(?:\?\.\s*)?\(([^)]*)\)/g;
/** Plain identifier assignments, for finding vars-object aliases. */
const VARIABLE_ASSIGNMENT_PATTERN = /\b([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([^\n;]+)/g;
/** Declaration destructures, for extracting variables from a vars source. */
const DESTRUCTURE_ASSIGNMENT_PATTERN =
  /\b(?:const|let|var)\s*\{([\s\S]*?)\}\s*=(?![=>])\s*([^\n;]+)/g;
/** One JavaScript identifier. */
const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/;

/** Records one static variable use at a character offset. */
type RecordVariableUse = (id: string, offset: number) => void;

/** One character range of the composition text. */
interface TextRange {
  /** First character offset. */
  start: number;
  /** Offset just past the last character. */
  end: number;
}

/** One destructure assignment matched in the composition text. */
interface DestructureRange extends TextRange {
  /** Offset of the closing brace of the destructure pattern. */
  patternCloseIndex: number;
}
/**
 * A bare `__CUTWRIGHT__.vars` reference: not followed by member access
 * (`.`, `?.`, or `[`), so the object itself escapes into code that may
 * read any variable through it. Detected independently of direct reads,
 * because one direct read must not mask a bare reference elsewhere.
 */
// A bare `__CUTWRIGHT__.vars` reference is judged by the occurrence scan
// below (static only inside a recorded alias or destructure assignment),
// not by a standalone pattern, because alias member reads are static.
/**
 * A dynamic bracket read, `__CUTWRIGHT__.vars[key]`, where the id is not a
 * string literal: like the bare object, it can reach any variable.
 */
// A non-literal bracket read is likewise judged by the occurrence scans
// below (dynamic bracket suffixes), for CUTWRIGHT, getVariables(), and alias
// sources alike.

/**
 * Escapes one literal name for embedding in a RegExp.
 *
 * @param value - Name as written, such as an alias identifier.
 * @returns The name safe to place inside a pattern.
 */
function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Tells whether one right-hand side is exactly a vars source: a
 * `getVariables()` call, a `__CUTWRIGHT__.vars` expression, or an alias
 * already known to hold the vars object. Member reads off a source are
 * handled by the direct patterns, never by this whole-expression test.
 *
 * @param expressionText - Right-hand side text, trimmed by this helper.
 * @param aliasNames - Alias identifiers known so far.
 * @returns True when the expression is exactly a vars source.
 */
function isVarsSourceExpression(expressionText: string, aliasNames: ReadonlySet<string>): boolean {
  const trimmedExpression = expressionText.trim();
  if (GET_VARIABLES_SOURCE_PATTERN.test(trimmedExpression)) {
    return true;
  }
  if (CUTWRIGHT_VARS_EXPRESSION_PATTERN.test(trimmedExpression)) {
    return true;
  }
  return IDENTIFIER_PATTERN.test(trimmedExpression) && aliasNames.has(trimmedExpression);
}

/**
 * Splits one destructure pattern on its top-level commas, ignoring
 * commas nested in brackets or string defaults.
 *
 * @param patternText - Text between the destructure braces.
 * @returns The pattern parts in order.
 */
function splitDestructureParts(patternText: string): string[] {
  const parts: string[] = [];
  let currentPart = '';
  let bracketDepth = 0;
  let quoteCharacter: string | undefined;
  for (let characterIndex = 0; characterIndex < patternText.length; characterIndex += 1) {
    const character = patternText.charAt(characterIndex);
    if (quoteCharacter !== undefined) {
      currentPart += character;
      if (character === '\\' && characterIndex + 1 < patternText.length) {
        currentPart += patternText.charAt(characterIndex + 1);
        characterIndex += 1;
      } else if (character === quoteCharacter) {
        quoteCharacter = undefined;
      }
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quoteCharacter = character;
      currentPart += character;
      continue;
    }
    if (character === '{' || character === '[' || character === '(') {
      bracketDepth += 1;
    } else if (character === '}' || character === ']' || character === ')') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    }
    if (character === ',' && bracketDepth === 0) {
      parts.push(currentPart);
      currentPart = '';
      continue;
    }
    currentPart += character;
  }
  parts.push(currentPart);
  return parts;
}

/**
 * Finds the first top-level `:` or `=` separator of one destructure
 * part: the colon of a rename or the equals of a default, whichever
 * separates the variable key from the rest.
 *
 * @param partText - One trimmed destructure part.
 * @returns The separator offset, or -1 when the part is a shorthand.
 */
function destructureKeySeparatorIndex(partText: string): number {
  let bracketDepth = 0;
  let quoteCharacter: string | undefined;
  for (let characterIndex = 0; characterIndex < partText.length; characterIndex += 1) {
    const character = partText.charAt(characterIndex);
    if (quoteCharacter !== undefined) {
      if (character === '\\') {
        characterIndex += 1;
      } else if (character === quoteCharacter) {
        quoteCharacter = undefined;
      }
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quoteCharacter = character;
    } else if (character === '{' || character === '[' || character === '(') {
      bracketDepth += 1;
    } else if (character === '}' || character === ']' || character === ')') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (bracketDepth === 0 && (character === ':' || character === '=')) {
      return characterIndex;
    }
  }
  return -1;
}

/**
 * Records the variable keys of one destructure pattern: shorthand
 * (`{title}`), rename (`{title: heading}`), default (`{count = 3}`),
 * and quoted keys (`{"my-var": x}`) all name the variable on the left.
 * A rest part, a computed key, or a key shape this helper cannot name
 * makes the destructure dynamic, because it may reach other variables.
 *
 * @param patternText - Text between the destructure braces.
 * @param patternOffset - Offset of the first pattern character.
 * @param recordUse - Recorder for static uses, shared with the caller.
 * @returns True when the destructure may read variables opaquely.
 */
function recordDestructuredUses(
  patternText: string,
  patternOffset: number,
  recordUse: RecordVariableUse,
): boolean {
  let usesDynamic = false;
  let searchFrom = 0;
  for (const part of splitDestructureParts(patternText)) {
    const foundIndex = patternText.indexOf(part, searchFrom);
    searchFrom = foundIndex === -1 ? searchFrom : foundIndex + part.length;
    const trimmedPart = part.trim();
    if (trimmedPart === '') {
      continue;
    }
    const leadingWhitespace = part.length - part.trimStart().length;
    const partOffset = patternOffset + (foundIndex === -1 ? 0 : foundIndex) + leadingWhitespace;
    if (trimmedPart.startsWith('...')) {
      usesDynamic = true;
      continue;
    }
    const separatorIndex = destructureKeySeparatorIndex(trimmedPart);
    const keyText = (
      separatorIndex === -1 ? trimmedPart : trimmedPart.slice(0, separatorIndex)
    ).trim();
    if (keyText.startsWith('[')) {
      usesDynamic = true;
      continue;
    }
    const quotedKey = /^["']([^"']+)["']$/.exec(keyText);
    if (IDENTIFIER_PATTERN.test(keyText)) {
      recordUse(keyText, partOffset);
    } else if (quotedKey !== null) {
      recordUse(quotedKey[1] ?? '', partOffset);
    } else {
      usesDynamic = true;
    }
  }
  return usesDynamic;
}

/**
 * Tells whether the text just before an offset is a member dot, meaning
 * the name at that offset is a property of another object rather than
 * the alias variable itself.
 *
 * @param text - Composition source text.
 * @param offset - Offset of the name.
 * @returns True when a dot (or optional-chain dot) precedes the name.
 */
function isPrecededByMemberDot(text: string, offset: number): boolean {
  let cursor = offset - 1;
  while (cursor >= 0 && (text.charAt(cursor) === ' ' || text.charAt(cursor) === '\t')) {
    cursor -= 1;
  }
  return cursor >= 0 && text.charAt(cursor) === '.';
}

/**
 * Tells whether the text after a vars source is a static member or
 * literal bracket read, such as `.title`, `?.title`, or `["title"]`.
 *
 * @param suffix - Text following the source expression.
 * @returns True when the suffix reads one named variable.
 */
function suffixIsStaticMemberRead(suffix: string): boolean {
  return /^\s*(?:\?\.\s*|\.\s*)[A-Za-z_$]/.test(suffix) || /^\s*(?:\?\.\s*)?\[\s*["']/.test(suffix);
}

/**
 * Tells whether the text after a vars source is a computed bracket
 * read, such as `[key]`, which may reach any variable.
 *
 * @param suffix - Text following the source expression.
 * @returns True when the suffix is a non-literal bracket read.
 */
function suffixIsDynamicBracketRead(suffix: string): boolean {
  return /^\s*(?:\?\.\s*)?\[(?!["'])/.test(suffix);
}

/**
 * Tells whether the text after a vars source ends the statement or
 * expression there: a semicolon, comma, closing bracket, or end of
 * line. Newlines after spaces still end the statement here because a
 * member continuation would have matched the static-suffix test first.
 *
 * @param suffix - Text following the source expression.
 * @returns True when nothing continues the expression on that line.
 */
function suffixIsTerminator(suffix: string): boolean {
  let cursor = 0;
  while (suffix.charAt(cursor) === ' ' || suffix.charAt(cursor) === '\t') {
    cursor += 1;
  }
  const firstCharacter = suffix.charAt(cursor);
  return (
    firstCharacter === '' ||
    firstCharacter === '\n' ||
    firstCharacter === ';' ||
    firstCharacter === ',' ||
    firstCharacter === ')' ||
    firstCharacter === ']' ||
    firstCharacter === '}'
  );
}

/**
 * Tells whether an offset lies inside any recorded text range.
 *
 * @param offset - Character offset to test.
 * @param ranges - Recorded ranges, such as alias assignment statements.
 * @returns True when a range covers the offset.
 */
function offsetInsideRanges(offset: number, ranges: readonly TextRange[]): boolean {
  return ranges.some((range) => offset >= range.start && offset < range.end);
}

/**
 * Judges one source-expression occurrence (a `getVariables()` call or a
 * `__CUTWRIGHT__.vars` expression): static when it is read through a
 * member or literal bracket, or when it sits inside a recorded alias
 * or destructure assignment; dynamic when it is computed, passed,
 * returned, spread, or otherwise escapes opaquely.
 *
 * @param text - Composition source text.
 * @param matchIndex - Offset where the source expression starts.
 * @param matchEnd - Offset just past the source expression.
 * @param staticRanges - Recorded alias and destructure assignment ranges.
 * @returns True when this occurrence may read variables opaquely.
 */
function sourceOccurrenceIsDynamic(
  text: string,
  matchIndex: number,
  matchEnd: number,
  staticRanges: readonly TextRange[],
): boolean {
  const suffix = text.slice(matchEnd);
  if (suffixIsDynamicBracketRead(suffix)) {
    return true;
  }
  if (suffixIsStaticMemberRead(suffix)) {
    return false;
  }
  if (!suffixIsTerminator(suffix)) {
    return true;
  }
  return !offsetInsideRanges(matchIndex, staticRanges);
}

/**
 * Finds vars-object aliases: identifiers assigned a vars source
 * directly, or assigned another alias (chains resolve by looping to a
 * fixed point). Each recorded assignment range later proves its
 * right-hand side static. This is a textual, scope-free heuristic like
 * the rest of the extractor, so a name reused for an unrelated object
 * can only add static-looking reads, never hide a dynamic escape:
 * escapes are still judged per occurrence below.
 *
 * @param text - Composition source text.
 * @returns The alias names and the ranges of their source assignments.
 */
function collectVarsAliases(text: string): { aliasNames: Set<string>; ranges: TextRange[] } {
  const assignments = [...text.matchAll(VARIABLE_ASSIGNMENT_PATTERN)];
  const aliasNames = new Set<string>();
  const ranges: TextRange[] = [];
  let foundNewAlias = true;
  while (foundNewAlias) {
    foundNewAlias = false;
    for (const assignment of assignments) {
      const aliasName = assignment[1] ?? '';
      if (aliasName === '' || aliasNames.has(aliasName)) {
        continue;
      }
      if (isVarsSourceExpression(assignment[2] ?? '', aliasNames)) {
        aliasNames.add(aliasName);
        ranges.push({ start: assignment.index, end: assignment.index + assignment[0].length });
        foundNewAlias = true;
      }
    }
  }
  return { aliasNames, ranges };
}

/**
 * Extracts variables destructured from a vars source (a `getVariables()`
 * call, `__CUTWRIGHT__.vars`, or a known alias) and records each matched
 * destructure range for the occurrence scans.
 *
 * @param text - Composition source text.
 * @param aliasNames - Alias identifiers known to hold the vars object.
 * @param recordUse - Recorder for static uses, shared with the caller.
 * @returns Whether any destructure was opaque, plus the matched ranges.
 */
function extractDestructuredUses(
  text: string,
  aliasNames: ReadonlySet<string>,
  recordUse: RecordVariableUse,
): { usesDynamicVariables: boolean; ranges: DestructureRange[] } {
  let usesDynamicVariables = false;
  const ranges: DestructureRange[] = [];
  for (const match of text.matchAll(DESTRUCTURE_ASSIGNMENT_PATTERN)) {
    if (!isVarsSourceExpression(match[2] ?? '', aliasNames)) {
      continue;
    }
    const patternText = match[1] ?? '';
    const patternOffset = match.index + match[0].indexOf('{') + 1;
    if (recordDestructuredUses(patternText, patternOffset, recordUse)) {
      usesDynamicVariables = true;
    }
    const closingBrace = /\}\s*=(?![=>])/.exec(match[0]);
    ranges.push({
      start: match.index,
      end: match.index + match[0].length,
      patternCloseIndex: match.index + (closingBrace?.index ?? match[0].indexOf('}')),
    });
  }
  return { usesDynamicVariables, ranges };
}

/**
 * Records member and literal bracket reads through each vars alias.
 * Reads where the alias name is a property of another object
 * (`other.vars.title`) are skipped; the direct CUTWRIGHT pattern still
 * captures the genuine `__CUTWRIGHT__.vars` case.
 *
 * @param text - Composition source text.
 * @param aliasNames - Alias identifiers known to hold the vars object.
 * @param recordUse - Recorder for static uses, shared with the caller.
 */
function extractAliasUses(
  text: string,
  aliasNames: ReadonlySet<string>,
  recordUse: RecordVariableUse,
): void {
  for (const aliasName of aliasNames) {
    const memberPattern = new RegExp(
      `\\b${escapeRegExpLiteral(aliasName)}\\s*(?:(?:\\?\\.\\s*|\\.\\s*)([A-Za-z_$][\\w$]*)|(?:\\?\\.\\s*)?\\[\\s*["']([^"']+)["']\\s*\\])`,
      'g',
    );
    for (const match of text.matchAll(memberPattern)) {
      if (isPrecededByMemberDot(text, match.index)) {
        continue;
      }
      recordUse(match[1] ?? match[2] ?? '', match.index);
    }
  }
}

/**
 * Judges one alias occurrence: static as a definition from a vars
 * source, as a member or literal read, or as the right-hand side of a
 * recorded alias or destructure assignment; dynamic when it escapes
 * (passed, returned, spread, computed, or reassigned from a non-source).
 * Property names on other objects and destructure pattern positions
 * are not reads of the alias object at all.
 *
 * @param text - Composition source text.
 * @param matchIndex - Offset of this alias occurrence.
 * @param aliasName - Alias identifier at the occurrence.
 * @param aliasNames - All known alias identifiers, for reassignment checks.
 * @param staticRanges - Recorded alias and destructure assignment ranges.
 * @param destructureRanges - Recorded destructure ranges with pattern spans.
 * @returns True when this occurrence may read variables opaquely.
 */
function aliasOccurrenceIsDynamic(
  text: string,
  matchIndex: number,
  aliasName: string,
  aliasNames: ReadonlySet<string>,
  staticRanges: readonly TextRange[],
  destructureRanges: readonly DestructureRange[],
): boolean {
  if (isPrecededByMemberDot(text, matchIndex)) {
    return false;
  }
  const insideDestructurePattern = destructureRanges.some(
    (range) => matchIndex >= range.start && matchIndex < range.patternCloseIndex,
  );
  if (insideDestructurePattern) {
    return false;
  }
  const suffix = text.slice(matchIndex + aliasName.length);
  const prefix = text.slice(0, matchIndex).trimEnd();
  // A declaration without an initializer (`let vars;`) binds the name
  // without reading the object, so it cannot be an opaque escape.
  if (suffixIsTerminator(suffix) && /(?:^|[^\w$])(?:const|let|var)$/.test(prefix)) {
    return false;
  }
  const assignmentMatch = /^\s*=(?![=>])\s*([^\n;]*)/.exec(suffix);
  if (assignmentMatch !== null) {
    return !isVarsSourceExpression(assignmentMatch[1] ?? '', aliasNames);
  }
  if (suffixIsDynamicBracketRead(suffix)) {
    return true;
  }
  if (suffixIsStaticMemberRead(suffix)) {
    return false;
  }
  if (suffixIsTerminator(suffix) && offsetInsideRanges(matchIndex, staticRanges)) {
    return false;
  }
  // An object-literal key (`{vars: 1}`) names a property, not the alias.
  if (suffix.trimStart().startsWith(':') && (prefix.endsWith('{') || prefix.endsWith(','))) {
    return false;
  }
  return true;
}

/**
 * Collects the CSS custom properties a composition defines itself:
 * actual declarations inside `<style>` blocks or `style` attributes
 * only (Codex R2 finding 5). A `--id:` sequence in script text,
 * prose, or a comment is not a CSS declaration and must never
 * suppress a `var(--id)` cue read.
 *
 * @param text - Comment-masked composition text.
 * @returns The locally defined custom property ids (without `--`).
 */
function locallyDefinedCssProperties(text: string): Set<string> {
  const properties = new Set<string>();
  const collectFrom = (cssText: string): void => {
    for (const match of cssText.matchAll(CSS_VAR_DEFINITION_PATTERN)) {
      properties.add(match[1] ?? '');
    }
  };
  for (const match of text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    collectFrom(match[1] ?? '');
  }
  for (const match of text.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    collectFrom(match[1] ?? match[2] ?? '');
  }
  return properties;
}

/**
 * Extracts every variable a composition reads directly: `data-var-*`
 * bindings, CSS `var(--id)` reads, `window.__CUTWRIGHT__.vars` member
 * and literal bracket reads (optional chaining tolerated at every
 * hop), the documented `window.__hyperframes.getVariables()` reads
 * (destructured, direct member or literal, or through an alias assigned
 * from the call), and the same shapes through a `__CUTWRIGHT__.vars`
 * alias. `data-composition-variables` declarations are the
 * composition's interface, not a read, and `data-variable-values`
 * keys set values for an embedded child composition, so neither
 * counts as a use by this block. Only computed or opaque access (a
 * non-literal bracket, a destructure rest or computed key, a vars
 * object passed, returned, or spread, a `getVariables()` call with
 * arguments) marks the composition dynamic, because then any declared
 * variable may be used and the unused check must stay silent. A
 * discarded alias (`const vars = getVariables()` with no read through
 * it) reads nothing, so it stays static and its declared variables
 * report as unused. Dynamic detection is independent of direct
 * reads, so an opaque escape beside a direct read still marks the
 * composition dynamic.
 *
 * Size reason (quality section 1): this stays one orchestrating
 * function because its phases share the first-use map and the dynamic
 * verdict depends on aliases and destructure ranges found by earlier
 * phases; the phases themselves live in the helpers above, each under
 * the size limit on its own.
 *
 * @param compositionText - Composition source text.
 * @returns The direct uses with first-use lines, sorted by id, and the
 *   dynamic-access flag.
 */
export function extractCompositionVariables(
  compositionText: string,
): CompositionVariableExtraction {
  const firstOffsetById = new Map<string, number>();
  /**
   * Records one use when it is the earliest seen for its id.
   *
   * @param id - Variable id read.
   * @param offset - Character offset of the read.
   */
  const recordUse = (id: string, offset: number): void => {
    const trimmedId = id.trim();
    if (trimmedId === '') {
      return;
    }
    const existingOffset = firstOffsetById.get(trimmedId);
    if (existingOffset === undefined || offset < existingOffset) {
      firstOffsetById.set(trimmedId, offset);
    }
  };

  for (const match of compositionText.matchAll(DATA_VAR_PATTERN)) {
    recordUse(match[1] ?? '', match.index);
  }
  const commentMaskedText = maskHtmlComments(compositionText);
  const locallyDefined = locallyDefinedCssProperties(commentMaskedText);
  const declaredCueIds = new Set(
    compositionDeclaredVariables(commentMaskedText).map((variable) => variable.id),
  );
  for (const match of compositionText.matchAll(CSS_VAR_PATTERN)) {
    const id = match[1] ?? '';
    if (declaredCueIds.has(id) || !locallyDefined.has(id)) {
      recordUse(id, match.index);
    }
  }
  for (const match of compositionText.matchAll(CUTWRIGHT_VARS_PATTERN)) {
    recordUse(match[1] ?? match[2] ?? '', match.index);
  }
  for (const match of compositionText.matchAll(GET_VARIABLES_DIRECT_PATTERN)) {
    recordUse(match[1] ?? match[2] ?? '', match.index);
  }

  const { aliasNames, ranges: aliasAssignmentRanges } = collectVarsAliases(compositionText);
  const destructured = extractDestructuredUses(compositionText, aliasNames, recordUse);
  extractAliasUses(compositionText, aliasNames, recordUse);
  const staticRanges: TextRange[] = [...aliasAssignmentRanges, ...destructured.ranges];

  let usesDynamicVariables = destructured.usesDynamicVariables;
  for (const match of compositionText.matchAll(GET_VARIABLES_CALL_PATTERN)) {
    if (
      sourceOccurrenceIsDynamic(
        compositionText,
        match.index,
        match.index + match[0].length,
        staticRanges,
      )
    ) {
      usesDynamicVariables = true;
    }
  }
  for (const match of compositionText.matchAll(GET_VARIABLES_WITH_ARGS_PATTERN)) {
    if ((match[1] ?? '').trim() !== '') {
      usesDynamicVariables = true;
    }
  }
  for (const match of compositionText.matchAll(CUTWRIGHT_VARS_SOURCE_PATTERN)) {
    if (
      sourceOccurrenceIsDynamic(
        compositionText,
        match.index,
        match.index + match[0].length,
        staticRanges,
      )
    ) {
      usesDynamicVariables = true;
    }
  }
  for (const aliasName of aliasNames) {
    const aliasPattern = new RegExp(`\\b${escapeRegExpLiteral(aliasName)}\\b`, 'g');
    for (const match of compositionText.matchAll(aliasPattern)) {
      if (
        aliasOccurrenceIsDynamic(
          compositionText,
          match.index,
          aliasName,
          aliasNames,
          staticRanges,
          destructured.ranges,
        )
      ) {
        usesDynamicVariables = true;
      }
    }
  }

  const uses: CompositionVariableUse[] = [...firstOffsetById.entries()]
    .map(([id, offset]) => ({ id, line: lineAtOffset(compositionText, offset) }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return { uses, usesDynamicVariables };
}
