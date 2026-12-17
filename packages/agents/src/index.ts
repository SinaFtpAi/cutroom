/**
 * Stable name of the `@cutwright/agents` package: the agent runner, CLI
 * adapters, ladder, budgets and sandbox (P12; `plan/architecture.md`
 * section 14).
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/agents' as const;

export {
  AGENT_ADAPTER_NAMES,
  AGENT_OUTPUT_REJECTED_CODE,
  AGENT_ROLES,
  USAGE_WINDOW_KINDS,
} from './adapter.js';
export type {
  AgentAdapter,
  AgentAdapterName,
  AgentBudgets,
  AgentJob,
  AgentJobBundle,
  AgentLadder,
  AgentLadders,
  AgentMcpServer,
  AgentPauseReason,
  AgentResult,
  AgentRole,
  IssueEventInput,
  LadderStep,
  UsageWindow,
  UsageWindowKind,
} from './adapter.js';
export { sandboxPathProblem, validateAgentResult } from './result.js';
export {
  isLadderStepExhausted,
  ladderStepResetAt,
  parseAgentLadders,
  parseFactoryAgents,
  resolveLadderStep,
} from './ladder.js';
export type { FactoryAgentsConfig, LadderResolution } from './ladder.js';
export {
  isUsageWindowExhausted,
  latestUsageWindows,
  sampleUsage,
  summarizeUsageByAccount,
  usageSourcesForLadders,
  validateUsageWindow,
} from './usage.js';
export type {
  AccountUsageSummary,
  AgentUsageStore,
  UsageSampleFailure,
  UsageSampleResult,
  UsageSampleSource,
} from './usage.js';
export {
  agentRunDayKey,
  checkAgentBudgets,
  nextAgentRunDayStart,
  parseAgentBudgets,
} from './budget.js';
export type { AgentRunCounts, BudgetCheck } from './budget.js';
export {
  AGENT_LEASE_RENEW_MS,
  buildAgentJob,
  claimAndRunOneAgentJob,
  runAgentJobs,
} from './job.js';
export type {
  AgentJobInput,
  AgentJobQueue,
  AgentJobRunOutcome,
  AgentRunSummary,
  ClaimedAgentJob,
  RunAgentJobsOptions,
} from './job.js';
export { createFakeAdapter, loadFakeScenario, parseFakeScenario } from './adapters/fake.js';
export type { FakeAdapterOptions, FakeScenario, FakeScenarioChange } from './adapters/fake.js';
export { createOpencodeAdapter, parseOpencodeOutput } from './adapters/opencode.js';
export type { OpencodeAdapterOptions } from './adapters/opencode.js';
export { createCodexAdapter, parseCodexOutput } from './adapters/codex.js';
export type { CodexAdapterOptions } from './adapters/codex.js';
export { createClaudeAdapter, parseClaudeOutput } from './adapters/claude.js';
export type { ClaudeAdapterOptions } from './adapters/claude.js';
export { createAgyAdapter, parseAgyOutput } from './adapters/agy.js';
export type { AgyAdapterOptions } from './adapters/agy.js';
export { defaultCliRunner } from './adapters/cli.js';
export type { CliOutputParse, CliRunOutcome, CliRunRequest, CliRunner } from './adapters/cli.js';
export {
  AGENT_STATION_ALLOWED_FILES,
  SANDBOX_AUTHORED_FILES,
  SANDBOX_BUNDLE_DIR,
  SANDBOX_MAX_FILE_BYTES,
  SANDBOX_MAX_FILES,
  SANDBOX_MAX_TOTAL_BYTES,
  SANDBOX_TEXT_EXTENSIONS,
  agentFacingFinding,
  checkAgentOutput,
  createSandbox,
  disposeSandbox,
  isStationAllowedFile,
  listSandboxChangedFiles,
  readContainedSandboxFile,
  scanSandboxFiles,
} from './sandbox/index.js';
export type {
  AgentOutputCheckOptions,
  AgentOutputVerdict,
  AgentSandbox,
  CreateSandboxOptions,
  EditVersionRecord,
  SandboxBundleContents,
  SandboxBundleExample,
  SandboxBundleStill,
  SandboxScan,
  ScanSandboxFilesOptions,
  ScannedFile,
} from './sandbox/index.js';
