/**
 * Finding codes raised by the action registry and its bindings (P12.08).
 * They live in the P12 reserved CR-E93xx block (`plan/tasks/P12.md`).
 */

/** Raised when a request names an action that is not in the registry. */
export const ACTION_UNKNOWN_CODE = 'CR-E9350' as const;

/** Raised when an action input fails its strict zod schema. */
export const ACTION_INVALID_INPUT_CODE = 'CR-E9351' as const;

/** Raised when the actor's role is below the action's minimum role. */
export const ACTION_ROLE_CODE = 'CR-E9352' as const;

/** Raised when an agent tries an action people only may perform. */
export const ACTION_AGENT_FORBIDDEN_CODE = 'CR-E9353' as const;

/** Raised when a destructive or publish action lacks a person's confirmation. */
export const ACTION_CONFIRMATION_CODE = 'CR-E9354' as const;

/** Raised when confirming an action that is not waiting for confirmation. */
export const ACTION_CONFIRMATION_STATE_CODE = 'CR-E9355' as const;

/** Raised when an action plan or handler cannot run. */
export const ACTION_EXECUTION_CODE = 'CR-E9356' as const;
