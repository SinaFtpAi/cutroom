/**
 * Stable name of the `@cutwright/bridge` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/bridge' as const;

export {
  BRIDGE_PROTOCOL_VERSION,
  BridgeLogLineSchema,
  BridgeRequestSchema,
  BridgeResponseSchema,
} from './protocol.js';
export type { BridgeLogLine, BridgeRequest, BridgeResponse } from './protocol.js';
export {
  bridgeToolCommand,
  redactSecretValues,
  runBridgeNode,
  sanitizeToolDetail,
  sanitizeValue,
  summarizeStderrTail,
} from './runner.js';
export type { BridgeCommand, RunBridgeOptions } from './runner.js';
