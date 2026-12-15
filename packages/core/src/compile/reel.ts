import type { Plan } from '../graph.js';
import type { NodeKindRegistry } from '../registry.js';
import type { CompileShapeEntry } from './story.js';

/**
 * The declared reel graph (architecture section 5), as data.
 *
 * A reel runs the full pipeline: the takes gate (`match-takes`, then
 * the human-gate `picks`) after alignment and before the cut plan, the
 * matte chain (`matte`, `head-track`) after the base and before the
 * camera, and the reel finish of task P6.09: `mix`, `loudness` and
 * `encode` (the P6.05 export node) replace the story finish of
 * `audio-chain` and `encode-final` (task P3.08 review, finding 8; R-15
 * in `plan/decisions.md`). `finish` joins only when the preset sets a
 * `look.finish` key, and `voice-enhance` only when the preset names its
 * engine; `declaredShape` in `../compile.ts` applies both filters and
 * drops `matte` when the preset disables it. `overlay` is registered
 * as a real kind but no declared shape plans it yet: neither the edit
 * nor the preset schema carries a card image or timing for it, so
 * planning it would wire a card input from an invented path.
 *
 * The list is spelled out instead of derived from the story list so a
 * story-finish change can never drift into the reel plan, and so the
 * reel order the compiler wires is one reviewable table.
 */
export const compileReelShape: readonly CompileShapeEntry[] = [
  { id: 'ingest:source-A', kind: 'ingest' },
  { id: 'transcribe:source-A', kind: 'transcribe' },
  { id: 'align:source-A', kind: 'align' },
  { id: 'match-takes', kind: 'match-takes' },
  { id: 'picks', kind: 'picks' },
  { id: 'cut-plan', kind: 'cut-plan' },
  { id: 'cut-reel', kind: 'cut-reel' },
  { id: 'punch', kind: 'punch' },
  { id: 'voice-clean', kind: 'voice-clean' },
  { id: 'voice-enhance', kind: 'voice-enhance' },
  { id: 'tighten', kind: 'tighten' },
  { id: 'grade', kind: 'grade' },
  { id: 'finish', kind: 'finish' },
  { id: 'base', kind: 'base' },
  { id: 'matte', kind: 'matte' },
  { id: 'head-track', kind: 'head-track' },
  { id: 'camera', kind: 'camera' },
  { id: 'reframe', kind: 'reframe' },
  { id: 'captions', kind: 'captions' },
  { id: 'cues', kind: 'cues' },
  { id: 'compose-layers', kind: 'compose-layers' },
  { id: 'render-layer', kind: 'render-layer' },
  { id: 'composite', kind: 'composite' },
  { id: 'music', kind: 'music' },
  { id: 'sfx', kind: 'sfx' },
  { id: 'mix', kind: 'mix' },
  { id: 'loudness', kind: 'loudness' },
  { id: 'encode', kind: 'encode' },
  { id: 'export-qa', kind: 'export-qa' },
  { id: 'cue-qa', kind: 'cue-qa' },
  { id: 'stills', kind: 'stills' },
  { id: 'contact-sheet', kind: 'contact-sheet' },
  { id: 'cover', kind: 'cover' },
  { id: 'review-pack', kind: 'review-pack' },
];

/**
 * One heavy step of a compiled plan, as the plan summary reports it
 * before any work starts (task P6.09, quality section 2 rule 4): the
 * node id and kind plus the machine-guard declaration its kind carries.
 */
export interface PlanHeavyStep {
  /** Node id from the compiled plan, such as `composite`. */
  nodeId: string;
  /** Node kind name, such as `composite`. */
  kind: string;
  /** Declared per-process memory budget in megabytes. */
  memoryMb: number;
  /** GPU lock requirement, when the kind declares one. */
  gpu?: 'required' | 'optional';
  /** Concurrent 4K decoders the kind reserves, when it declares any. */
  decoders4k?: number;
}

/**
 * Plan-level machine summary shown before a run starts (task P6.09):
 * the step count, the heavy steps with their resource declarations, and
 * the peak per-process memory reservation of the plan. The peak is the
 * largest declared node budget, not a sum: the executor's memory
 * budget is `peak * jobs`, so summing every node (including light and
 * cached nodes) overstated a reel plan by tens of gigabytes (fix
 * round, finding 5). The time estimate stays `null`: no kind declares
 * a time budget yet, so a number here would be invented (proposed root
 * ruling, P6.09 fix round). Disk estimates stay with the run command,
 * which knows the source file sizes.
 */
export interface PlanSummary {
  /** Number of nodes in the plan. */
  nodeCount: number;
  /** Nodes whose kind declares `resources.heavy`, in plan order. */
  heavySteps: PlanHeavyStep[];
  /** Peak per-process memory reservation across plan nodes, in megabytes. */
  estimatedMemoryMb: number;
  /**
   * Estimated run time in seconds, or `null` when no kind declares a
   * time budget to derive one from (task P6.09 fix round, finding 5).
   */
  estimatedTimeSeconds: number | null;
}

/**
 * Summarizes a compiled plan for the plan and run summaries (task
 * P6.09): lists every heavy step with the machine guard its kind
 * declares and reports the peak per-node memory reservation, not a
 * sum across nodes (fix round, finding 5). Kinds the registry does not
 * know contribute 0 MB and no heavy step, so a hand-built plan still
 * summarizes without throwing; compiled plans always resolve every
 * kind against their registry.
 *
 * @param plan - Plan to summarize, in any node order.
 * @param registry - Registry the plan's kinds resolve against, normally
 *   the run registry for a run and `plannedRegistry` for `plan`.
 * @returns The plan summary.
 */
export function summarizePlan(plan: Plan, registry: NodeKindRegistry): PlanSummary {
  const heavySteps: PlanHeavyStep[] = [];
  let estimatedMemoryMb = 0;
  for (const node of plan.nodes) {
    const kind = registry.get(node.kind);
    if (kind === undefined) {
      continue;
    }
    estimatedMemoryMb = Math.max(estimatedMemoryMb, kind.resources.memoryMb);
    if (kind.resources.heavy === true) {
      heavySteps.push({
        nodeId: node.id,
        kind: node.kind,
        memoryMb: kind.resources.memoryMb,
        ...(kind.resources.gpu === undefined ? {} : { gpu: kind.resources.gpu }),
        ...(kind.resources.decoders4k === undefined
          ? {}
          : { decoders4k: kind.resources.decoders4k }),
      });
    }
  }
  return {
    nodeCount: plan.nodes.length,
    heavySteps,
    estimatedMemoryMb,
    estimatedTimeSeconds: null,
  };
}
