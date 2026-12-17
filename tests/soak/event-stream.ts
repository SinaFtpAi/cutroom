import {
  BoundedEventLog,
  EventHub,
  StaticProjectMemberships,
} from '../../packages/server/src/index.js';
import type { EventViewer, Subscription } from '../../packages/server/src/index.js';

import type { SimJob } from './scenario.js';
import type { SoakEventStreamObservation } from './types.js';

/**
 * Event-stream side of the P14.04 soak simulation: one operator stays
 * subscribed across a server restart at hour 12, resumes with the last
 * received sequence number, replays events published while disconnected
 * and records any gap, resync or missed event for the row S check.
 */
export class SoakEventStream {
  readonly #operatorId: string;
  readonly #originMs: number;
  readonly #restartSeconds: number;
  readonly #log = new BoundedEventLog();
  readonly #memberships: StaticProjectMemberships;
  readonly #viewer: EventViewer;
  #hub: EventHub;
  #subscription: Subscription | null = null;
  #currentSeconds = 0;
  #disconnects = 0;
  #reconnects = 0;
  #replayedEvents = 0;
  #missedEvents = 0;
  #resyncs = 0;
  #serverRestarts = 0;
  #restartTick = -1;
  #pendingAfterSeq: number | null = null;
  #disconnectedSeq = -1;
  #restarted = false;

  /**
   * @param input - Operator viewer, project memberships, start instant and restart hour.
   */
  constructor(input: {
    operatorId: string;
    projectIds: readonly string[];
    originMs: number;
    restartSeconds: number;
  }) {
    this.#operatorId = input.operatorId;
    this.#originMs = input.originMs;
    this.#restartSeconds = input.restartSeconds;
    this.#memberships = new StaticProjectMemberships(
      new Map([[input.operatorId, [...input.projectIds]]]),
    );
    this.#viewer = { userId: input.operatorId, isAdmin: false };
    this.#hub = this.#makeHub();
  }

  /**
   * Builds one hub over the shared bounded event log.
   *
   * @returns The new hub.
   */
  #makeHub(): EventHub {
    return new EventHub({
      log: this.#log,
      memberships: this.#memberships,
      now: (): number => this.#originMs + this.#currentSeconds * 1000,
      membershipRefreshMs: 0,
    });
  }

  /**
   * Subscribes the operator before the simulation starts.
   */
  async start(): Promise<void> {
    this.#subscription = await this.#hub.subscribe(this.#viewer, (): void => undefined);
  }

  /**
   * Updates the logical clock read by the hub's event timestamps.
   *
   * @param seconds - Logical seconds since the run start.
   */
  setTime(seconds: number): void {
    this.#currentSeconds = seconds;
  }

  /**
   * Performs the one restart and any pending reconnect for this tick.
   * The client resumes from the sequence received before the restart,
   * replaying events published while it was disconnected.
   *
   * @param tick - Logical tick index.
   * @param currentSeconds - Logical seconds at the tick.
   */
  async handleTick(tick: number, currentSeconds: number): Promise<void> {
    this.setTime(currentSeconds);
    if (this.#pendingAfterSeq !== null && tick > this.#restartTick) {
      const expectedBefore = this.#log.readAfter(this.#pendingAfterSeq).events.length;
      this.#subscription = await this.#hub.subscribe(this.#viewer, (): void => undefined, {
        afterSeq: this.#pendingAfterSeq,
      });
      this.#reconnects += 1;
      this.#replayedEvents += this.#subscription.replayed;
      this.#resyncs += this.#subscription.resync ? 1 : 0;
      this.#missedEvents += Math.max(0, expectedBefore - this.#subscription.replayed);
      this.#pendingAfterSeq = null;
    }
    if (currentSeconds === this.#restartSeconds && !this.#restarted) {
      this.#restarted = true;
      this.#restartTick = tick;
      this.#disconnects += 1;
      this.#disconnectedSeq = this.#log.latestSeq;
      this.#subscription?.unsubscribe();
      this.#hub.close();
      this.#hub = this.#makeHub();
      this.#serverRestarts += 1;
      this.#pendingAfterSeq = this.#disconnectedSeq;
    }
  }

  /**
   * Publishes one job state event to the project's members.
   *
   * @param job - Job whose state changed.
   * @param state - New job state.
   */
  async publishJobState(
    job: Pick<SoakJobObservationShape, 'id' | 'projectId' | 'editId' | 'pool'>,
    state: 'queued' | 'leased' | 'done' | 'failed' | 'cancelled',
  ): Promise<void> {
    await this.#hub.publishJob(job.projectId, {
      type: 'job',
      job: job.id,
      edit: job.editId,
      pool: job.pool,
      state,
    });
  }

  /**
   * Guarantees at least one event was published while the operator was
   * disconnected on the restart tick, so reconnect replay is real.
   *
   * @param tick - Tick that just finished.
   * @param sampleJob - Any job to carry a progress event.
   */
  async finishTick(tick: number, sampleJob: SimJob | undefined): Promise<void> {
    if (
      tick !== this.#restartTick ||
      this.#disconnectedSeq < 0 ||
      this.#log.latestSeq !== this.#disconnectedSeq
    ) {
      return;
    }
    if (sampleJob === undefined) {
      return;
    }
    await this.#hub.publishProgress(sampleJob.projectId, {
      type: 'progress',
      job: sampleJob.id,
      edit: sampleJob.editId,
      node: sampleJob.nodeIds[0] ?? 'n1',
      stage: 'running',
      unit: 'frames',
    });
  }

  /**
   * Closes the subscription and hub and returns the reconnect facts.
   *
   * @returns Event-stream observation and restart count.
   */
  finish(): { eventStream: SoakEventStreamObservation; serverRestarts: number } {
    this.#subscription?.unsubscribe();
    this.#hub.close();
    return {
      eventStream: {
        disconnects: this.#disconnects,
        reconnects: this.#reconnects,
        replayedEvents: this.#replayedEvents,
        missedEvents: this.#missedEvents,
        resyncs: this.#resyncs,
      },
      serverRestarts: this.#serverRestarts,
    };
  }
}

/** Minimal job fields needed for publishing a job event. */
interface SoakJobObservationShape {
  id: string;
  projectId: string;
  editId: string;
  pool: 'heavy' | 'render' | 'light' | 'agent';
}
