# Cutroom architecture

The frozen shape of the system. Task P1.01 writes the types below as compiling stubs before any feature work, so
every lane builds against the same interfaces. Changing anything marked **frozen** needs a root ruling recorded in
`decisions.md` and a version bump of the affected schema.

## 1. Stack (pinned in P0)

| Concern | Choice | Notes |
|---|---|---|
| Runtime | Node 22 LTS, TypeScript 5.x `strict` | ESM only |
| Workspace | pnpm workspaces, `pnpm -r` scripts | lockfile committed |
| Schemas | zod 4 (`z.toJSONSchema`) | one source of truth for TS types and JSON Schema |
| CLI | `commander` | one command per file |
| Tests | vitest (unit, contract, golden), Playwright (preview, check), fast-check (property) | |
| Lint and format | ESLint `typescript-eslint` strict-type-checked, Prettier | zero warnings allowed |
| YAML | `yaml` (eemeli) with source positions | findings carry line and column |
| Logging | `pino` to file, human renderer to terminal | |
| Hashing | Node `crypto` SHA-256 | no native deps |
| Graphics | HyperFrames, exact version pinned (start from 0.10.27 after P0.05 proves it) | Apache-2.0, keep NOTICE |
| Browser | the Chromium HyperFrames manages, or Playwright's chromium, headless, `--disable-gpu` default | |
| Media | system ffmpeg and ffprobe, minimum version set in P0.04 | called as programs |
| Python | uv workspace, Python 3.12, pydantic 2, pytest, ruff, mypy `--strict` | existing tools move here |
| Docs | Markdown in `docs/`, reference pages generated from schemas and the finding registry | |

## 2. Repo layout (frozen)

```
cutroom/
  package.json  pnpm-workspace.yaml  tsconfig.base.json  eslint.config.js  .prettierrc
  setup.sh                      # one-command setup (F-13)
  packages/
    schema/       zod schemas and generated JSON Schemas; no runtime deps besides zod and yaml
    core/         errors and findings, preset resolution, timeline, spec compiler, graph, cache, executor, run state
    media/        ffprobe, filtergraph builder, encoders, frame server, audio helpers, machine guards
    bridge/       Python node runner, protocol types, contract tests
    text/         Persian text rules, bidi helpers, caption chunking, caption styles
    graphics/     block manifests, block registry, cue placement, composition generator, motion vocabulary
    render/       HyperFrames integration, layer render, compositor, final encode
    qa/           export QA, cue QA, frame compare, stills, contact sheets, review notes
    takes/        take matching, picks gate, picks app server
    nodes/        the built-in node kinds (thin: call into the packages above)
    cli/          the `cutroom` binary
    mcp/          the MCP server
    preview/      preview and review web apps (served by the CLI)
  py/                           # uv workspace
    cutroom_py/                 # shared: protocol models, runner entry, logging
    tools/<name>/               # transcribe, align, takepick, mattehq, matte, voiceclean, voiceenhance, segment, depth, grade, music, compose, echo (test)
  blocks/                       # built-in graphics blocks (HyperFrames compositions + block.yaml)
  presets/base/{reel,story,exports}.yaml
  assets/fonts/                 # fetched OFL fonts (Vazirmatn)
  schemas/                      # generated JSON Schemas from packages/schema
  examples/                     # small complete edits used by docs and tests
  skills/                       # agent skills shipped with Cutroom (skills.md)
  tests/fixtures/{valid,invalid,faulty,media}/  # small synthetic fixtures only (< 5 MB each)
  fixtures.manifest.yaml        # real-world fixtures: id, path under $CUTROOM_FIXTURES, sha256, what it tests
  docs/
  plan/                         # this plan, kept live (orchestration.md)
```

Package dependency direction (enforced by an ESLint import rule in P0.03): `schema` ← `core` ← (`media`, `text`,
`bridge`) ← (`graphics`, `takes`, `qa`) ← `render` ← `nodes` ← (`cli`, `mcp`, `preview`). No package imports a
package to its right.

## 3. Files users write (frozen shapes; full zod in `packages/schema`)

### 3.1 Workspace `cutroom.workspace.yaml`
```yaml
version: 1
name: studio
fixtures: ${CUTROOM_FIXTURES}        # env expansion allowed only in this key and in paths
creators: [sina, sepehr, siavash]
paths: {presets: presets, blocks: blocks}
```

### 3.2 Preset `presets/<creator>/<kind>.yaml` (kind: reel | story)
```yaml
version: 1
extends: base/reel                   # built-in base, or another workspace preset
creator: {id: sina, display_name: "سینا", handle: sina_codes}
format: {width: 1080, height: 1920, fps: 30, export: reel}
language: {ui: fa, digits: persian, latin_terms: latin}
cut: {gap_s: [0.12, 0.18], chapter_gap_s: [0.30, 0.40], handle_in_s: 0.10, handle_out_s: 0.20,
      silence_db: -40, silence_min_s: 0.12, join_fade_s: 0.008, setup_atempo: 1.0}
camera: {layouts: {F: {...}, S: {...}}, drift: {rate: 0.005, cap: 0.03}, anchor: head}
grade: {input: auto, lut: null, look: null, skin_check: true}
matte: {enabled: true, engine: mattehq, device: auto, erode_px: 2, feather_px: 1.5}
captions: {engine: hyperframes, style: band, font: Vazirmatn, weight: 800, words: [3, 5], position: {...},
           highlights: {bad: "#...", safe: "#...", blue: "#...", brand: "#..."}}
graphics: {blocks: [series/*], palette: {...}, safe_zone: reel}
sound: {voice: {clean: deepfilternet}, bed: {under_voice_lu: 13, highpass_hz: 40},
        master: {lufs: -14, true_peak: -1.5, limiter: 0.89}}
transcribe: {engine: local, align: true}       # siavash: {engine: gemini, model: google/gemini-3.8-flash}
review: {stills: [cuts, anchors, 0.5s], critic: false}
```

### 3.3 Edit spec `edit.yaml`
```yaml
version: 1
kind: reel                          # reel | story
preset: sina/reel
title: "How I made my site 20 times faster"
sources:
  - {id: A, path: footage/R15.MOV}
script: script.yaml                 # optional: numbered lines (reel); stories may omit
takes: {from: auto}                 # auto = match transcript to script; or an explicit list
choices: edit/choices.json          # written by the picks gate
segments:                           # inline list OR relative path (e.g. edit/segments.yaml)
  - {id: L01, source: A, in: 79.20, out: 83.64, setup: false, skip_before_s: 0, skip_after_s: 0,
     expect: {in: 79.20, out: 83.64}, shots: [{at: 79.20, layout: S, zoom: 1.00}, {at: 82.18, zoom: 1.08}]}
markers: []                         # optional named time markers (seconds)
captions:
  overrides: {L04: [[4, "نسخه‌ی قدیمی ۷۰ تا صفحه", {highlight: {"۷۰ تا": bad}}]]}
cues:
  - {block: series/counter, at: {word: "۱۴۰۰", segment: L04}, layer: back, vars: {from: 70, to: 1400}}
  - {block: series/paper-sheet, at: {segment: L07}, layer: full}
sound:
  bed: {path: audio/music/bed.wav, section: [32.0, 64.0]}
  sfx: [{at: {word: "تست", segment: L03}, sound: click-soft, gain_db: -18}]
export: [reel, {preset: feed45}]
overrides: {}                       # deep-merged over the preset (F-02)
```
Times in user files are seconds (source time for `in`, `out`, `at`); the compiler converts them to frames once.

### 3.4 Block manifest `blocks/<group>/<name>/block.yaml`
```yaml
version: 1
name: series/counter
description: Counts from one number to another on a spoken word.
layer: [back, front]
duration: {min_s: 0.6, default: until_segment_end}
variables:
  - {id: from, type: number, default: 0, description: Start value}
  - {id: to, type: number, description: End value}
  - {id: tone, type: enum, values: [bad, safe, blue, brand], default: blue}
safe_zone: true
composition: index.html            # a HyperFrames composition reading window.__CUTROOM__ vars and timing
```

## 4. Core interfaces (frozen; TypeScript)

```ts
// packages/core/src/time.ts
export type Frame = number & { readonly __brand: 'Frame' };          // integer, >= 0
export interface Rate { num: number; den: number }                    // 30/1, 30000/1001
export function secondsToFrame(seconds: number, rate: Rate, round: 'floor' | 'ceil' | 'nearest'): Frame;
export function frameToSeconds(frame: Frame, rate: Rate): number;
export interface FrameRange { start: Frame; end: Frame }               // end exclusive

// packages/core/src/findings.ts
export type Severity = 'error' | 'warning' | 'info';
export interface Location {
  file?: string; line?: number; column?: number; keyPath?: string;   // keyPath like "cues[3].at.word"
  frame?: Frame; seconds?: number; node?: string; selector?: string;
}
export interface Finding {
  code: string;            // "CR-E1203" registry id; prefix E error, W warning, I info
  severity: Severity;
  message: string;         // one sentence, what is wrong, no jargon
  hint: string;            // one sentence, what to do
  location?: Location;
  docs?: string;           // docs/findings/<code>.md
  data?: Record<string, unknown>;
}
export class CutroomError extends Error { constructor(readonly finding: Finding, options?: { cause?: unknown }) }
export const FINDINGS: Record<string, { severity: Severity; title: string; hint: string }>;   // the registry

// packages/core/src/envelope.ts  (every --json output)
export interface Envelope<T> {
  ok: boolean; command: string; version: string; durationMs: number;
  result?: T; findings: Finding[];
}

// packages/core/src/graph.ts
export type PortType = 'video' | 'audio' | 'frames' | 'matte' | 'words' | 'timeline' | 'cues' | 'captions'
  | 'composition' | 'image' | 'json' | 'report';
export interface Asset { key: string; type: PortType; path: string; sha256: string; bytes: number;
  producedBy: { node: string; kind: string; kindVersion: string; inputs: string[] } }
export interface NodeSpec<P> { id: string; kind: string; params: P; inputs: Record<string, string /* asset key */> }
export interface NodeKind<P, O extends Record<string, PortType>> {
  kind: string; version: string;                       // bump version when output can change
  params: z.ZodType<P>;
  inputs: Record<string, PortType>; outputs: O;
  resources: { heavy?: boolean; gpu?: 'required' | 'optional'; memoryMb: number; decoders4k?: number };
  deterministic: boolean;                              // false: output hash recorded, never reused across runs
  humanGate?: boolean;                                 // run stops here until the gate's file exists
  execute(ctx: NodeContext<P>): Promise<Record<keyof O, Asset>>;
}
export interface NodeContext<P> {
  params: P; inputs: Record<string, Asset>; tmpDir: string; outDir: string;
  rate: Rate; log: Logger; signal: AbortSignal; findings: FindingSink; locks: Locks;
}
export interface Plan { nodes: NodeSpec<unknown>[]; edges: Array<[from: string, to: string]>; targets: string[] }
export interface CacheKeyInput { kind: string; kindVersion: string; params: unknown; inputs: string[] /* sha256 */;
  tools: Record<string, string> /* ffmpeg, hyperframes, python tool versions */ }
export function cacheKey(input: CacheKeyInput): string;                  // sha256 of canonical JSON

// packages/core/src/preset.ts
export interface Resolved<T> { value: T; origin: Record<string /* keyPath */, 'base' | 'creator' | 'edit' | string> }
export function resolvePreset(layers: Array<{ name: string; data: unknown }>): Resolved<Preset>;
```

Canonical JSON (frozen): keys sorted, no whitespace, numbers in shortest round-trip form, `undefined` dropped.

## 5. Node kinds (built-in, P2 to P6)

`ingest`, `proxy`, `transcribe`, `align`, `match-takes`, `picks` (human gate), `cut-plan`, `cut-reel`, `punch`,
`voice-clean`, `voice-enhance`, `tighten`, `grade`, `base`, `matte`, `head-track`, `camera`, `reframe`, `captions`,
`overlay`, `cues`, `compose-layers` (generate compositions), `render-layer`, `composite`, `music`, `sfx`, `mix`,
`loudness`, `encode`, `audio-chain`, `encode-final`, `export-qa`, `cue-qa`, `stills`, `contact-sheet`, `cover`,
`review-pack`. The compiler (`packages/core/src/compile.ts`) maps an edit spec
plus its resolved preset to a plan of these nodes; stories skip `match-takes`, `picks`, `matte`, `head-track` unless
the preset turns them on. Stories finish with `audio-chain` then `encode-final` (task P3.08); reels keep the
`mix`, `loudness`, `encode` tail until the reel encode work (P6) splits the finishes deliberately (task P3.08
review, finding 10; acceptance of this list change by root ruling R-15 in `plan/decisions.md` is still open).

## 6. Python bridge protocol (frozen)

A Python node runs as:
```
uv run --frozen --project py/tools/<tool> python -m <package>.cutroom_node <operation>
```
- **stdin:** one JSON object `{"protocol": 1, "operation": str, "params": {...}, "inputs": {name: path},
  "out_dir": str, "tmp_dir": str}`.
- **stdout:** exactly one JSON object `{"protocol": 1, "ok": bool, "outputs": {name: path}, "findings": [Finding],
  "tool_version": str}`. Nothing else is printed to stdout; logs go to stderr as JSON lines
  `{"level","msg",...}` which the runner forwards to the log.
- **exit code:** 0 with `ok: true`; 1 with `ok: false` and at least one error finding; anything else is a crash and
  becomes finding `CR-E2001` with the stderr tail attached in `data`.
- Each tool's request and response models are pydantic classes; P2.06 generates their JSON Schemas and a contract
  test compares them with the zod schemas of the same node.
- Cancellation: SIGTERM, then SIGKILL after 10 s; the tool must write outputs to `tmp_dir` and move them at the end.

## 7. CLI (frozen command names and core flags)

```
cutroom init [dir]                       create a workspace
cutroom new <reel|story> <creator> <slug>
cutroom doctor [--fix]                   check and (with --fix) repair the local setup
cutroom lint [path]                      static: schema, references, safe zones, Persian rules; < 1 s
cutroom check [path] [--at <t>...] [--snapshots]   lint + one browser session runtime audits
cutroom plan [path] [--explain] [--target <node|asset>]
cutroom run [path] [--until <node>] [--from <node>] [--force <node>] [--jobs N] [--no-cache]
cutroom render [path] [--layer back|front|wall|full] [--frames a-b]
cutroom picks [path] [--open|--read|--status]
cutroom review [path] [--open|--status|--stop]
cutroom preview [path] [--status|--stop|--list]
cutroom stills [path] --at <time|frame|cut|anchor>...
cutroom preset explain <creator>/<kind> [--key <keyPath>]
cutroom schema <workspace|preset|edit|block|cues>
cutroom blocks list|lint|add <registry-name>|new <name>
cutroom cache stats|prune [--max-size 20G] [--yes]|verify
cutroom qa [path]                        run export QA and cue QA checks
cutroom export-timeline [path] [--format otio|edl|fcpxml]
cutroom migrate <old-edit-dir>
cutroom mcp                              start the MCP server on stdio
Global: --json  --quiet  --debug  --no-color  --workspace <dir>
```
Exit codes (frozen): 0 success; 1 findings with an error, or a failed run; 2 usage error; 3 a human gate is waiting;
130 interrupted.

## 8. Run state and files inside an edit

```
<edit>/.cutroom/
  cache/                content-addressed blobs (also shared per workspace: <workspace>/.cutroom/cache)
  runs/<run-id>/        plan.json, state.json (node statuses), log.jsonl
  lock                  run lock with pid and host
<edit>/edit/            human-facing generated files: words.json, takes.yaml, choices.json, segments.yaml, timeline.json, review_notes.json
<edit>/renders/         finals and stills
```
`state.json` statuses per node: `pending | running | done | failed | waiting-human | skipped`.

## 9. Machine guards

- Heavy lock: `~/.cache/cutroom/heavy.lock` (one heavy node at a time across the machine).
- GPU lock: `~/.cache/sina-tools/gpu.lock` (shared with the existing Studio tools).
- Memory cap: each child process runs as `systemd-run --user --scope -p MemoryMax=<node.memoryMb>M
  -p MemorySwapMax=0`, falling back to `prlimit --as` when systemd user scopes are unavailable (doctor reports which).
- Disk preflight: a node declares an output size estimate; the executor refuses to start under 2x that free.
- 4K rule: a node declares `decoders4k`; the executor never runs more than one 4K decoder at a time and passes
  `-threads 2`.

## 10. Migration from Studio (what moves where)

| Studio today | Cutroom |
|---|---|
| `system/tools/<tool>` (Python) | `py/tools/<tool>` behind the bridge; their CLIs stay usable |
| `system/studio/tools/*.py` (export_qa, compare_frames, cues, review_notes, grade_check, measure_reference, shortlist, insights_map, fetch_ref, batch) | TypeScript in `packages/qa` (export_qa, cues, review_notes, compare_frames) or Python tools behind the bridge (grade_check, measure_reference); `batch` is replaced by the executor; `fetch_ref`, `shortlist`, `insights_map` move as Python tools |
| Series kit `creators/sina/series/production-ready/assets/kit/*.py` | nodes in `packages/nodes` using `media` and `bridge` |
| Series stage `engine.js`, `captions.js`, `paper.js`, `props.js`, `props3d.js` | blocks and caption styles (F-46) |
| `system/tools/takepick` app | `packages/takes` picks app (port) + `py/tools/takepick` scoring |
| `system/studio/media.py` | stays in Studio (media sync is the workspace's job, not the engine's) |
| `system/tools/foley` (MMAudio, non-commercial) | not moved (constitution C6) |
| Creator profiles `creators/*/profile/*.md` | stay in Studio; their editing values become preset keys (P9.02) |
