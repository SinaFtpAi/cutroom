import type { IssueStore } from './store.js';

/**
 * Dependencies shared by the split issue feature modules: persistence,
 * clock and id factories. {@link IssueTable} owns one and hands it to
 * each module so the public class stays a thin facade.
 */
export interface IssueTableDeps {
  /** Where issue rows and events are stored. */
  readonly store: IssueStore;
  /** Clock used when a caller does not pass a time. */
  readonly now: () => Date;
  /** Event id factory. */
  readonly idFactory: () => string;
  /** Issue id factory. */
  readonly issueIdFactory: () => string;
}
