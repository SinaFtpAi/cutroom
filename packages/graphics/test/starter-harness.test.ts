import { describe, expect, it } from 'vitest';

import { numberFromPersianText } from './starter-harness.js';
import { loadTimelineFromCompositionText } from './starter-vm-harness.js';

/**
 * Regression pins for the starter harness itself (task P5.11 fix round,
 * findings 4 and 6): `numberFromPersianText` must read Arabic-Indic
 * digits as well as Persian ones, and the fake DOM must hand back one
 * shared element object when a script reaches the same markup node by
 * id and by class. No starter block currently uses both paths on one
 * node, so the identity pin drives a synthetic composition through the
 * same loader the block suites use.
 */
describe('starter harness helpers (P5.11)', () => {
  it('reads Persian, Arabic-Indic, and Latin digits back to numbers', () => {
    expect(numberFromPersianText('۷۰٪')).toBe(70);
    // Arabic-Indic digits U+0667 U+0660, as a cue label could carry.
    expect(numberFromPersianText('٧٠٪')).toBe(70);
    expect(numberFromPersianText('70%')).toBe(70);
    expect(numberFromPersianText('بدون عدد')).toBeNaN();
  });

  it('shares one fake element between id and class lookups of one node', () => {
    const compositionText = [
      '<div data-composition-id="synthetic-shared-node"></div>',
      '<div id="shared-node" class="shared-node">متن</div>',
      '<script>',
      "const byId = document.getElementById('shared-node');",
      "const byClass = document.querySelectorAll('.shared-node')[0];",
      "window.__timelines = { 'synthetic-shared-node': {",
      '  duration: () => 1,',
      '  seek: (timeSeconds) => { byId.style.opacity = String(timeSeconds); },',
      '} };',
      '</script>',
    ].join('\n');
    const harness = loadTimelineFromCompositionText(compositionText, 'synthetic', {});
    harness.timeline.seek(0.5);
    const byId = harness.elementsById.get('shared-node');
    const byClass = harness.elementsBySelector.get('.shared-node')?.[0];
    expect(byClass).toBe(byId);
    expect(byClass?.style.opacity).toBe('0.5');
  });
});
