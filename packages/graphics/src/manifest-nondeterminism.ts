import {
  lineAtOffset,
  maskExecutableCompositionText,
  maskJavaScriptNonCode,
} from './manifest-text.js';

/**
 * One render-dependent browser API a composition must never use
 * (task P5.02, constitution C3): unseeded randomness and wall-clock
 * reads make the same cue draw different frames on every render,
 * network calls make rendering depend on external state and break
 * offline rendering, and timers schedule work the frame seek cannot
 * see, so `blocks lint` refuses all of them (finding code
 * `CR-E6102`, registered by the P5.02 review fix) and blocks derive
 * values from the frame and the seeded runtime stream
 * `window.__CUTWRIGHT_RUNTIME__.random(seed)` instead. The bare
 * `Date()` call form is the wall-clock read the task's "no `Date`"
 * bullet covers; it is reported as `Date()` and deduped against the
 * `new Date` form that also contains it.
 */
export type NondeterministicApi =
  | 'Math.random'
  | 'Date.now'
  | 'new Date'
  | 'Date()'
  | 'performance.now'
  | 'fetch'
  | 'setTimeout'
  | 'setInterval'
  | 'XMLHttpRequest'
  | 'WebSocket'
  | 'EventSource'
  | 'sendBeacon';

/**
 * One nondeterministic API use in a composition, with its 1-based
 * line so the finding points at the exact place to fix. `file` is
 * set only for uses in a referenced script, which the lint locates
 * in that script file instead of the composition.
 */
export interface NondeterministicCompositionUse {
  /** The API as written in the composition. */
  api: NondeterministicApi;
  /** 1-based line of the use. */
  line: number;
  /** Referenced script file, when the use is in one. */
  file?: string;
}

/**
 * One referenced script's source, handed to
 * {@link findNondeterministicCompositionUses} so network, timer, and
 * nondeterministic calls in `<script src="...">` files are linted
 * exactly like inline script code.
 */
export interface ReferencedCompositionScript {
  /** Absolute path of the script file, for finding locations. */
  file: string;
  /** Script source text. */
  text: string;
}

/**
 * The textual patterns for {@link findNondeterministicCompositionUses}.
 * Word boundaries keep longer identifiers that merely contain a
 * name (`myMath.random`, `update.now`) from matching, while a
 * member read on any object (`obj.Math.random`) still flags, since
 * the capability is what matters, not the receiver spelling.
 */
const NONDETERMINISTIC_API_PATTERNS: readonly {
  api: NondeterministicApi;
  pattern: RegExp;
}[] = [
  { api: 'Math.random', pattern: /\bMath\s*\.\s*random\b/g },
  { api: 'Date.now', pattern: /\bDate\s*\.\s*now\b/g },
  { api: 'new Date', pattern: /\bnew\s+Date\b/g },
  { api: 'Date()', pattern: /\bDate\s*\(/g },
  { api: 'performance.now', pattern: /\bperformance\s*\.\s*now\b/g },
  { api: 'fetch', pattern: /\bfetch\s*\(/g },
  { api: 'setTimeout', pattern: /\bsetTimeout\s*\(/g },
  { api: 'setInterval', pattern: /\bsetInterval\s*\(/g },
  { api: 'XMLHttpRequest', pattern: /\bXMLHttpRequest\b/g },
  { api: 'WebSocket', pattern: /\bWebSocket\s*\(/g },
  { api: 'EventSource', pattern: /\bEventSource\s*\(/g },
  { api: 'sendBeacon', pattern: /\bsendBeacon\s*\(/g },
];
/**
 * Finds every nondeterministic, network, or timer API use in one
 * masked source, in document order. `new Date(...)` contains the
 * bare `Date()` call shape, so a `Date(` match inside a `new Date`
 * match is reported once, as `new Date`, never twice.
 *
 * @param sourceText - Original source, for line numbers.
 * @param maskedText - The same source with non-code blanked.
 * @param file - Referenced script file to attribute, when scanning one.
 * @returns The uses with their 1-based lines, in document order.
 */
function findUsesInMaskedSource(
  sourceText: string,
  maskedText: string,
  file?: string,
): NondeterministicCompositionUse[] {
  // Ranges covered by `new Date`, so the bare `Date(` pattern below
  // does not report the same call a second time.
  const newDateRanges = [...maskedText.matchAll(/\bnew\s+Date\b/g)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  const usesWithOffsets: (NondeterministicCompositionUse & { offset: number })[] = [];
  for (const { api, pattern } of NONDETERMINISTIC_API_PATTERNS) {
    for (const match of maskedText.matchAll(pattern)) {
      if (
        api === 'Date()' &&
        newDateRanges.some((range) => match.index >= range.start && match.index < range.end)
      ) {
        continue;
      }
      usesWithOffsets.push({
        api,
        line: lineAtOffset(sourceText, match.index),
        offset: match.index,
        ...(file !== undefined ? { file } : {}),
      });
    }
  }
  usesWithOffsets.sort((left, right) => left.offset - right.offset);
  return usesWithOffsets.map(({ api, line, file: useFile }) => ({
    api,
    line,
    ...(useFile !== undefined ? { file: useFile } : {}),
  }));
}

/**
 * Finds every nondeterministic, network, or timer API use in one
 * composition: executable inline script code plus every referenced
 * script the caller supplies, each at its exact line. Inert text
 * (markup prose, HTML comments, and JS comments, strings, template
 * literal text, and regex literals) never flags, because only the
 * masked executable regions are scanned. Inline uses come first in
 * document order, then each referenced script's uses in the order
 * the caller supplied them.
 *
 * @param compositionText - Composition source text.
 * @param referencedScripts - Referenced local scripts to scan too.
 * @returns The uses with their 1-based lines.
 */
export function findNondeterministicCompositionUses(
  compositionText: string,
  referencedScripts: readonly ReferencedCompositionScript[] = [],
): NondeterministicCompositionUse[] {
  const uses = findUsesInMaskedSource(
    compositionText,
    maskExecutableCompositionText(compositionText),
  );
  for (const referenced of referencedScripts) {
    uses.push(
      ...findUsesInMaskedSource(
        referenced.text,
        maskJavaScriptNonCode(referenced.text),
        referenced.file,
      ),
    );
  }
  return uses;
}
