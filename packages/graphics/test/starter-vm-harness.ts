import { runInNewContext } from 'node:vm';

import { expect } from 'vitest';

import type { LoadedBlock } from '../src/registry.js';
import { compositionTextOf } from './starter-harness.js';

/**
 * Strict vm fake-DOM loader for the starter-set suites (task P5.11
 * review finding 3, split out by fix-round finding 5): elements exist
 * only when the real markup carries their id or class, seeded with the
 * authored text and inline width/height. A block whose spark bar, row,
 * or column was deleted from its markup therefore fails the motion
 * tests instead of animating a fabricated element.
 *
 * One cache keyed by the markup element backs both lookup paths
 * (finding 4): a script that reaches the same node by id and by class
 * must write to the one object a test later reads through either map,
 * exactly as a real DOM node would behave.
 */

/** One element of the real markup the strict harness seeds from. */
interface MarkupElement {
  /** Element id, when the tag carries one. */
  id: string | undefined;
  /** Class tokens of the tag, in authored order. */
  classes: readonly string[];
  /** Text directly inside the tag, trimmed; empty for wrapper elements. */
  textContent: string;
  /** `data-var-text` variable id carried by the tag, when bound. */
  dataVarText: string;
  /** Authored inline `width` percent, when the style carries one. */
  width: string;
  /** Authored inline `height` in px, when the style carries one. */
  height: string;
}

/**
 * Inventories the elements of one composition's markup (everything
 * before its script), in document order. Script text is excluded so a
 * string in the script can never fabricate a markup element.
 *
 * @param compositionText - Composition source text.
 * @returns Markup elements with id, classes, text, and seeded sizes.
 */
function markupElementsOf(compositionText: string): MarkupElement[] {
  const markupText = compositionText.split('<script>')[0] ?? compositionText;
  const elements: MarkupElement[] = [];
  const tagPattern = /<[a-zA-Z][\w-]*([^>]*)>/g;
  for (const tagMatch of markupText.matchAll(tagPattern)) {
    const attributes = tagMatch[1] ?? '';
    const afterTag = markupText.slice(tagMatch.index + tagMatch[0].length);
    const textMatch = /^[^<]*/.exec(afterTag);
    const classAttribute = /class="([^"]+)"/.exec(attributes)?.[1] ?? '';
    const widthMatch = /style="[^"]*width:\s*([0-9.]+)%/.exec(attributes)?.[1];
    const heightMatch = /style="[^"]*height:\s*([0-9.]+)px/.exec(attributes)?.[1];
    elements.push({
      id: /id="([^"]+)"/.exec(attributes)?.[1],
      classes: classAttribute.split(/\s+/).filter((token) => token !== ''),
      textContent: (textMatch?.[0] ?? '').trim(),
      dataVarText: /data-var-text="([^"]+)"/.exec(attributes)?.[1] ?? '',
      width: widthMatch === undefined ? '' : `${widthMatch}%`,
      height: heightMatch === undefined ? '' : `${heightMatch}px`,
    });
  }
  return elements;
}

/** One fake DOM element the vm harness lets a block script write to. */
export interface FakeElement {
  /** Inline style values the script assigns or the markup seeded. */
  style: {
    opacity: string;
    transform: string;
    transformOrigin: string;
    width: string;
    height: string;
    background: string;
  };
  /** Text content the script reads or assigns. */
  textContent: string;
  /** `data-var-text` variable id, or empty when the element is unbound. */
  dataVarText: string;
}

/**
 * Creates one fake element seeded from a markup element.
 *
 * @param markupElement - Inventory entry the element is seeded from.
 * @param boundTextOverrides - Cue-bound text by variable id, seeded
 *   in place of the authored fallback for bound elements.
 * @returns The fake element.
 */
function makeFakeElement(
  markupElement: MarkupElement,
  boundTextOverrides: Readonly<Record<string, string>>,
): FakeElement {
  const boundOverride =
    markupElement.dataVarText === '' ? undefined : boundTextOverrides[markupElement.dataVarText];
  return {
    style: {
      opacity: '',
      transform: '',
      transformOrigin: '',
      width: markupElement.width,
      height: markupElement.height,
      background: '',
    },
    textContent: boundOverride ?? markupElement.textContent,
    dataVarText: markupElement.dataVarText,
  };
}

/**
 * Reads one fake element's inline opacity as a number.
 *
 * @param element - Fake element the script wrote, when it exists.
 * @returns Its opacity, or NaN when nothing wrote one.
 */
export function opacityOf(element: FakeElement | undefined): number {
  return Number(element?.style.opacity ?? 'NaN');
}

/**
 * Reads the single numeric argument of one element's inline transform.
 *
 * @param element - Fake element the script wrote, when it exists.
 * @param functionName - Transform function to read (scale, scaleX, ...).
 * @returns That argument, or NaN when the transform carries none.
 */
export function transformValueOf(element: FakeElement | undefined, functionName: string): number {
  const match = new RegExp(`${functionName}\\(([-\\d.]+)`).exec(element?.style.transform ?? '');
  return match?.[1] === undefined ? Number.NaN : Number(match[1]);
}

/** What the composition loaders hand back for assertions. */
export interface LoadedTimeline {
  /** The registered timeline under the block's composition id. */
  timeline: { duration: () => number; seek: (timeSeconds: number) => void };
  /** Fake elements by id; only ids present in the markup appear. */
  elementsById: Map<string, FakeElement>;
  /** Fake elements by class selector, in markup (document) order. */
  elementsBySelector: Map<string, FakeElement[]>;
  /** Fake bound elements by `data-var-text` id, once created. */
  elementsByDataVarText: Map<string, FakeElement>;
  /** Every fake element created from the markup, in creation order. */
  allElements: FakeElement[];
}

/**
 * Runs one composition's script in a vm sandbox with a strict fake DOM,
 * so a test can seek its timeline and watch styles and derived labels
 * move. Lookups follow real DOM semantics: an id or class absent from
 * the markup returns null / an empty list instead of a fabricated
 * element, and ids listed in `missingIds` simulate a missing element.
 * This stays one function because the inventory, caches, and sandbox
 * share closure state; splitting them would thread the same maps
 * through several signatures for one harness.
 *
 * @param compositionText - Composition source text to run.
 * @param blockLabel - Name used in failure messages and script filenames.
 * @param vars - Cue variables exposed as `window.__CUTROOM__.vars`.
 * @param missingIds - Ids whose lookup must return null.
 * @param scopedVars - HyperFrames-scoped variables returned by
 *   `window.__hyperframes.getVariables()`; defaults to an empty
 *   scope, so scripts fall back to `__CUTROOM__.vars` exactly as a
 *   host without per-mount overrides would resolve. Passing scoped
 *   values distinct from `vars` exposes any block that wrongly
 *   reads the Cutroom cue vars instead of the scoped ones.
 * @param boundTextOverrides - Cue-bound text by `data-var-text` id,
 *   seeded instead of the authored fallback, as the host binding
 *   would leave the element before the first seek.
 * @returns The registered timeline and the fake elements it wrote to.
 */
export function loadTimelineFromCompositionText(
  compositionText: string,
  blockLabel: string,
  vars: Readonly<Record<string, unknown>>,
  missingIds: ReadonlySet<string> = new Set<string>(),
  scopedVars: Readonly<Record<string, unknown>> = {},
  boundTextOverrides: Readonly<Record<string, string>> = {},
): LoadedTimeline {
  const scripts = [...compositionText.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (match) => match[1] ?? '',
  );
  expect(scripts.length, blockLabel).toBeGreaterThan(0);
  const markupElements = markupElementsOf(compositionText);
  const markupById = new Map<string, MarkupElement>();
  for (const element of markupElements) {
    if (element.id !== undefined && !markupById.has(element.id)) {
      markupById.set(element.id, element);
    }
  }

  // The one shared cache (finding 4): both lookup paths resolve a
  // markup element through this map, so id and class access to the
  // same node can never diverge onto two fake objects.
  const fakeByMarkupElement = new Map<MarkupElement, FakeElement>();
  const elementsById = new Map<string, FakeElement>();
  const elementsBySelector = new Map<string, FakeElement[]>();
  const fakeElementFor = (markupElement: MarkupElement): FakeElement => {
    const existing = fakeByMarkupElement.get(markupElement);
    if (existing !== undefined) {
      return existing;
    }
    const element = makeFakeElement(markupElement, boundTextOverrides);
    fakeByMarkupElement.set(markupElement, element);
    if (markupElement.id !== undefined && !missingIds.has(markupElement.id)) {
      elementsById.set(markupElement.id, element);
    }
    return element;
  };

  const documentStub = {
    getElementById: (id: string): FakeElement | null => {
      if (missingIds.has(id)) {
        return null;
      }
      const markupElement = markupById.get(id);
      return markupElement === undefined ? null : fakeElementFor(markupElement);
    },
    querySelectorAll: (selector: string): FakeElement[] => {
      const existing = elementsBySelector.get(selector);
      if (existing !== undefined) {
        return existing;
      }
      // Single-class selectors and the `[data-var-text]` bound-text
      // selector are used by the starter scripts; anything else
      // matches nothing, as an unsupported selector would in a real
      // page that never carries it.
      const created =
        selector === '[data-var-text]'
          ? markupElements
              .filter((element) => element.dataVarText !== '')
              .map((element) => fakeElementFor(element))
          : !selector.startsWith('.')
            ? []
            : markupElements
                .filter((element) => element.classes.includes(selector.slice(1)))
                .map((element) => fakeElementFor(element));
      elementsBySelector.set(selector, created);
      return created;
    },
    querySelector: (selector: string): FakeElement | null => {
      const matches = documentStub.querySelectorAll(selector);
      return matches[0] ?? null;
    },
  };

  const sandbox: Record<string, unknown> = { document: documentStub };
  sandbox.window = sandbox;
  sandbox.__CUTROOM__ = { vars };
  sandbox.__hyperframes = { getVariables: (): Record<string, unknown> => ({ ...scopedVars }) };
  for (const script of scripts) {
    runInNewContext(script, sandbox, { filename: `${blockLabel}/index.html` });
  }
  const timelines = sandbox.__timelines as Record<string, LoadedTimeline['timeline']> | undefined;
  const compositionId = /data-composition-id="([^"]+)"/.exec(compositionText)?.[1] ?? '';
  const timeline = timelines?.[compositionId];
  if (timeline === undefined) {
    throw new Error(`expected a timeline registered as ${compositionId} for ${blockLabel}`);
  }
  const allElements = [...fakeByMarkupElement.values()];
  const elementsByDataVarText = new Map<string, FakeElement>();
  for (const element of allElements) {
    if (element.dataVarText !== '' && !elementsByDataVarText.has(element.dataVarText)) {
      elementsByDataVarText.set(element.dataVarText, element);
    }
  }
  return { timeline, elementsById, elementsBySelector, elementsByDataVarText, allElements };
}

/**
 * Runs one starter block's script through {@link loadTimelineFromCompositionText}.
 *
 * @param block - Starter block whose script runs.
 * @param vars - Cue variables exposed as `window.__CUTROOM__.vars`.
 * @param missingIds - Ids whose lookup must return null.
 * @param scopedVars - HyperFrames-scoped variables from `getVariables()`.
 * @param boundTextOverrides - Cue-bound text by `data-var-text` id.
 * @returns The registered timeline and the fake elements it wrote to.
 */
export function loadBlockTimeline(
  block: LoadedBlock,
  vars: Readonly<Record<string, unknown>>,
  missingIds: ReadonlySet<string> = new Set<string>(),
  scopedVars: Readonly<Record<string, unknown>> = {},
  boundTextOverrides: Readonly<Record<string, string>> = {},
): LoadedTimeline {
  return loadTimelineFromCompositionText(
    compositionTextOf(block),
    block.name,
    vars,
    missingIds,
    scopedVars,
    boundTextOverrides,
  );
}
