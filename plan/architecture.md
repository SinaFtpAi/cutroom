# Cutwright architecture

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
| Graphics | HyperFrames, exact pin on the latest stable (0.10.40 from P5.00; was 0.10.27, R-07), kept current by D-47 | Apache-2.0, keep NOTICE |
| Browser | the Chromium HyperFrames manages, or Playwright's chromium, headless, `--disable-gpu` default | |
| Media | system ffmpeg and ffprobe, minimum version set in P0.04 | called as programs |
| Python | uv workspace, Python 3.12, pydantic 2, pytest, ruff, mypy `--strict` | existing tools move here |
| Docs | Markdown in `docs/`, reference pages generated from schemas and the finding registry | |
| Server (P9) | Fastify with a zod type provider, Server-Sent Events, `@tus/server` uploads | D-20 |
| Database (P9) | PostgreSQL 17, `pg` driver, Kysely query builder, forward-only SQL migrations | D-18, D-19 |
| Passwords (P9) | argon2id (`@node-rs/argon2`) | |
| App (P10) | React, Vite, the HyperFrames player for compositions, Playwright journeys | D-20, D-29 |
| CPU inference (P8) | ONNX Runtime (MIT) by default; OpenVINO (Apache-2.0) only where `cutwright bench` shows a win | D-21 |

## 2. Repo layout (frozen)

```
cutwright/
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
    cli/          the `cutwright` binary
    mcp/          the MCP server
    db/           (P9) Postgres schema, migrations, typed queries, the job queue primitives
    agents/       (P12) agent runner, CLI adapters (opencode, codex, claude, agy, fake), ladder, budgets, sandbox
    learn/        (P13) feedback events, issue fingerprints and audit, judge, learning pass, replay tests, metrics
    server/       (P9) HTTP API, auth and roles, scheduler and pools, workers, event stream, media store, export and import
    extension-api/ (P14.09) the published, semver-versioned interfaces extensions import (re-exported from `core`)
    app/          (P10) the factory web app (was `preview/`, D-27); English and Persian, themes; talks to the server API only
  py/                           # uv workspace
    cutwright_py/                 # shared: protocol models, runner entry, logging
    tools/<name>/               # transcribe, align, takepick, mattehq, matte, voiceclean, voiceenhance, segment, depth, grade, music, compose,
                                # openverse, reference, broll, clips, echo (test)
  blocks/                       # built-in graphics blocks (HyperFrames compositions + block.yaml)
  presets/base/{reel,story,youtube,exports}.yaml
  demo/                         # (P11.13) neutral demo creators, formats and synthetic or CC0 footage (F-84)
  deploy/                       # (P9.10, P14.02) container image, compose file, systemd units, runbook
  extensions/samples/           # (P14.09) one sample extension per extension point (D-43)
  assets/fonts/                 # fetched OFL fonts (Vazirmatn)
  schemas/                      # generated JSON Schemas from packages/schema
  examples/                     # small complete edits used by docs and tests
  skills/                       # agent skills shipped with Cutwright (skills.md)
  tests/fixtures/{valid,invalid,faulty,media}/  # small synthetic fixtures only (< 5 MB each)
  fixtures.manifest.yaml        # real-world fixtures: id, path under $CUTWRIGHT_FIXTURES, sha256, what it tests
  docs/
  plan/                         # this plan, kept live (orchestration.md)
```

Package dependency direction (enforced by an ESLint import rule in P0.03): `schema` ← `core` ← (`media`, `text`,
`bridge`, `db`) ← (`graphics`, `takes`, `qa`) ← `render` ← `nodes` ← `agents` ← `learn` ← `server` ← (`cli`,
`mcp`); `extension-api` depends only on `schema` and `core`. `app` is a browser bundle that imports only `schema`
(API types). No package imports a package to its right.
P9.01 updates the ESLint rule and `scripts/test/direction.test.ts` for the new packages (D-27).

## 3. Files users write (frozen shapes; full zod in `packages/schema`)

### 3.1 Workspace `cutwright.workspace.yaml`
Examples in this file use the build machine's own workspace and creators; shipped docs, `examples/` and tests use
the neutral demo workspace (F-84, C17).
```yaml
version: 1
name: studio
fixtures: ${CUTWRIGHT_FIXTURES}        # env expansion allowed only in this key and in paths
creators: [sina, sepehr, siavash]
paths: {presets: presets, blocks: blocks}
```

### 3.2 Preset `presets/<creator>/<kind>.yaml` (kind: reel | story | youtube)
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
stations: [script, takes, rough-cut, look, captions, graphics-sound, final]   # P9.09; stories default without takes and look
nodes: {transcribe: {engine: taraneh-ct2-int8, device: auto}, matte: {engine: birefnet-lite-onnx, device: auto, keyframe_every: 3}}   # P8.01
render: {draft: {height: 720, encode: veryfast}, final: {encode: slow}}   # P8.08
```
Keys marked with a phase are added by that phase's task as additive schema changes (minor version bump, D-27).

### 3.3 Edit spec `edit.yaml`
```yaml
version: 1
kind: reel                          # reel | story | youtube (P14.01)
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
sounds: [{id: whoosh, gain_db: -12}]   # the block's <audio> elements, placed in the mix at the cue's time (F-58)
composition: index.html            # a plain HyperFrames composition; variables arrive natively (data-variable-values),
                                   # window.__CUTWRIGHT__ adds words, segments, markers and camera (P5.02)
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
export class CutwrightError extends Error { constructor(readonly finding: Finding, options?: { cause?: unknown }) }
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
  optionalInputs?: Record<string, PortType>;           // wired or omitted; hashed only when wired (R-17)
  resources: { heavy?: boolean; gpu?: 'required' | 'optional'; memoryMb: number; decoders4k?: number };
  deterministic: boolean;                              // false: output hash recorded, never reused across runs
  paramFilePaths?: (params: unknown) => string[];      // files named in params, hashed into the key (R-16, R-17)
  humanGate?: boolean;                                 // run stops here until the gate's file exists
  humanGateFile?(params: P): string | undefined;       // that file; hashed into the gate's key (R-16, R-18)
  execute(ctx: NodeContext<P>): Promise<Record<keyof O, Asset>>;
  cacheInputHashes?(params: P, inputs: Record<string, Asset>): Promise<readonly string[]>; // extra key hashes (R-16)
}
export interface NodeContext<P> {
  params: P; inputs: Record<string, Asset>; tmpDir: string; outDir: string;
  rate: Rate; log: Logger; signal: AbortSignal; findings: FindingSink; locks: Locks;
}
export interface Plan { nodes: NodeSpec<unknown>[]; edges: Array<[from: string, to: string]>; targets: string[] }
export interface PortInputHash { portName: string; sha256: string }
export interface CacheKeyInput { kind: string; kindVersion: string; params: unknown;
  inputs: PortInputHash[] /* by port, alphabetical (R-17) */; extraInputs?: readonly string[] /* kind and gate hashes */;
  tools: Record<string, string> /* ffmpeg, hyperframes, python tool versions */;
  rate?: Rate /* normalized */; paramFiles?: { path: string; sha256: string }[] }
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
`mix`, `loudness`, `encode` tail until the reel encode work (P6) splits the finishes deliberately (task P3.08; accepted by root ruling R-15 in `plan/decisions.md` at the P3 gate).

## 6. Python bridge protocol (frozen)

A Python node runs as:
```
uv run --frozen --project py/tools/<tool> python -m <package>.cutwright_node <operation>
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
cutwright init [dir]                       create a workspace
cutwright new <reel|story> <creator> <slug>
cutwright doctor [--fix]                   check and (with --fix) repair the local setup
cutwright lint [path]                      static: schema, references, safe zones, Persian rules; < 1 s
cutwright check [path] [--at <t>...] [--snapshots]   lint + one browser session runtime audits
cutwright plan [path] [--explain] [--target <node|asset>]
cutwright run [path] [--until <node>] [--from <node>] [--force <node>] [--jobs N] [--no-cache]
cutwright render [path] [--layer back|front|wall|full] [--frames a-b]
cutwright picks [path] [--open|--read|--status]
cutwright review [path] [--open|--status|--stop]
cutwright preview [path] [--status|--stop|--list]
cutwright stills [path] --at <time|frame|cut|anchor>...
cutwright preset explain <creator>/<kind> [--key <keyPath>]
cutwright schema <workspace|preset|edit|block|cues>
cutwright blocks list|search "<query>"|add <registry-name>|lint|check|new <name>|dev <name> [--snapshot]
cutwright sound search "<query>" [--licence cc0,by] | fetch <id>
cutwright reference fetch <url> | measure <file>
cutwright broll index <folders> | search "<query>"
cutwright skills install [--agent claude|codex|opencode|cursor|agy|all] [--scope user|project] [--with-hyperframes] | check | list
cutwright cache stats|prune [--max-size 20G] [--yes]|verify
cutwright qa [path]                        run export QA and cue QA checks
cutwright export-timeline [path] [--format otio|edl|fcpxml]
cutwright migrate <old-edit-dir>
cutwright mcp                              start the MCP server on stdio
cutwright report <kind> "<text>" [--edit <path>] [--at <time>]   add an issue event (kinds: slowed wrong missing conflict dead-weight idea crash)
cutwright issues list|show <id>|audit|close <id> --verdict fix|wontfix|duplicate|needs-info [--ref <commit|issue>]
cutwright sync push|pull --server <url>    send local issue and feedback events to a server; pull formats
cutwright bench [--node <kind>] [--engine <name>] [--fixture <id>]
--- server mode (P9 to P13) ---
cutwright serve [--local|--server] [--config factory.yaml] [--dev]   HTTP API and the app
cutwright worker --pool heavy|render|light [--slots N]   take jobs from a pool
cutwright agents [--slots N]                             run agent jobs
cutwright db migrate|status [--dry-run]
cutwright project new <name>|list|members <project> [--add <user> --role owner|approver|operator|viewer]
cutwright station status <edit>|approve <edit> <station>|note <edit> <station> --range a-b "<text>"
cutwright user add <name>|list|password <name>
cutwright pull <edit-id> [dir] | push [dir]              move an edit between the database and a standalone folder
cutwright export [--dir <path>] | import --formats <dir> | import <source> --with <importer> [--dry-run]
Global: --json  --quiet  --debug  --no-color  --workspace <dir>  --server <url> (talk to a server instead of files)
```
Local mode (D-53): `cutwright serve --local` (the default for a fresh install with no `factory.yaml` or
PostgreSQL URL configured) runs the same routes and stations with one operator, no login and no
PostgreSQL. The same server storage and auth interfaces are backed by files under
`<workspace>/.cutwright/local/` (`accounts.json`, `projects.json`, `stations.json`, `versions.json`,
`events.json`, `notifications.json` and `media/`), and every request runs as the fixed local owner
`AuthenticatedSession` behind the normal role gates. Local mode serves the same web app and uses the
local GPU when present under the same machine locks as the CLI. Server mode stays selected by
`--config <factory.yaml>`, `--server`, or a configured `factory.yaml`/PostgreSQL deployment.

Exit codes (frozen): 0 success; 1 findings with an error, or a failed run; 2 usage error; 3 a human gate is waiting;
130 interrupted.

## 8. Run state and files inside an edit

```
<edit>/.cutwright/
  cache/                content-addressed blobs (also shared per workspace: <workspace>/.cutwright/cache)
  runs/<run-id>/        plan.json, state.json (node statuses), log.jsonl
  lock                  run lock with pid and host
<edit>/edit/            human-facing generated files: words.json, takes.yaml, choices.json, segments.yaml, timeline.json, review_notes.json
<edit>/renders/         finals and stills
```
`state.json` statuses per node: `pending | running | done | failed | waiting-human | skipped`.

Render chunks (F-97): composite and encode output in `<cache>/chunks/<profile>/<inputs-sha256>.mp4`, one closed-GOP
chunk of about 2 s per frame range; the final is a concat list of chunk paths joined by stream copy and muxed with the
once-encoded audio. A chunk's key is the hash of every input frame range and parameter that reaches it.

Standalone improvement records (F-66, F-67), one JSON object per line, append-only, in the shapes of §11:
```
<workspace>/.cutwright/issues.jsonl     issue events not yet pushed (pushed ones keep a `pushedAt`)
<workspace>/.cutwright/feedback.jsonl   feedback events from picks, review and preview notes
```

## 9. Machine guards

- Heavy lock: `~/.cache/cutwright/heavy.lock` (one heavy node at a time across the machine).
- GPU lock: path from the `CUTWRIGHT_GPU_LOCK_PATH` environment variable (default `~/.cache/cutwright/gpu.lock`; an
  instance may point it at a lock its other tools share, as the build machine does with the old Studio tools).
- Memory cap: each child process runs as `systemd-run --user --scope -p MemoryMax=<node.memoryMb>M
  -p MemorySwapMax=0`, falling back to `prlimit --as` when systemd user scopes are unavailable (doctor reports which).
- Disk preflight: a node declares an output size estimate; the executor refuses to start under 2x that free.
- 4K rule: a node declares `decoders4k`; the executor never runs more than one 4K decoder at a time and passes
  `-threads 2`.
- Server mode: the scheduler's pools (§13) replace the machine-wide heavy lock; slots come from `factory.yaml`, and
  every child process keeps its memory cap.

## 10. Migration from the old Studio tools (what moved where during P0 to P6)

This table records where the old Studio tools' logic went while Cutwright was built. Company-specific rows (series kit,
old cut format, creator profiles) leave Cutwright in P14.08 for Studio's block pack and importer (`studio.md` S2).

| Studio today | Cutwright |
|---|---|
| `system/tools/<tool>` (Python) | `py/tools/<tool>` behind the bridge; their CLIs stay usable |
| `system/studio/tools/*.py` (export_qa, compare_frames, cues, review_notes, grade_check, measure_reference, shortlist, insights_map, fetch_ref, batch) | TypeScript in `packages/qa` (export_qa, cues, review_notes, compare_frames) or Python tools behind the bridge (grade_check, measure_reference); `batch` is replaced by the executor; `fetch_ref`, `shortlist`, `insights_map` move as Python tools |
| Series kit `creators/sina/series/production-ready/assets/kit/*.py` | generic nodes in `packages/nodes` using `media` and `bridge` |
| Series stage `engine.js`, `captions.js`, `paper.js`, `props.js`, `props3d.js` | blocks and caption styles (F-46); from P14.08 a block pack shipped by Studio |
| `system/tools/takepick` app | `packages/takes` picks app (port) + `py/tools/takepick` scoring |
| `system/studio/media.py` | the reference for Studio's S3 storage extension (S1.04); the server registers media by hash (P9.06) |
| `system/tools/foley` (MMAudio, non-commercial) | not moved (constitution C6) |
| Creator profiles `creators/*/profile/*.md` | Studio's importer (S2.01) writes them to `creators.profile`, their values to preset keys and their taste to playbook lines |

## 11. Server database (frozen from P9.02; Postgres 17; ids are UUID v7; times `timestamptz`; `jsonb` for open data)

| Table | Key columns |
|---|---|
| `users` | id, name, display_name, password_hash, is_admin, created_at, disabled_at |
| `sessions` | id, user_id, created_at, expires_at, last_seen_at |
| `projects` | id, name, workspace_id, priority (`urgent|high|normal|low`), daily_slot_seconds, created_by, archived_at |
| `project_members` | project_id, user_id, role (`owner|approver|operator|viewer`) |
| `workspaces` | id, name, created_at |
| `creators` | id, workspace_id, slug, display_name, handle, profile (jsonb: imported profile text by file) |
| `formats` | id, workspace_id, creator_id, kind (`reel|story|youtube`), current_version_id |
| `format_versions` | id, format_id, preset (jsonb), playbook (text), rubric (text), stations (text[]), author, reason, proposal_id, created_at |
| `edits` | id, project_id, format_id, title, deadline, state (`intake|in-line|done|archived`), created_by |
| `edit_versions` | id, edit_id, parent_id, spec_sha256, spec (jsonb), script (jsonb), author (`user:<id>|agent:<run id>|server|import`), reason, created_at |
| `actions` | id, name, actor (`user:<id>|agent:<run id>`), project_id, edit_id, input (jsonb), mode (`direct|agent`), state, plan (jsonb), result (jsonb), agent_run_id, created_at |
| `stations` | id, edit_id, name, ordinal, state (§3.2 of `factory.md`), assignee_id, draft_version_id, approved_version_id, output_hashes (jsonb), rounds |
| `station_events` | id, station_id, from_state, to_state, actor, reason, changed_ranges (jsonb), at |
| `station_holds` | station_id, user_id, acquired_at, renewed_at, expires_at |
| `notes` | id, station_id, author_id, scope (`range|frame|caption|take|station`), start_frame, end_frame, ref, topic, text, resolved_by_version_id |
| `jobs` | id, pool (`heavy|render|light|agent`), kind, edit_id, project_id, priority, deadline, background (bool), payload (jsonb), state (`queued|leased|done|failed|cancelled`), attempts, lease_owner, lease_expires_at, not_before, eta_seconds, created_at |
| `runs` / `run_nodes` | the server copy of §8 run state: run id, edit, plan hash; node id, kind, status, cache hit, started, ended, peak_mb |
| `media_objects` | sha256, bytes, mime, path, ref_count, created_at |
| `uploads` | id, edit_id, user_id, tus_id, bytes_expected, bytes_received, media_sha256, state |
| `agent_runs` | id, job_id, role, adapter, model, account, station_id, input_bundle_sha256, output_version_id, tokens_in, tokens_out, seconds, outcome |
| `agent_usage` | account, provider, window (`5h|day|week`), used, limit, resets_at, sampled_at |
| `feedback_events` | id, edit_id, format_id, station, kind (`note|direct-change|redo|approve`), author_id, range, topic, text, response_diff (jsonb), outcome (`approved-next|changed-again|pending`), created_at |
| `issues` | id, fingerprint, title, code, node_kind, preset_family, state (`open|fix|wontfix|duplicate|needs-info|fixed|regressed`), count, first_seen, last_seen, verdict_by, verdict_note, fix_commit, fix_test, duplicate_of |
| `issue_events` | id, issue_id, source (`run|qa|judge|agent|person|sync`), kind, edit_id, run_id, frame, still_media, text, data (jsonb), at |
| `proposals` | id, format_id, kind (`preset|playbook|golden|skill|judge-rubric|block-request|engine-issue`), title, change (jsonb or unified diff), evidence_event_ids (uuid[]), state (`draft|evaluating|ready|approved|rejected|changes`), decided_by, decided_note, format_version_id |
| `proposal_evals` | id, proposal_id, edit_id, station, metric, baseline, candidate, judge_preference |
| `judge_scores` | id, station_id, version_id, rubric_version, score, problems (jsonb), agreed_with_approver (bool, null until decided) |
| `golden_items` | id, format_id, edit_id, why, added_by, removed_at |
| `render_chunks` | edit_version_id, profile, start_frame, end_frame, inputs_sha256, media_sha256 (cache index for F-97) |
| `notifications` | id, user_id, kind, ref, text, read_at, created_at |
| reserved (D-26) | `publications`, `post_metrics` (created empty by the first migration so later work adds no rename) |

Rules: the database is any PostgreSQL 15 or newer, external (shared or not) or bundled in the compose file (D-34):
the migrator role owns the schema and runs migrations, the app role has only DML (the bundled database creates both;
on an external instance the instance's operators create them); each process opens one pool sized from
`factory.yaml` → `database.pool_size` so the total stays inside the agreed connection budget; the event stream holds
one direct connection for `LISTEN` or polls `station_events` and the event log every second when only a
transaction pooler is reachable. Every write goes through `packages/db` query functions; no raw SQL outside `packages/db`; every migration has
an up script and a test that applies it to a copy of the previous schema with seeded rows.

## 12. Server API (frozen route families from P9.03; JSON bodies validated by zod; responses are §4 envelopes)

`POST /api/auth/login|logout`; `GET /api/me/inbox`; `GET|POST /api/projects`, `/api/projects/:id/members`;
`GET|POST /api/edits`, `GET /api/edits/:id`, `GET /api/edits/:id/versions`; `GET /api/edits/:id/stations`;
`POST /api/stations/:id/hold|release|approve|request-changes|redo|direct-change`; `POST|GET /api/stations/:id/notes`;
`POST /api/uploads` (tus under `/api/uploads/tus/*`); `GET /api/media/:sha256` (Range requests);
`GET /api/jobs?edit=…`, `POST /api/jobs/:id/cancel`; `GET /api/issues`, `POST /api/issues/:id/verdict`,
`POST /api/issue-events` (sync and the app's flag button); `POST /api/feedback-events` (sync); `GET|POST /api/proposals`, `POST /api/proposals/:id/decide`;
`GET|POST /api/formats`, `GET /api/formats/:id/versions`, `POST /api/formats/:id/versions` (owner);
`POST /api/versions/:id/undo`; `GET /api/actions` (the registry with schemas), `POST /api/actions/:name` (direct
or agent; returns the action id), `POST /api/command` (command box text in a page context, returns proposed
actions); `GET /api/metrics`; `GET /api/events` (Server-Sent Events, `Last-Event-ID` resume); `GET /api/health`.
Every route declares its minimum role (spec F-104); a role matrix test enumerates the route table.

Progress events (frozen from P9.05), one per job at most every 0.5 s on the stream, coalesced to 4 a second per
client: `{type: "progress", job, edit, station?, node, stage, done?, total?, unit: "frames"|"seconds"|"bytes"|"steps",
rate?, etaSeconds?, layer?}`; a job's end sends `{type: "job", job, state}`.

## 13. Scheduler and pools (frozen behaviour from P9.04)

- Claim: `SELECT … FROM jobs WHERE pool = $1 AND state = 'queued' AND not_before <= now() ORDER BY <order> FOR
  UPDATE SKIP LOCKED LIMIT 1`, then set `leased` with `lease_expires_at = now() + 60 s`; the worker renews every 20 s.
- Order: `background ASC, priority DESC, deadline ASC NULLS LAST, fair_share_debt ASC, created_at ASC`, where
  `fair_share_debt` is the project's slot-seconds in the pool over the last hour divided by its share.
- Expired leases return to `queued` with `attempts + 1`; after 3 attempts the job is `failed` and writes an issue
  event. Retries back off 30 s, 2 min, 10 min.
- Pressure: every 10 s the scheduler reads `/proc/pressure/{cpu,memory,io}`; while any `some avg10` is above its
  `factory.yaml` → `pressure` threshold it claims no `heavy` or background job (running jobs continue) and shows the
  reason on the Queue page.
- Slots: derived from `cutwright.slice`'s current size (day or night) and `factory.yaml` → `pools.<name>.slots`; `heavy` defaults to `floor(cores / 8)` capped by `RAM /
  max(node.memoryMb)`; background jobs run only when no non-background job is queued in that pool.
- ETA: `eta_seconds` = sum of estimates of jobs ahead in the pool divided by slots, each estimate from
  `bench/<host>.json` scaled by input duration, corrected by the median ratio of actual to estimate for that node
  kind over the last 50 runs.

## 14. Agent runner contract (frozen from P12.01)

```ts
// packages/agents/src/adapter.ts
export interface AgentAdapter {
  name: 'opencode' | 'codex' | 'claude' | 'agy' | 'fake';
  available(): Promise<{ ok: boolean; reason?: string }>;
  usage(account: string): Promise<UsageWindow[]>;
  run(job: AgentJob, signal: AbortSignal): Promise<AgentResult>;
}
export interface AgentJob {
  id: string; role: 'station' | 'judge' | 'learning' | 'triage'; station?: StationName;
  sandboxDir: string;                // temp copy of the edit's text files; the only writable place
  bundle: { skill: string; playbook: string; preset: string; examples: string[]; notes: Note[]; stills: string[];
            transcript?: string; findings: Finding[] };
  mcp: { command: string; args: string[] };   // `cutwright mcp --edit <path> --scope <station>`
  model: string; account: string; maxSeconds: number;
}
export interface AgentResult { outcome: 'changed' | 'no-change' | 'failed'; changedFiles: string[]; summary: string;
  tokensIn?: number; tokensOut?: number; reportEvents: IssueEventInput[] }
```
After `run`, the server checks `changedFiles` against the station's allowed files (`edit.yaml`, `script.yaml`,
`edit/choices.json`, `edit/segments.yaml`, caption overrides), lints the result and stores a new `edit_versions` row;
anything else is rejected with finding `CR-E9301` and an issue event.

## 15. Engines (frozen from P8.01)

```ts
// packages/core/src/engines.ts
export interface EngineSpec {
  node: string; name: string; licence: string; devices: Array<'cpu' | 'cuda' | 'openvino'>;
  runtime: 'torch' | 'onnxruntime' | 'openvino' | 'ctranslate2' | 'ffmpeg' | 'mediapipe' | 'none';
  quality: { metric: string; threshold: number; against: string /* reference engine or fixture */ };
}
```
Presets choose `nodes.<kind>.engine` and `nodes.<kind>.device` (`auto` reads `bench/<host>.json`). A Python engine is
one more operation of the node's existing tool behind the bridge (§6); no new protocol.

## 16. Issue fingerprints and events (frozen from P7.09)

`fingerprint = sha256(canonicalJSON({code, nodeKind, nodeVersion, presetFamily, message: normalise(message)}))`
where `normalise` lowercases, replaces numbers, paths, hashes and times with placeholders, and `presetFamily` is
`<creator>/<kind>`. An event is `{id, fingerprint, source, kind, code?, nodeKind?, edit?, run?, frame?, text,
data, at, pushedAt?}`; the same shape is a line of `issues.jsonl` and a row of `issue_events`.

## 17. `factory.yaml` (server config, not in git; secrets by name only, values in the server's env file)

```yaml
version: 1
instance: {name: demo, language: en, theme: default}   # D-42; an instance repo sets its own
database: {url_env: CUTWRIGHT_DATABASE_URL, migrator_url_env: CUTWRIGHT_MIGRATOR_URL, pool_size: 8, listen: direct}   # external or bundled, D-34
slice: {day: {cpu: 8, memory_gb: 16}, night: null}            # D-35; optional night: {cpu, memory_gb, from, to}
# Shared GPU lock: CUTWRIGHT_GPU_LOCK_PATH in the environment (default ~/.cache/cutwright/gpu.lock).
extensions: [{package: "@cutwright/storage-s3", config: {bucket_env: CUTWRIGHT_S3_BUCKET}}]   # D-43, optional
pressure: {cpu_some_avg10: 40, memory_some_avg10: 10, io_some_avg10: 30}   # PSI thresholds above which heavy and background claims stop
media_root: /srv/cutwright/media
export: {dir: /srv/cutwright/export, git_mirror: null}   # nightly plain-file export of formats and edits (D-33)
pools: {heavy: {slots: 2}, render: {slots: 6}, light: {slots: 8}, agent: {slots: 4}}
disk_reserve_gb: 50
agents:
  ladders:
    station: [{adapter: opencode, model: "<provider/model>"}, {adapter: codex, model: "<model>", account: main}]
    judge:   [{adapter: claude, model: "<vision model>", account: main}]
  budgets: {per_edit_runs: 40, per_day_runs: 400}
learning: {every_events: 20, schedule: "weekly sun 03:00", replay_edits: 5}
```

## 18. Server layout (P9.10; the compose file of P14.02 maps the same folders to volumes)

```
/srv/cutwright/
  app/            the installed Cutwright release (one folder per version, `current` symlink)
  export/         nightly plain-file export of every format and edit (optionally pushed to a read-only git mirror)
  media/          content-addressed media store (sha256/aa/bb/…)
  cache/          node cache shared by every edit
  backups/        nightly pg_dump files of Cutwright's database and the media backup log
/etc/cutwright/factory.yaml, /etc/cutwright/env (secrets, mode 0600)
systemd: cutwright.slice (CPU, memory and IO limits; the night size applied by cutwright-night.timer), cutwright-serve.service,
  cutwright-worker@heavy|render|light.service, cutwright-agents.service, cutwright-export.timer, cutwright-backup.timer
```

## 19. Extension points (P14.09, D-43)

Typed interfaces in `packages/core/src/extensions/`, loaded from `factory.yaml` → `extensions` (or the workspace
config in standalone mode). An extension is an npm package (or a local path) exporting `register(api)`; it gets only
the interface it implements, never the database or another extension.

| Point | Interface | Built in | Contract test |
|---|---|---|---|
| storage | `StorageBackend`: put, get, has, list, delete for content-addressed objects, used to mirror originals and backups | local disk; S3-compatible (generic) | round trip, missing object, partial upload |
| auth | `AuthProvider`: verify, list users, roles mapping | local accounts | sign in, disabled user, role mapping |
| agent | `AgentAdapter` (§14) | opencode, codex, claude, agy, fake | §14 contract |
| importer | `Importer`: scan a source, plan rows, write through the action registry as versions | files in the export layout (`cutwright import --formats`) | dry run equals write; idempotent |
| theme | `Theme`: tokens, fonts, logo, default language | default light and dark | contrast and RTL checks |
| blocks | block pack: a folder of blocks with `block.yaml` (§4) | the built-in generic blocks | block lint and golden still |
| publish (reserved, D-26) | `PublishTarget`: prepare, publish, fetch metrics | none | reserved |
| render backend (reserved) | `RenderBackend`: render a layer frame range elsewhere (for example HyperFrames cloud, Lambda, Cloud Run) | local | reserved |

## 20. Structure rules and fitness tests (C18, P7.11)

**The structure map.** `structure.yaml` at the repo root lists every top-level folder and every package with its
purpose (one sentence), owning lane, allowed dependencies, public entry points (`exports`) and size budget;
`docs/structure.md` is generated from it. A folder or package missing from the map fails CI; so does a map entry
with no folder.

**Boundaries** (dependency-cruiser, MIT, in `pnpm structure`):
- The package direction of §2 and no cycles, at package and at file level.
- Imports between packages only through a package's `exports`; no `@cutwright/x/src/...` deep imports.
- `app` imports only `schema`; Python tools are reached only through `bridge`; extensions import only
  `@cutwright/extension-api` (the published subset of `core/src/extensions`); only `db` holds SQL.
- No folder named `utils`, `helpers`, `misc`, `common` or `shared` inside a package: code lives with the feature it
  serves, or in a package that names what it does.

**Inside a package.** `src/<feature>/` folders, each with an `index.ts` as its only entry from other features; tests
beside the code (`*.test.ts`); one concept per file.

**Size budgets** (ESLint and a script): a file over 400 lines or a function over 60 lines fails, unless listed in
`structure.yaml` → `exceptions` with a reason and an expiry phase; an expired exception fails.

**Dead code and dependencies.** knip (ISC) fails on unused files, exports and dependencies. Every third-party
dependency has a line in `docs/dependencies.md` (why, licence) and one version across the workspace (pnpm catalog).

**Public surfaces are versioned.** Spec files (`version:` plus a `cutwright migrate` step for every bump), the CLI JSON
envelope, the HTTP API (OpenAPI diff in CI: a breaking change fails unless the API major version moves with an ADR),
the extension API (semver; its contract tests are the compatibility promise), the MCP tools, and the database
(forward-only migrations, each tested). Nothing public is removed without a deprecation warning (a finding) for at
least one minor version.

**ADRs.** `docs/adr/NNNN-<slug>.md` (context, decision, consequences; generic, public) for every structural change of
C18. `plan/decisions.md` keeps the build-run rulings; an ADR is the lasting record in the product.

**Fitness report.** `pnpm structure --report` writes package sizes, coupling (imports in and out), cycles found,
budget exceptions and churn hot spots; the lane reviewer reads it at every phase gate and the root files a
structure task for anything growing the wrong way.

**Naming.** Packages `@cutwright/<noun>`; CLI commands `cutwright <noun> <verb>`; finding codes by package range;
tables plural snake case; API routes plural nouns; events `<noun>.<past-verb>`; config keys snake case. One name per
concept across code, API, database, docs and app (the glossary of P11.11 is the source).
