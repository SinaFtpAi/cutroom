import { finding } from '@cutroom/core';
import { FileAccountStore, createServerApp } from '@cutroom/server';

import { EXIT_CODES } from '../commands.js';
import type { CommandContext, CommandOutcome } from '../render.js';
import { accountsFileFor } from './user.js';

/** Environment variable for the dev listen port. Default 4310. */
export const SERVE_PORT_ENV = 'CUTROOM_SERVE_PORT';

/** Environment variable for the dev listen host. Default loopback. */
export const SERVE_HOST_ENV = 'CUTROOM_SERVE_HOST';

/** Arguments of {@link serveCommand} as commander parsed them. */
export interface ServeArgs {
  /** `--dev`: file account store, no factory config needed. */
  dev?: boolean;
  /** `--config <file>`: factory config; production wiring is P9.10. */
  config?: string;
}

/** Resolved listen address for the dev server. */
export interface ServeAddress {
  /** Interface to bind; loopback unless configured otherwise. */
  host: string;
  /** Port to bind; 0 asks the OS for a free port but is not used here. */
  port: number;
}

/**
 * Resolves the listen address from the environment: the frozen
 * `serve` flags carry no host or port (section 7), so dev overrides
 * ride dedicated environment names instead of new flags.
 *
 * @param context - Run context carrying the environment.
 * @returns The host and port to bind.
 */
export function serveAddressFor(context: CommandContext): ServeAddress {
  const rawPort = context.env[SERVE_PORT_ENV];
  const parsedPort = rawPort === undefined ? Number.NaN : Number(rawPort);
  const port =
    Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 4310;
  const host = context.env[SERVE_HOST_ENV] ?? '127.0.0.1';
  return { host: host === '' ? '127.0.0.1' : host, port };
}

/**
 * `cutroom serve [--config <file>] [--dev]`: runs the factory HTTP
 * API (`@cutroom/server`) until interrupted.
 *
 * `--dev` serves with the file account store shared with
 * `cutroom user`, so `GET /api/health` answers with no database.
 * Without `--dev` the command refuses: production serving reads
 * `factory.yaml` and PostgreSQL, which land with P9.02/P9.10.
 * Interrupt (SIGINT/SIGTERM through the run signal) closes the
 * server and reports the frozen interrupted exit code 130.
 *
 * @param args - `--dev` and `--config` switches.
 * @param context - Run context (environment, workspace, signal).
 * @returns The outcome after shutdown, or the refusal finding.
 */
export async function serveCommand(
  args: ServeArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  if (args.dev !== true) {
    return {
      command: 'serve',
      findings: [
        finding('CR-E9505', {
          message: 'Serving without a database is not wired yet.',
          hint: 'Run cutroom serve --dev for the file-store dev server, or wait for the factory.yaml server (P9.10).',
        }),
      ],
    };
  }
  const { host, port } = serveAddressFor(context);
  const app = createServerApp({ store: new FileAccountStore(accountsFileFor(context)) });
  try {
    await app.listen({ host, port });
  } catch (error) {
    await app.close().catch(() => undefined);
    return {
      command: 'serve',
      findings: [
        finding('CR-E9505', {
          message: `Could not listen on ${host}:${String(port)}: ${error instanceof Error ? error.message : String(error)}`,
          hint: `Pick a free port with ${SERVE_PORT_ENV}, or stop the process using it.`,
        }),
      ],
    };
  }
  context.writeErr?.(`cutroom serve: listening on http://${host}:${String(port)} (dev)\n`);
  const signal = context.signal;
  if (signal !== undefined) {
    // Park until the host interrupts (Ctrl-C aborts this signal in
    // main.ts); a signal that is already aborted closes at once.
    await new Promise<void>((resolvePromise) => {
      if (signal.aborted) {
        resolvePromise();
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          resolvePromise();
        },
        { once: true },
      );
    });
  }
  await app.close();
  return {
    command: 'serve',
    result: { host, port, dev: true, stopped: true },
    findings: [],
    humanLines: [`cutroom serve: stopped (http://${host}:${String(port)})`],
    exitCode: EXIT_CODES.interrupted,
  };
}
