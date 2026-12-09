/**
 * Stable name of the `@cutroom/bridge` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/bridge' as const;

export { BRIDGE_PROTOCOL_VERSION } from './protocol.js';
export type { BridgeLogLine, BridgeRequest, BridgeResponse } from './protocol.js';
