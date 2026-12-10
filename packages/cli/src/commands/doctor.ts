import { spawn } from 'node:child_process';
import { join } from 'node:path';

import { finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';

import type {
  CommandContext,
  CommandOutcome,
  SetupCheckOutput,
  SetupCheckRunner,
} from '../render.js';

/** Finding code for a required tool setup.sh reports missing or too old. */
const REQUIRED_TOOL_CODE = 'CR-E9001';
/** Finding code for a setup check that could not run or could not be read. */
const CHECK_FAILED_CODE = 'CR-E9002';
/** Finding code for an optional tool that is not available. */
const OPTIONAL_TOOL_CODE = 'CR-I9001';
/** Finding code noting `--fix` repairs nothing in this stub. */
const FIX_STUB_CODE = 'CR-I9002';

/**
 * One tool record as parsed from `setup.sh --check-only --json`, after the
 * boundary guard has checked every field's type.
 */
interface SetupTool {
  /** Whether the tool meets its minimum version. */
  ok: boolean;
  /** Detected version, or null when the tool was not found. */
  version: string | null;
  /** Minimum version Cutroom needs. */
  minimum: string;
  /** Exact install command for this tool on Ubuntu. */
  installHint: string;
  /** Whether Cutroom cannot work without this tool. */
  required: boolean;
}

/**
 * The parsed setup-check document: the overall verdict and every tool.
 */
interface SetupCheckDocument {
  /** Whether every required tool meets its minimum. */
  ok: boolean;
  /** Tool records keyed by tool name, in setup.sh's fixed order. */
  tools: Record<string, SetupTool>;
}

/**
 * Whether an unknown value is a plain string-keyed record.
 *
 * @param value - Value to test.
 * @returns True for a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses and validates one `setup.sh --check-only --json` stdout document
 * at this boundary. Anything unexpected yields undefined so the caller
 * reports one `CR-E9002` instead of trusting half-shaped output.
 *
 * @param stdout - Raw stdout of the setup check (one JSON object).
 * @returns The validated document, or undefined when it does not parse.
 */
function parseSetupCheck(stdout: string): SetupCheckDocument | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.ok !== 'boolean' || !isRecord(parsed.tools)) {
    return undefined;
  }
  const tools: Record<string, SetupTool> = {};
  for (const [toolName, toolValue] of Object.entries(parsed.tools)) {
    if (!isRecord(toolValue)) {
      return undefined;
    }
    const version = toolValue.version;
    if (
      typeof toolValue.ok !== 'boolean' ||
      (version !== null && typeof version !== 'string') ||
      typeof toolValue.minimum !== 'string' ||
      typeof toolValue.installHint !== 'string' ||
      typeof toolValue.required !== 'boolean'
    ) {
      return undefined;
    }
    tools[toolName] = {
      ok: toolValue.ok,
      version,
      minimum: toolValue.minimum,
      installHint: toolValue.installHint,
      required: toolValue.required,
    };
  }
  return { ok: parsed.ok, tools };
}

/**
 * The real setup-check runner: spawns `bash <repo>/setup.sh --check-only
 * --json` from the checkout root and captures both streams. A non-zero
 * exit is data here (setup.sh exits 1 when a required tool is missing),
 * so only spawn failures reject.
 *
 * @param context - Run context with the checkout root and environment.
 * @returns The runner to call.
 */
function defaultSetupCheckRunner(context: CommandContext): SetupCheckRunner {
  return (signal?: AbortSignal): Promise<SetupCheckOutput> =>
    new Promise<SetupCheckOutput>((resolvePromise, rejectPromise) => {
      const child = spawn('bash', [join(context.repoRoot, 'setup.sh'), '--check-only', '--json'], {
        cwd: context.repoRoot,
        env: context.env,
        ...(signal !== undefined ? { signal } : {}),
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', rejectPromise);
      child.on('close', (code: number | null) => {
        resolvePromise({ exitCode: code ?? -1, stdout, stderr });
      });
    });
}

/**
 * Runs `cutroom doctor [--fix]` (stub): executes `setup.sh --check-only
 * --json` and maps every tool it reports to a finding: required tools as
 * errors carrying setup.sh's exact install command, optional tools (the
 * GPU stack) as info, since Cutroom runs without them on the CPU fallback.
 * `--fix` is accepted and honestly reported as not repairing anything yet;
 * installing tools stays `setup.sh`'s prompted job.
 *
 * @param args - Doctor switches.
 * @param context - Run context (checkout root, environment, runner).
 * @returns The outcome: tool records, or the mapped findings.
 */
export async function doctorCommand(
  args: { fix?: boolean },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'doctor';
  const findings: Finding[] = [];
  if (args.fix === true) {
    findings.push(finding(FIX_STUB_CODE));
  }

  const runner = context.runSetupCheck ?? defaultSetupCheckRunner(context);
  let output: SetupCheckOutput;
  try {
    output = await runner(context.signal);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    findings.push(
      finding(CHECK_FAILED_CODE, {
        message: `The setup check could not run: ${detail}`,
        hint: 'Run bash setup.sh --check-only --json yourself and fix the reported problem.',
      }),
    );
    return { command, findings };
  }

  const document = parseSetupCheck(output.stdout);
  if (document === undefined) {
    findings.push(
      finding(CHECK_FAILED_CODE, {
        message: 'The setup check ran but its output was not the expected JSON.',
        hint: 'Run bash setup.sh --check-only --json yourself and fix the reported problem.',
        data: { exitCode: output.exitCode },
      }),
    );
    return { command, findings };
  }

  for (const [toolName, tool] of Object.entries(document.tools)) {
    if (tool.ok) {
      continue;
    }
    const versionText = tool.version ?? 'not found';
    const data = {
      tool: toolName,
      version: tool.version,
      minimum: tool.minimum,
      required: tool.required,
    };
    if (tool.required) {
      findings.push(
        finding(REQUIRED_TOOL_CODE, {
          message: `${toolName} is missing or below version ${tool.minimum} (found ${versionText}).`,
          hint: tool.installHint,
          data,
        }),
      );
    } else {
      findings.push(
        finding(OPTIONAL_TOOL_CODE, {
          message: `${toolName} is not available (version ${versionText}, minimum ${tool.minimum}).`,
          hint: tool.installHint,
          data,
        }),
      );
    }
  }

  const toolCount = Object.keys(document.tools).length;
  return {
    command,
    result: { ok: document.ok, tools: document.tools },
    findings,
    humanLines: [`Checked ${String(toolCount)} tools.`],
  };
}
