import { CutwrightError, finding } from '@cutwright/core';

import { hyperframesProcessFinding } from './registry-lint.js';
import type {
  CatalogOutcome,
  CatalogRunner,
  CatalogSearchOptions,
  SearchCatalogResult,
} from './registry-types.js';
import { INVALID_VALUE_CODE } from './registry-types.js';

/**
 * Searches the HyperFrames registry catalog for `cutwright blocks
 * search` (task P5.14): the injected runner wraps
 * `hyperframes catalog`, which answers offline from its cached
 * manifest on the local `words` tier. The on-device meaning tier
 * downloads a model once, so it runs only when the caller opts in
 * with `onDevice: true`; the default never touches the network.
 *
 * @param query - Search words, such as `lower third`.
 * @param runner - Catalog searcher; the CLI supplies the real one.
 * @param options - Tier choice; `onDevice` defaults to false.
 * @returns The answered tier with its items, or the findings that stopped the search.
 */
export async function searchCatalog(
  query: string,
  runner: CatalogRunner,
  options: CatalogSearchOptions = {},
): Promise<SearchCatalogResult> {
  const onDevice = options.onDevice === true;
  if (query.trim() === '') {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: 'Catalog search query is empty.',
          hint: 'Pass search words in English, for example: cutwright blocks search "lower third".',
          data: { query },
        }),
      ],
    };
  }
  let outcome: CatalogOutcome;
  try {
    outcome = await runner(query, { onDevice });
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { ok: false, findings: [error.finding] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    outcome = { status: 'failed', detail };
  }
  if (outcome.status === 'failed') {
    return {
      ok: false,
      findings: [
        hyperframesProcessFinding(
          'hyperframes catalog',
          'for the catalog search',
          outcome,
          'Run cutwright blocks search again; the words tier works offline from the cached catalog manifest, so only the on-device tier needs the network.',
        ),
      ],
    };
  }
  return {
    ok: true,
    query,
    tier: outcome.tier,
    total: outcome.total ?? outcome.items.length,
    items: outcome.items,
  };
}
