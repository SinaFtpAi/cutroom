/**
 * The `publish` extension point, reserved (`plan/architecture.md` section
 * 19, D-26): nothing implements it yet, and the `publications` and
 * `post_metrics` tables exist empty so later work adds no rename. The
 * shape below is the reservation; its first implementation may widen it
 * under a root ruling.
 */

/**
 * A place an export is published to (a social network, a CMS).
 */
export interface PublishTarget {
  readonly name: string;
  /** Validates an export against the target's rules before publishing. */
  prepare(request: {
    mediaSha256: string;
    caption: string;
  }): Promise<{ ok: boolean; reason?: string }>;
  /** Publishes and returns the target's id for the post. */
  publish(request: { mediaSha256: string; caption: string }): Promise<{ externalId: string }>;
  /** Reads the post's current numbers by metric name. */
  fetchMetrics(externalId: string): Promise<Readonly<Record<string, number>>>;
}
