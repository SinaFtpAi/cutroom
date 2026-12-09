/**
 * A held machine lock (architecture section 9): the lock file path and the
 * release that frees it. A node holds one for the duration of its work so a
 * second heavy or GPU node waits instead of oversubscribing the machine.
 */
export interface LockHandle {
  readonly path: string;
  /**
   * Frees the lock, removing or unlocking its lock file.
   *
   * @returns A promise that resolves once the lock is free.
   */
  release(): Promise<void>;
}

/**
 * Machine-guard locks a node context may take (constitution C9).
 *
 * The executor in P1.10 implements these against the section 9 lock files:
 * one heavy node at a time across the machine, one GPU user at a time, and
 * one run per edit folder. Every acquisition is abortable, because waiting
 * for a lock is exactly when the user presses Ctrl-C.
 */
export interface Locks {
  /**
   * Takes the machine-wide heavy lock.
   *
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held heavy lock.
   */
  acquireHeavy(signal: AbortSignal): Promise<LockHandle>;
  /**
   * Takes the shared GPU lock.
   *
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held GPU lock.
   */
  acquireGpu(signal: AbortSignal): Promise<LockHandle>;
  /**
   * Takes the run lock of one edit folder, refusing a second live run.
   *
   * @param editDir - Edit folder whose run lock is taken.
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held run lock.
   */
  acquireRunLock(editDir: string, signal: AbortSignal): Promise<LockHandle>;
}
