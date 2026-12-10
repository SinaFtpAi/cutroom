/**
 * Progress events a run emits so a long render can show one updating
 * line, or stream JSON lines with `--json` (quality section 2).
 *
 * The executor emits `node-start` before a node executes, `node-end`
 * after its outputs are published, and `node-progress` whenever the node
 * reports frame progress: a node reports through its context logger with
 * numeric `framesDone` and `framesTotal` meta, for example
 * `log.info('frame progress', { framesDone: 5, framesTotal: 10 })`, and
 * the executor forwards that pair as the progress event (and repeats the
 * last pair on the end event). Counts are integer frames (constitution
 * C3); seconds never appear in an event.
 */

/**
 * One event of a run: a node started, reported frame progress, or
 * ended. `framesDone` and `framesTotal` only appear on progress and
 * end events, counting integer frames (constitution C3).
 */
export interface ProgressEvent {
  /** Discriminant naming what just happened to a node. */
  type: 'node-start' | 'node-progress' | 'node-end';
  /** Node id the event is about. */
  nodeId: string;
  /** Frames finished so far, on progress and end events. */
  framesDone?: number;
  /** Total frames the node expects, on progress and end events. */
  framesTotal?: number;
}

/**
 * Receiver for progress events, supplied by the CLI renderer.
 */
export interface ProgressSink {
  /**
   * Records one progress event.
   *
   * @param event - The event to record.
   */
  emit(event: ProgressEvent): void;
}
