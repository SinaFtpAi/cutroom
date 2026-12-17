import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

import type {
  ChildReadyMessage,
  ChildRequest,
  ChildResponse,
  ServerChildMessage,
  SoakSetupPayload,
  SoakSetupResult,
} from './protocol.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BOOTSTRAP = join(REPO_ROOT, 'tests', 'soak', 'child-bootstrap.mjs');

/** One request body before the parent assigns its numeric id. */
type ChildRequestInput = ChildRequest extends infer Request
  ? Request extends { id: number }
    ? Omit<Request, 'id'>
    : never
  : never;

/** One pending IPC request waiting for the child's response. */
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * A real child server process running `createServerApp` over its HTTP
 * listener, escaping the test process so restart, memory and SSE checks
 * exercise a separate OS process rather than a second app object.
 */
export class SoakServerProcess {
  readonly dataDir: string;
  readonly eventLogPath: string;
  readonly #requestedPort: number;
  #child: ChildProcess | null = null;
  #port = 0;
  #pid = 0;
  #nextId = 1;
  readonly #pending = new Map<number, PendingRequest>();
  #stderr = '';

  /**
   * @param options - Data folder, persistent event-log path shared across
   *   restarts, and optional fixed TCP port (0 asks the OS for a free port).
   */
  constructor(options: { dataDir: string; eventLogPath: string; port?: number }) {
    this.dataDir = resolve(options.dataDir);
    this.eventLogPath = resolve(options.eventLogPath);
    this.#requestedPort = options.port ?? 0;
  }

  /** Base HTTP URL of the current child process. */
  get baseUrl(): string {
    return `http://127.0.0.1:${String(this.#port)}`;
  }

  /** OS process id of the current child server. */
  get pid(): number {
    return this.#pid;
  }

  /**
   * Starts a fresh server child process and waits for its ready message.
   *
   * @returns The ready port and pid.
   */
  async start(): Promise<ChildReadyMessage> {
    if (this.#child !== null) {
      throw new Error('soak server child is already running');
    }
    this.#stderr = '';
    const child = spawn(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        BOOTSTRAP,
        'server-child-main.ts',
        this.dataDir,
        this.eventLogPath,
        String(this.#requestedPort),
      ],
      {
        cwd: REPO_ROOT,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    this.#child = child;
    child.stderr?.on('data', (chunk: Buffer) => {
      this.#stderr = `${this.#stderr}${chunk.toString('utf8')}`.slice(-8000);
    });
    child.on('exit', () => {
      for (const pending of this.#pending.values()) {
        pending.reject(new Error(`soak server child exited: ${this.#stderr.trim()}`));
      }
      this.#pending.clear();
    });
    const ready = await new Promise<ChildReadyMessage>((resolveReady, rejectReady) => {
      const timeout = setTimeout(() => {
        rejectReady(new Error(`soak server child did not become ready: ${this.#stderr.trim()}`));
      }, 20_000);
      child.on('message', (raw: unknown) => {
        const message = raw as ServerChildMessage;
        if (message.type === 'ready') {
          clearTimeout(timeout);
          resolveReady(message);
          return;
        }
        const pending = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (pending !== undefined) {
          if (message.ok) {
            pending.resolve(message.result);
          } else {
            pending.reject(new Error(message.error));
          }
        }
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        rejectReady(
          new Error(
            `soak server child exited before ready (code=${String(code)}, signal=${String(signal)}): ${this.#stderr.trim()}`,
          ),
        );
      });
    });
    this.#port = ready.port;
    this.#pid = ready.pid;
    return ready;
  }

  /**
   * Sends one IPC request to the child server and waits for its response.
   *
   * @param request - Request without an id.
   * @returns The typed result.
   */
  async rpc<T>(request: ChildRequestInput): Promise<T> {
    const child = this.#child;
    if (!child?.connected) {
      throw new Error('soak server child is not connected');
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const response = await new Promise<unknown>((resolveResponse, rejectResponse) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        rejectResponse(new Error(`soak server child IPC timed out: ${request.type}`));
      }, 20_000);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timeout);
          resolveResponse(value);
        },
        reject: (error) => {
          clearTimeout(timeout);
          rejectResponse(error);
        },
      });
      child.send({ ...request, id });
    });
    return response as T;
  }

  /**
   * Runs the deterministic setup pass in the current child process.
   *
   * @param payload - Operators, projects and edits to create and draft.
   * @returns Station ids, operator ids, projects and draft evidence.
   */
  async setup(payload: SoakSetupPayload): Promise<SoakSetupResult> {
    return await this.rpc<SoakSetupResult>({ type: 'setup', payload });
  }

  /**
   * Publishes one job stream event through the real server hub.
   *
   * @param projectId - Owning project.
   * @param event - Frozen job stream payload.
   * @returns The stored sequence number.
   */
  async publishJob(projectId: string, event: Record<string, unknown>): Promise<number> {
    const result = await this.rpc<{ seq: number }>({ type: 'publish-job', projectId, event });
    return result.seq;
  }

  /**
   * Publishes one progress stream event through the real server hub.
   *
   * @param projectId - Owning project.
   * @param event - Frozen progress payload.
   * @returns The stored sequence number.
   */
  async publishProgress(projectId: string, event: Record<string, unknown>): Promise<number> {
    const result = await this.rpc<{ seq: number }>({
      type: 'publish-progress',
      projectId,
      event,
    });
    return result.seq;
  }

  /**
   * Reads the current server event-log head sequence.
   *
   * @returns Latest sequence number.
   */
  async latestEventSeq(): Promise<number> {
    const result = await this.rpc<{ latestSeq: number }>({ type: 'log-info' });
    return result.latestSeq;
  }

  /**
   * Kills the current child process and starts a new one over the same
   * data folder and event log, proving a real OS process restart.
   *
   * @returns The old and new process ids.
   */
  async restart(): Promise<{ before: number; after: number }> {
    const before = this.#pid;
    await this.#killChild();
    const ready = await this.start();
    return { before, after: ready.pid };
  }

  /**
   * Stops the child process without leaving a listener behind.
   */
  async stop(): Promise<void> {
    await this.#killChild();
  }

  /**
   * Kills the child process and waits for its exit event.
   */
  async #killChild(): Promise<void> {
    const child = this.#child;
    this.#child = null;
    if (child === null) {
      return;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const exited = new Promise<void>((resolveExit) => {
      child.once('exit', () => {
        resolveExit();
      });
    });
    child.kill('SIGKILL');
    await Promise.race([
      exited,
      new Promise<void>((resolveTimeout) => {
        setTimeout(resolveTimeout, 5000);
      }),
    ]);
    this.#port = 0;
    this.#pid = 0;
  }
}

/** Type guard for child response messages, kept for test helpers. */
export function isChildResponse(message: ServerChildMessage): message is ChildResponse {
  return message.type === 'response';
}
