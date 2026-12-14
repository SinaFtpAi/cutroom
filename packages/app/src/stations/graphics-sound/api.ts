import { createStationDirectChangeClient } from '../rough-cut/api.js';
import type {
  DirectChangeResult,
  StationDirectChange,
  StationDirectChangeClient,
  StationDirectChangeClientOptions,
} from '../rough-cut/api.js';

/**
 * The graphics-sound view of the station direct-change API (task
 * P10.08, split c): the cue toggle rides the same frozen
 * `POST /api/stations/:id/direct-change` route as the rough-cut
 * nudge, so this folder reuses the one client from
 * `../rough-cut/api.js` instead of duplicating its envelope
 * handling, and names it for this station.
 */

/**
 * The direct-change calls the graphics-sound station makes.
 */
export type GraphicsSoundApi = StationDirectChangeClient;

/**
 * Options for {@link createGraphicsSoundApiClient}.
 */
export type GraphicsSoundApiClientOptions = StationDirectChangeClientOptions;

/**
 * Creates the graphics-sound direct-change client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The direct-change client.
 */
export function createGraphicsSoundApiClient(
  options: GraphicsSoundApiClientOptions,
): GraphicsSoundApi {
  return createStationDirectChangeClient(options);
}

export type { DirectChangeResult, StationDirectChange };
