/**
 * The queue module (task P10.11): the jobs API client, the pure
 * queue rules and the Queue page. Integration re-exports these
 * from the package entry (`src/index.ts`) when it wires the
 * route.
 */
export { createQueueApiClient } from './api.js';
export type { QueueApi, QueueApiClientOptions } from './api.js';
export {
  findMissingQueueKeys,
  queueCatalogues,
  queueEnglishMessages,
  queuePersianMessages,
  translateQueue,
} from './messages.js';
export type { QueueMessageKey } from './messages.js';
export { QueuePage } from './QueuePage.js';
export type { QueuePageProps } from './QueuePage.js';
export {
  applyJobStreamEvent,
  canCancelJob,
  groupJobsByPool,
  jobEtaText,
  jobPriorityText,
  jobStateForStreamState,
  poolLabelKey,
  queuePositionText,
  sortQueueJobs,
} from './queue.js';
export type { QueuePoolGroup } from './queue.js';
export { JOB_POOLS } from './types.js';
export type { JobPool, JobState, QueueJob } from './types.js';
