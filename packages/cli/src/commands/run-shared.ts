/** Finding code for a run target path or source file that does not exist. */
export const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for an invalid run option, such as a job count below one. */
export const RUN_ARGUMENT_CODE = 'CR-E4305';
/** Finding code for a malformed command line (the frozen usage code). */
export const USAGE_FINDING_CODE = 'CR-E8001';
/**
 * Finding code for a `--from` ancestor whose recomputed cache key no
 * longer matches its recorded key (or whose output bytes no longer
 * verify): the same target-invalid code graph selection raises for
 * unsatisfied ancestors, so a stale slice reads as one refusal.
 */
export const STALE_ANCESTOR_CODE = 'CR-E4204';
/** Finding code for a file that cannot be written. */
export const FILE_IO_CODE = 'CR-E8004';
/**
 * Info code for a run stopped at a human gate: exit code 3
 * (architecture section 7) carries no error, so the outcome reports
 * the waiting node with this registered finding instead.
 */
export const HUMAN_GATE_INFO_CODE = 'CR-I4307';
/**
 * Warning code for a story node kind with no implementation yet that
 * this run passes through unchanged (fix round, finding 3): emitted by
 * the run command itself per skipped kind, so it survives node caching.
 */
export const PASS_THROUGH_WARNING_CODE = 'CR-W4308';
/**
 * Warning code for a preset camera anchor the compiled punch cannot
 * honour yet (fix round, finding 7): the base story preset sets
 * `camera.anchor: head`, and compiled shots anchor on the centre.
 * Anchor only: layouts never warn, because both base presets always
 * ship their empty layout ids (round 4, finding 3).
 */
export const CAMERA_ANCHOR_WARNING_CODE = 'CR-W4309';
/** Finding code for a pass-through kind the preset or edit requests. */
export const PASS_THROUGH_REQUESTED_CODE = 'CR-E4401';
/** Finding code for an internal pass-through wiring failure. */
export const INTERNAL_ERROR_CODE = 'CR-E0003';

/**
 * Stable run id: one resumed run per edit, under `.cutwright/runs/`.
 * Reuse stays safe across invocations because the executor only
 * reuses a done node whose recomputed cache key (params, input
 * hashes, tool versions) equals the recorded key, and `--no-cache`
 * disables reuse outright (fix round, finding 3).
 */
export const RUN_ID = 'run-current';

/** Dummy head-track content the punch centre anchors never read. */
export const DUMMY_HEAD_TRACK_JSON =
  '{"version":1,"frames":[{"frame":0,"x_share":0.5,"y_share":0.5}]}\n';

/**
 * Minimum gap between two human progress repaints of one node, in
 * milliseconds, so frame callbacks cannot bury the terminal while the
 * line still updates at most twice a second (quality section 2 rule 5).
 */
export const PROGRESS_REPAINT_INTERVAL_MS = 500;

/**
 * Coarse pre-run time allowances for the plan summary (quality section 2
 * rule 4): a fixed cost per node plus half the edited timeline length.
 * Bench-calibrated ETAs live in the server scheduler (P9.04); this floor
 * tells a user the order of magnitude before heavy work starts.
 */
export const ESTIMATE_SECONDS_PER_NODE = 2;
/** Seconds of estimate added per second of edited timeline. */
export const ESTIMATE_SECONDS_PER_TIMELINE_SECOND = 0.5;
