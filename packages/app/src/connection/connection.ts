/**
 * The global connection state (task P10.01): one small store the
 * event stream client writes and the layout reads, so the connection
 * badge is the same everywhere and updates without a reload.
 */

/**
 * How the app stands towards the server right now.
 */
export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'closed';

/**
 * The shared connection store.
 */
export interface ConnectionStore {
  /** The current state. */
  getState(): ConnectionState;
  /**
   * Sets the state and notifies subscribers when it changed.
   *
   * @param state - The new state.
   */
  setState(state: ConnectionState): void;
  /**
   * Registers a listener for state changes.
   *
   * @param listener - Called with the new state on every change.
   * @returns A function that removes the listener.
   */
  subscribe(listener: (state: ConnectionState) => void): () => void;
}

/**
 * Creates a connection store starting in `connecting`, because the
 * app connects to the event stream on load.
 *
 * @returns The empty store.
 */
export function createConnectionStore(): ConnectionStore {
  let state: ConnectionState = 'connecting';
  const listeners = new Set<(state: ConnectionState) => void>();
  return {
    getState: () => state,
    setState: (nextState) => {
      if (nextState === state) {
        return;
      }
      state = nextState;
      for (const listener of listeners) {
        listener(state);
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
