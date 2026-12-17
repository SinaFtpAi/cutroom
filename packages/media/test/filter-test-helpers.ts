import { expect } from 'vitest';

/**
 * Runs a filter builder call that must be rejected and asserts it throws a
 * `CutwrightError` finding with code `CR-E3003` (the media validation code
 * from task P2.03) plus a non-empty message and hint, per constitution C4.
 *
 * The check is structural (finding shape) rather than an `instanceof` test
 * so this helper does not need a runtime import of `@cutwright/core`.
 *
 * @param run - The builder call expected to throw.
 */
export function expectFilterArgumentError(run: () => unknown): void {
  let caught: unknown;
  try {
    run();
  } catch (error: unknown) {
    caught = error;
  }
  expect(caught, 'builder call should throw').toBeInstanceOf(Error);
  const finding = (caught as { finding?: { code?: unknown; message?: unknown; hint?: unknown } })
    .finding;
  expect(finding?.code).toBe('CR-E3003');
  expect(typeof finding?.message).toBe('string');
  expect((finding?.message as string).length).toBeGreaterThan(0);
  expect(typeof finding?.hint).toBe('string');
  expect((finding?.hint as string).length).toBeGreaterThan(0);
}
