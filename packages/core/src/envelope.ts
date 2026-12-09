import type { Finding } from './findings.js';

/**
 * The single JSON shape every `cutroom --json` command prints (architecture
 * section 4): success flag, the command that ran, the Cutroom version, how
 * long it took in milliseconds, an optional typed `result`, and every
 * finding raised on the way. The `result` stays absent on failure paths
 * that produce no value, rather than being present-but-empty.
 */
export interface Envelope<T> {
  ok: boolean;
  command: string;
  version: string;
  durationMs: number;
  result?: T;
  findings: Finding[];
}
