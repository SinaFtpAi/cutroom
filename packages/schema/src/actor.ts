import { z } from 'zod';

/**
 * Who made a change on the factory server (`plan/architecture.md` section
 * 11): a person (`user:<id>`), an agent run (`agent:<run id>`), the server
 * itself (re-plans, invalidation, intake) or an import (`cutwright import`).
 *
 * The same string fills `edit_versions.author`, `actions.actor` and
 * `station_events.actor`, so one type serves the API, the database rows
 * and the app.
 */
export type Actor = `user:${string}` | `agent:${string}` | 'server' | 'import';

/**
 * The accepted actor spellings. The id after `user:` or `agent:` must be
 * non-empty and carry no whitespace, so an actor never prints ambiguously
 * in an event log line.
 */
const ACTOR_PATTERN = /^(?:user:\S+|agent:\S+|server|import)$/u;

/**
 * Type guard for {@link Actor}: true when `value` is one of the four
 * actor shapes.
 *
 * @param value - Any value read from a request, a row or a file.
 * @returns Whether `value` is a well-formed actor string.
 */
export function isActor(value: unknown): value is Actor {
  return typeof value === 'string' && ACTOR_PATTERN.test(value);
}

/**
 * zod schema for {@link Actor}; parses to the narrowed template type.
 */
export const ActorSchema = z
  .custom<Actor>(isActor, { error: 'Expected user:<id>, agent:<run id>, server or import.' })
  .describe('Who made the change: user:<id>, agent:<run id>, server or import.');
