/**
 * App-side shapes of the script station (task P10.05, F-111). The
 * app may import only `@cutwright/schema` among Cutwright packages
 * (`plan/architecture.md` section 2), so the aligned transcript word
 * the server sends after intake is mirrored here as plain numbers:
 * the same `{text, start, end}` seconds shape `packages/takes`
 * matches script lines against, parsed at the boundary in `./api.js`.
 */

/**
 * One aligned transcript word with its source times in seconds, as
 * the align node writes them (`words.json`).
 */
export interface TranscriptWordView {
  /** The spoken word, without surrounding spaces. */
  text: string;
  /** Where the word starts, in source seconds. */
  start: number;
  /** Where the word ends, in source seconds. */
  end: number;
}
