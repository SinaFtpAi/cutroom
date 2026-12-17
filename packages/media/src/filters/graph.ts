import { invalidFilterArgumentError } from './errors.js';
import { assertNonEmptyString } from './validate.js';

/**
 * Labelled filtergraph assembly (task P2.03). Builders in this package
 * emit one filter (or a short comma chain) as a string; `FilterGraph`
 * joins those strings into a `-filter_complex` graph, tracks pad labels
 * so a label is never defined twice, and mints automatic pad names
 * (`p0`, `p1`, ...) for intermediate results the caller does not name.
 */

/**
 * Pad label shape: a letter followed by letters, digits or underscores.
 * `0:v` style input pads are deliberately not labels, so the two pad
 * forms can never be confused.
 */
const LABEL_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

/**
 * Input pad shape as ffmpeg writes it: input index, stream type, and an
 * optional stream specifier number, for example `0:v` or `1:a:0`.
 */
const INPUT_PAD_PATTERN = /^\d+:[va](:\d+)?$/;

/**
 * Normalises one pad reference to its inner text without brackets, and
 * checks it is a legal input pad or label.
 *
 * @param spec - Pad reference as supplied, with or without brackets.
 * @param label - Argument name for error messages.
 * @returns Inner pad text, for example `0:v` or `vout`.
 * @throws {CutwrightError} `CR-E3003` when the reference is empty or is
 *   neither an input pad nor a label.
 */
function normalizePadInner(spec: string, label: string): string {
  assertNonEmptyString(spec, label);
  const inner = spec.startsWith('[') && spec.endsWith(']') ? spec.slice(1, -1) : spec;
  if (inner.includes('[') || inner.includes(']') || /\s/.test(inner)) {
    throw invalidFilterArgumentError(
      `${label} ${JSON.stringify(spec)} is not a valid pad reference.`,
      'Pass a pad such as 0:v, 1:a or a label such as vout.',
    );
  }
  if (!INPUT_PAD_PATTERN.test(inner) && !LABEL_PATTERN.test(inner)) {
    throw invalidFilterArgumentError(
      `${label} ${JSON.stringify(spec)} is not a valid pad reference.`,
      'Pass a pad such as 0:v, 1:a or a label such as vout.',
    );
  }
  return inner;
}

/**
 * Normalises and checks an output pad label. Output pads are always
 * labels (never input pads), and brackets are accepted and stripped so
 * callers can round-trip a returned label back in.
 *
 * @param spec - Output label as supplied, with or without brackets.
 * @returns The bare label.
 * @throws {CutwrightError} `CR-E3003` when the label shape is invalid.
 */
function normalizeOutputLabel(spec: string): string {
  assertNonEmptyString(spec, 'output pad label');
  const inner = spec.startsWith('[') && spec.endsWith(']') ? spec.slice(1, -1) : spec;
  if (!LABEL_PATTERN.test(inner)) {
    throw invalidFilterArgumentError(
      `Output pad label ${JSON.stringify(spec)} is not a valid label.`,
      'Use a label starting with a letter, such as vout or card.',
    );
  }
  return inner;
}

/**
 * Joins filter strings into one comma chain for simple `-vf`/`-af` use,
 * where no pad labels are needed. Each entry must already be escaped
 * ffmpeg text: pass builder output (or {@link escapeFilterValue} results)
 * rather than raw user text.
 *
 * @param filters - Filter strings to join.
 * @param label - Chain kind for error messages, `video filter` or
 *   `audio filter`.
 * @returns The comma-joined chain.
 * @throws {CutwrightError} `CR-E3003` when the chain is empty or any entry
 *   is empty text.
 */
function joinFilterChain(filters: readonly string[], label: string): string {
  if (filters.length === 0) {
    throw invalidFilterArgumentError(
      `${label} chain must contain at least one filter.`,
      `Pass at least one filter to the ${label} chain.`,
    );
  }
  return filters.map((filter) => assertNonEmptyString(filter, label)).join(',');
}

/**
 * Joins video filter strings into one `-vf` chain value.
 *
 * @param filters - Video filter strings from the builders.
 * @returns The comma-joined chain.
 * @throws {CutwrightError} `CR-E3003` when no filter is given or an entry is empty.
 */
export function videoChain(...filters: string[]): string {
  return joinFilterChain(filters, 'video filter');
}

/**
 * Joins audio filter strings into one `-af` chain value.
 *
 * @param filters - Audio filter strings from the builders.
 * @returns The comma-joined chain.
 * @throws {CutwrightError} `CR-E3003` when no filter is given or an entry is empty.
 */
export function audioChain(...filters: string[]): string {
  return joinFilterChain(filters, 'audio filter');
}

/**
 * A labelled ffmpeg filtergraph under construction. Add chains with
 * {@link FilterGraph.chain}, then pass {@link FilterGraph.toString} as
 * the `-filter_complex` argument. The graph is mutable builder state:
 * each `chain` call appends one segment and claims its output labels, so
 * a finished graph string never defines a pad twice.
 */
export class FilterGraph {
  /**
   * Finished chain segments, joined with `;` by `toString`.
   */
  private readonly segments: string[] = [];

  /**
   * Every output label claimed so far, automatic or explicit.
   */
  private readonly usedLabels = new Set<string>();

  /**
   * Next automatic pad number to try when minting `p0`, `p1`, ... labels.
   */
  private nextAutoPad = 0;

  /**
   * Appends one chain segment: the input pads, one comma chain of
   * filters, and the output pads. With no explicit output, one automatic
   * pad (`p0`, `p1`, ...) is minted and returned. An explicit string
   * output returns that label; a list of outputs (for `split`/`asplit`
   * chains) returns the list.
   *
   * @param inputs - Input pads: input pads such as `0:v` or labels
   *   returned by earlier chains, with or without brackets.
   * @param filters - Filter strings for this segment (builder output).
   * @param outputs - Optional output label or labels to define.
   * @returns The defined output label, or labels for a multi-output chain.
   * @throws {CutwrightError} `CR-E3003` when inputs or filters are empty,
   *   a pad reference is malformed, or an output label is already defined.
   */
  chain(inputs: readonly string[], filters: readonly string[], outputs?: string): string;
  chain(
    inputs: readonly string[],
    filters: readonly string[],
    outputs: readonly string[],
  ): string[];
  chain(
    inputs: readonly string[],
    filters: readonly string[],
    outputs?: string | readonly string[],
  ): string | string[] {
    if (inputs.length === 0) {
      throw invalidFilterArgumentError(
        'A filtergraph chain needs at least one input pad.',
        'Pass an input pad such as 0:v or the label of an earlier chain.',
      );
    }
    if (filters.length === 0) {
      throw invalidFilterArgumentError(
        'A filtergraph chain needs at least one filter.',
        'Pass at least one built filter string to the chain.',
      );
    }
    const inputPads = inputs.map((spec) => normalizePadInner(spec, 'input pad'));
    const filterChain = filters.map((filter) => assertNonEmptyString(filter, 'filter')).join(',');

    let outputLabels: string[];
    let result: string | string[];
    if (outputs === undefined) {
      const label = this.mintAutoLabel();
      outputLabels = [label];
      result = label;
    } else if (typeof outputs === 'string') {
      const label = this.claimLabel(outputs);
      outputLabels = [label];
      result = label;
    } else {
      if (outputs.length === 0) {
        throw invalidFilterArgumentError(
          'A filtergraph chain output list must not be empty.',
          'Pass at least one output label, or omit outputs for an automatic pad.',
        );
      }
      outputLabels = this.claimLabels(outputs);
      result = [...outputLabels];
    }

    const inputText = inputPads.map((pad) => `[${pad}]`).join('');
    const outputText = outputLabels.map((label) => `[${label}]`).join('');
    this.segments.push(`${inputText}${filterChain}${outputText}`);
    return result;
  }

  /**
   * Renders the graph as a `-filter_complex` argument value.
   *
   * @returns Segments joined with `;`.
   * @throws {CutwrightError} `CR-E3003` when no chain has been added, since
   *   an empty graph string would fail inside ffmpeg instead.
   */
  toString(): string {
    if (this.segments.length === 0) {
      throw invalidFilterArgumentError(
        'The filtergraph has no chains.',
        'Add at least one chain with graph.chain(...) before rendering the graph.',
      );
    }
    return this.segments.join(';');
  }

  /**
   * Mints the next unused automatic pad label `p0`, `p1`, ... and claims
   * it, skipping numbers a caller already took as explicit labels.
   *
   * @returns The claimed automatic label.
   */
  private mintAutoLabel(): string {
    let label = `p${String(this.nextAutoPad)}`;
    while (this.usedLabels.has(label)) {
      this.nextAutoPad += 1;
      label = `p${String(this.nextAutoPad)}`;
    }
    this.nextAutoPad += 1;
    this.usedLabels.add(label);
    return label;
  }

  /**
   * Validates and claims one explicit output label.
   *
   * @param spec - Label as supplied, with or without brackets.
   * @returns The bare claimed label.
   * @throws {CutwrightError} `CR-E3003` when the label is malformed or was
   *   already defined by an earlier chain.
   */
  private claimLabel(spec: string): string {
    const label = normalizeOutputLabel(spec);
    this.assertLabelAvailable(label);
    this.usedLabels.add(label);
    return label;
  }

  /**
   * Validates and claims a list of explicit output labels atomically:
   * every label is shape-checked and checked for duplicates (within the
   * list and against labels already defined) before any label is
   * claimed, so a rejected multi-output chain leaves the graph exactly
   * as it was and the caller can retry with corrected labels.
   *
   * @param specs - Labels as supplied, with or without brackets.
   * @returns The bare claimed labels in order.
   * @throws {CutwrightError} `CR-E3003` when a label is malformed,
   *   repeated within the list, or already defined by an earlier chain.
   */
  private claimLabels(specs: readonly string[]): string[] {
    const labels = specs.map((spec) => normalizeOutputLabel(spec));
    const seen = new Set<string>();
    for (const label of labels) {
      if (seen.has(label)) {
        throw invalidFilterArgumentError(
          `Output pad label ${JSON.stringify(label)} appears twice in the same chain.`,
          'Give each output of a multi-output chain a different label.',
        );
      }
      seen.add(label);
      this.assertLabelAvailable(label);
    }
    for (const label of labels) {
      this.usedLabels.add(label);
    }
    return labels;
  }

  /**
   * Checks one output label is not already defined in this graph.
   *
   * @param label - Bare label to check.
   * @throws {CutwrightError} `CR-E3003` when the label is already defined.
   */
  private assertLabelAvailable(label: string): void {
    if (this.usedLabels.has(label)) {
      throw invalidFilterArgumentError(
        `Output pad label ${JSON.stringify(label)} is already defined in this graph.`,
        'Use a different label for each chain output, or omit the label to mint an automatic pad.',
      );
    }
  }
}
