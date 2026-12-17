# Cutwright spec

What Cutwright does. Each feature has an id (`F-xx`), the phase that builds it, and its acceptance test: the
observable result that proves it works. Tasks in `tasks/` implement features and cite their ids. Where this file
and a task disagree, this file wins; where this file and `constitution.md` disagree, the constitution wins.

## 1. The user's view

### 1.1 The workspace
A **workspace** is a folder with `cutwright.workspace.yaml`. In server mode an instance's data lives in its database as
versioned rows (D-33, D-40); this folder layout is what `cutwright pull` and the nightly export write and what standalone
mode reads and `cutwright push` sends back. It holds data only; every technical part is Cutwright's. It holds:

```
cutwright.workspace.yaml          # workspace name, fixtures root, default creator, paths
presets/<creator>/reel.yaml     # creator presets (inherit from Cutwright's built-in base presets)
presets/<creator>/story.yaml
creators/<creator>/reels/NN-slug/edit.yaml     # one edit = one folder with an edit.yaml
creators/<creator>/stories/NN-slug/edit.yaml
creators/<creator>/youtube/NN-slug/edit.yaml   # long-form videos (F-140)
formats/<creator>/<kind>/playbook.md            # plain-word rules agents read at every station (F-82)
formats/<creator>/<kind>/golden.yaml            # the golden set: approved edits that set the bar, with why (F-83)
formats/<creator>/<kind>/examples/              # short approved extracts used as worked examples
blocks/                          # workspace-local graphics blocks (optional)
```
A format is one creator and kind (`sina/reel`, `siavash/story`); its numbers live in `presets/<creator>/<kind>.yaml`
and its words in `formats/<creator>/<kind>/`.

Footage, audio, renders and caches stay in each edit folder under gitignored `footage/`, `audio/`, `renders/` and
`.cutwright/`.

### 1.2 The everyday flow (a reel)
```
cutwright new reel sina 16-some-slug          # makes the folder and an edit.yaml from the preset template
# Sina drops footage into footage/
cutwright run --until picks                   # ingest, transcribe, align, match takes, open the picks page
# Sina picks takes in the picks page and says "read the choices"
cutwright run                                 # cut, clean voice, base, matte, captions, graphics, sound, render, QA
cutwright review                              # review page: final, stills at every cut, findings, frame comments
```
An agent's job is to write and refine `edit.yaml` (lines, cues, graphics choices) and act on `check` findings. The
same flow serves stories with fewer steps.

### 1.2a The factory flow (server mode, `factory.md`)
An operator uploads footage in the app to an edit of a project. The server ingests, makes proxies, transcribes and
aligns, then runs the format's stations in order (script, takes, rough cut, look, captions, graphics and sound,
final). At each station an agent drafts, Cutwright renders and checks a draft, and an approver approves it or asks for
changes with notes on time ranges; the agent revises. Many operators work on many projects at once; the scheduler
runs every job by priority, deadline and fair share (`factory.md` §4a). Every note and approval feeds the taste loop
and the engine loop (`factory.md` §6, §7).

### 1.3 Commands (all accept `--json`; exit 0 ok, 1 findings or failure, 2 usage error, 3 human gate waiting, 130 interrupted)
`init`, `new`, `doctor`, `lint`, `check`, `plan`, `run`, `render`, `picks`, `review`, `preview`, `stills`,
`preset explain`, `schema`, `blocks`, `cache`, `migrate`, `mcp`, `report`, `issues`, `sync`, `bench`; server mode:
`serve`, `worker`, `agents`, `db`, `project`, `station`, `user`, `pull`, `push`, `export`, `import`. Exact flags:
`architecture.md` → CLI.

## 2. Features

### Foundation (P1)
- **F-01 Schemas.** Every file a user writes (workspace, preset, edit spec, cue list, block manifest) has a zod schema
  and a generated JSON Schema. *Accept:* `cutwright schema edit` prints a JSON Schema that validates every example in
  `examples/` and rejects every file in `tests/fixtures/invalid/` with the expected finding code.
- **F-02 Presets with inheritance.** Base preset → creator preset → edit overrides, deep-merged (objects merge,
  arrays and scalars replace, `null` deletes). Presets and blocks are versioned; every edit pins its preset and block
  versions, and changing a shared block requires a golden-still run over every edit that uses it. Presets also fix one
  background treatment per reel, one matte scale per layout (punch applies only to layouts that allow it), minimum
  phone-legible label sizes (label ≥ 36 px, panel ≥ 32 px), and caption highlight keys. *Accept:* `cutwright preset
  explain` shows each effective key and the layer that set it; merge rules covered by property tests.
- **F-03 Timeline model.** OpenTimelineIO-shaped: timeline, stack, tracks, clips, gaps, transitions, nested
  sequences, adjustment clips; integer frames with a rational rate. `edit.yaml` is a per-line edit list requiring
  in/out, layout, graphic block plus variables, motion, sound cue, and kinetic or caption per line; `cutwright check`
  refuses any line with a missing field and no "auto edit" mode invents these choices. *Accept:* unit and property
  tests; `.otio` export opens in OpenTimelineIO's Python reader (contract test); incomplete edit-list lines fail check.
- **F-04 Plan graph and cache.** The spec compiles to a typed graph of nodes with typed ports; every node output is
  stored by a SHA-256 of its kind, version, canonical params and input hashes (including scene, block versions,
  variables and viewport). *Accept:* `cutwright plan --explain` shows hit or miss per node with the reason; changing one
  caption re-runs only caption and render nodes.
- **F-05 Findings and errors.** One finding type for lint, check, nodes and QA (`architecture.md` → Findings).
  *Accept:* every error path in the codebase produces a finding with a code from the registry, and the registry
  documents every code with a fix hint (a test fails if a code is used but not documented).
- **F-06 Run state and resume.** A run records each node's status; `cutwright run` resumes after a crash or Ctrl-C
  without redoing finished nodes; a lock stops two runs in one edit. *Accept:* kill test (SIGINT mid-node, rerun
  completes, no corrupt outputs).

### Media and bridge (P2)
- **F-10 ffmpeg layer.** Typed probe, typed filtergraph builder, encode presets, frame-exact trims (`-t` agrees with
  `-frames:v`), dense keyframes (`-g` = fps), metadata strip, `-aac_coder fast`. *Accept:* golden tests on
  synthetic media; probe of every fixture matches ffprobe.
- **F-11 Python bridge.** Python tools run as built-in nodes through one JSON protocol with pydantic models that
  match the TypeScript schemas. *Accept:* contract test compares generated JSON Schemas of both sides; a bridge error
  becomes a normal finding.
- **F-12 Machine guards.** Heavy lock, GPU lock, memory caps, disk preflight, one-4K-decoder rule, and a single host
  GPU queue (`cutwright gpu` / queue file) so sandboxed workers submit GPU jobs (matting, local transcription) outside
  the sandbox without manual relay. *Accept:* tests prove a second heavy node waits; a node over its memory cap fails
  with a finding, not a crash of the run; a queued GPU request executes on the host and returns its finding or output.
- **F-13 Doctor and setup.** `./setup.sh` installs everything project-local (asks before system packages);
  `cutwright doctor` reports each dependency, its version and the fix. *Accept:* on a clean Ubuntu container the
  setup plus doctor reaches all green except the GPU line.

### Stories (P3)
- **F-20 Ingest.** Probe, rotation, HDR/log detection, metadata strip, proxy. *Accept:* fixtures from iPhone
  (Blackmagic app, -90 rotation, HLG and Rec.709) probe correctly.
- **F-21 Transcribe and align.** Engines `gemini` (cloud via OpenRouter) and `local` (Taraneh/Whisper family on the
  GPU), then forced alignment; output `words.json` with per-word start, end, confidence and zero-length flags.
  *Accept:* on a story fixture, words cover every spoken phrase; zero-length words flagged.
- **F-22 Phrase-edge cuts.** Cuts on measured silence of the raw mic, handles, frame grid, edge proof (RMS of the
  first and last 0.10 s per segment). *Accept:* every segment edge sits in silence by measurement.
- **F-23 Punch and framing.** Per-shot zoom and anchor (centre, head, manual), lanczos, light sharpen, safe area, and
  per-line wide/punch alternation from the edit list (punch applies only to layouts that allow it, never to a fixed
  matte scale). *Accept:* stills match the preset framing within 2 px of the expected anchor; `cutwright check` flags a
  same-zoom splice between consecutive takes.
- **F-24 Story captions.** Libass path and HyperFrames path, one chosen per preset; RTL punctuation rules.
  *Accept:* Persian golden stills pass for both paths.
- **F-25 Overlays.** Image or page cards with position, timing, fade, no scrim unless asked. *Accept:* card timing
  within one frame.
- **F-26 Story export.** Story profile (1080x1920, preset fps, H.264, BT.709, AAC, loudness). *Accept:* rebuild
  Siavash story 01 v3 from a spec (when its footage is on the run machine) and a new synthetic story; export QA
  passes.

### Reels: takes, cuts, base (P4)
- **F-30 Take matching.** Persian-safe matcher (ZWNJ, Arabic yeh and kaf, digits) scores takes against script lines.
  *Accept:* reel 15's `takes.yaml` regenerated with the same line-take matches as the hand-fixed one.
- **F-31 Picks gate.** `cutwright picks` opens the take-picker page, saves `choices.json`, and the run waits for it.
  The gate is mandatory: no flag skips it, and agent `pick: true` suggestions are never promoted into choices.
  *Accept:* a run with no choices stops at the gate with a finding that says how to continue.
- **F-32 Silence cuts and tightening.** Gaps 0.12 to 0.18 s inside acts, 0.3 to 0.4 s at chapter breaks (preset),
  word membership by shrunk speech times, short fades at every join, optional atempo on setup lines. *Accept:* reel 15
  cut from its choices passes the edge checks; word count in equals word count out.
- **F-33 Voice clean.** DeepFilterNet chain from `voiceclean`, fixed by the creator preset (any silent chain swap
  emits a finding in the run report; creators that mandate raw mic keep voice enhancers off). *Accept:* output 32-bit
  float, no clipping, loudness untouched; voice-quality QA checks speech-gap tail energy, L/R correlation and
  spectrogram delta against raw.
- **F-34 Grade.** LUT and transform per preset; Apple Log, HLG and Rec.709 inputs; skin-first checks from
  `grade_check`. *Accept:* reel 11 night footage grades with face luma in the preset range.
- **F-38 Finishing treatments.** Seeded grain, vignette, regional blur, sharpen, halation as look keys per range.
  *Accept:* golden stills; two runs bit-identical.
- **F-35 Base video.** Frame-exact base from the cut (layouts F and S, zoom per shot, drift, eye anchor). *Accept:*
  frame count equals the timeline; camera rows on both sides of every shot change are right.
- **F-36 Matte and head track.** BiRefNet through `mattehq` (GPU, CPU fallback), alpha and head JSON per frame,
  re-encode with `setpts` before matting. *Accept:* alpha frame count equals base; head track smooth.
- **F-37 Reframe.** Crop windows and clearance measurements per export size from the head track (lower lip ≥ 30 px
  above the caption block top and head top ≥ 40 px below any top panel on every frame). *Accept:* face inside the 4:5
  and 3:4 crops on every frame of reel 15; lip-to-caption and head-to-panel violations fail `cutwright check`.

### Captions and graphics (P5)
- **F-40 Caption model.** Groups chunked by a small dynamic program (3 to 5 words, multi-word terms kept, highlight
  breaks), text and times from alignment on the final audio with a per-window recheck before render, starts rounded up
  and ends rounded down to frames so no caption leaks across a cut. *Accept:* cue QA passes on reels 10 to 15.
- **F-41 Caption styles.** Named styles as data in presets (highlight, karaoke box, pop, bold stack, minimal, and
  Sina's series band style). *Accept:* golden stills for each style with Persian, mixed Latin, digits and emoji.
- **F-42 Persian text rules.** Bidi isolation of Latin runs in one element, ZWNJ preserved, digit style, separator
  ban, dash ban; every wrapped line keeps an RTL base. *Accept:* the Persian golden corpus (`testing.md` → Persian
  corpus, including `«Production Ready‌ه»`, `«داخل staging‌ت»` and a Latin-only wrapped line) passes.
- **F-43 Graphics blocks.** A block is a HyperFrames composition with declared typed variables and a manifest
  (name, description, variables, layer, safe zone, duration rules). Blocks come from Cutwright's library, the workspace
  and the HyperFrames registry; an edit holds data and an edit list, never reel-local engine code. *Accept:* `cutwright
  blocks list` and `cutwright blocks lint` pass on all shipped blocks.
- **F-43b Map block.** Reusable HyperFrames map block (OSM roads and land, pins, routes, cars, hexagons, eased camera)
  driven purely by declared variables so map-driven reels carry data only, never custom map engines. *Accept:* golden
  stills and eased-camera motion check pass on a synthetic route fixture.
- **F-44 Cues.** A cue places a block on the timeline anchored to a spoken word, a segment, a frame or a marker,
  with variables. *Accept:* every word-anchored cue lands within one frame of its word; `cutwright check` flags any cue
  placed inside the last 150 ms before a cut.
- **F-45 Layers.** `back` (behind the person: multiplied by 1 minus matte), `front` (over everything), `wall`
  (room layer), `full` (full-frame sheet that drops the person). `back` and `wall` layers follow the picture segment;
  captions follow audio. *Accept:* reel 15 stills match the old final's layer order at 10 sample frames; a J-cut and
  L-cut fixture proves no panel goes empty on audio lead/lag.
- **F-46 Series kit port** (creator-specific; P14.08 moves these blocks out of the built-in library into a block
  pack that Studio ships, S2.04). Sina's Production Ready engine (`engine.js`, `captions.js`, `paper.js`, `props.js`,
  `props3d.js`) becomes HyperFrames blocks and styles; no reel-local renderer (`render.mjs`) remains. *Accept:* the
  series kit runs as HyperFrames blocks, reel 15 rebuilds from `edit.yaml` alone, and `cutwright check` fails any reel
  that ships its own renderer.
- **F-47 Motion vocabulary.** Springs stretched to a frame count with named presets, keyframes with easing, continuous
  eased band camera moves, sequence/all/delay/loop, markers bound to words, as data available to every block.
  *Accept:* unit tests, a motion fixture composition rendered to golden stills, and a jerk check (no frame-to-frame
  velocity spike).
- **F-48 Transitions.** Cut, fade, slide, wipe, zoom, blur, and HyperFrames shader transitions. *Accept:* golden
  stills at the transition midpoint.
- **F-57 HyperFrames parity.** Every capability in `parity.md` reachable through Cutwright, proven by the parity
  suite; native variables, any runtime, registry blocks and components, `check` findings, `--strict`, telemetry off.
  *Accept:* every suite row passes; dropping one fails CI.
- **F-58 Block media, audio and components.** Media variables, block audio in the mix, registry components as
  caption styles and cue effects. *Accept:* P5.13's done-when.
- **F-49 Layer render.** HyperFrames renders each layer; only unique caption keyframes are rendered for `front`; 8
  workers on 12 cores; frames stream to the compositor; render-time budget target (a 60 s reel in under 10 min on the
  build machine, measured in F-81). *Accept:* reel 15 renders without a PNG pile over 2 GB and within the render
  budget.

### Sound, export, QA (P6)
- **F-59 Asset sources and credits.** Openverse sound search and fetch; a source record (url, author, licence,
  credit) for every asset; `credits.txt` at final; QA fails unknown or disallowed licences. *Accept:* P6.10's
  done-when.
- **F-50 Mix.** Voice, music bed (gain under voice in LU, high-pass, EQ), SFX on frames, short fades, master limiter,
  two-pass loudnorm to -14 LUFS and true peak -1.5 dBTP (preset). *Accept:* export QA loudness within 0.5 LU.
- **F-51 Beat grid.** Robust beat fit of the used music section and kick onset under 120 Hz for drops. *Accept:*
  on reel 06's music, beat period within 1 ms of the measured 0.39474 s kit fit (ruling R-20).
- **F-52 Compositor.** Base, back layer times (1 minus matte), person, wall, front; 3-channel PNG treated as opaque;
  float intermediate. *Accept:* golden composite stills.
- **F-53 Export presets.** reel, story, feed 4:5, 1:1, shorts, 16:9, each with safe zones. *Accept:* a caption box
  outside a preset's safe zone is a `check` error.
- **F-54 Export QA.** Port of `export_qa.py` as a node and command. *Accept:* same verdicts as the Python tool on all
  reel finals.
- **F-55 Stills and contact sheets.** Stills at every cut (f-1 and f), at word anchors and at 0.5 s, plus a contact
  sheet. *Accept:* sheet produced for reel 15 within memory cap.
- **F-56 Cover.** Cover still from a frame with the preset's cover layout. *Accept:* reel 15 cover rebuilt.

### Agent surfaces and issue capture (P7)
- **F-60 Check.** One browser session: lint, then runtime audits (layout overflow, safe zones, minimum text size
  label ≥ 36 px / panel ≥ 32 px and ≥ 50 % band safe-zone fill, matte-alpha > 0.1 overlap on every frame, label-label
  and label-shape overlap, contrast ≥ 4.5:1 on rendered pixels under each label, Persian order by measurement, lip ≥
  30 px above caption and head ≥ 40 px below panel, caption overlap, first-frame full-scale and static holds > 3 s,
  unspoken numbers against the aligned transcript, no-highlights check, same-zoom splice, cue within 150 ms of a cut,
  motion jerk, still-vs-video pixel diff on sample frames, black or frozen frames, voice-quality and loudness
  pre-check) with stills. A browser crash is a hard stop with the exact error, never a skipped still. *Accept:* seeded
  faults in `tests/fixtures/faulty/` are each found with the right code.
- **F-61 Preview** (moved to P10 as part of F-113). Managed local preview server (`--status`, `--stop`, `--json`)
  using HyperFrames studio/player for compositions and a timeline page for the whole edit; scrubbing, layer toggles,
  safe guides, cue list that seeks. *Accept:* preview starts, seeks to a frame, stops; a Playwright test drives it.
- **F-62 Review** (moved to P10 as part of F-116). Review page with the final, stills, findings and frame-anchored
  comments saved to `review_notes.json` (port of `review_notes.py` and the review server); acts as a hard sign-off
  gate so no edit carries a `final` label until a person signs off in `review_notes.json`. *Accept:* comment saved at
  a frame survives a rebuild and is marked stale when its frame changes; unapproved finals are refused.
- **F-63 MCP server.** The same commands as MCP tools with generated input schemas; read-only and mutating tools
  separated. *Accept:* an MCP client lists tools, validates a spec and runs a plan.
- **F-64 Interchange.** `.otio`, EDL and FCPXML export with a list of dropped features. *Accept:* reel 15 cut opens
  in OpenTimelineIO's reader; FCPXML validates against the DTD.
- **F-65 Migrate** (old-Studio specific; P14.08 moves it into Studio's importer extension, S2.01, behind the generic
  importer interface of F-144). `cutwright migrate` turns an old Studio edit folder (`cut.yaml`, `captions.yaml`,
  `sfx.yaml`, `choices.json`) into `edit.yaml`. *Accept:* reels 10 to 15 migrate with zero errors.
- **F-69 Reference study and B-roll library.** `reference fetch|measure`, `broll index|search` with rights.
  *Accept:* P7.12's done-when.
- **F-68 Structure guard.** The structure map and fitness tests of `architecture.md` §20 run on every commit
  (C18). *Accept:* each seeded structural violation fails CI with the rule and the fix named.
- **F-66 Issue capture and report.** Every failed node or run, and every lint, check or QA error, appends an issue
  event to `<workspace>/.cutwright/issues.jsonl` with its fingerprint (`factory.md` §7); `cutwright report <kind>
  "<text>"` adds an agent's or person's event; `cutwright issues list|show` groups events by fingerprint;
  `cutwright sync push --server <url>` (P9.12) uploads unsent events and feedback to a server. *Accept:* a seeded
  failing run writes one event; two runs with the same failure make one issue with count 2; a push to a test server
  is idempotent (a second push sends nothing).
- **F-67 Feedback file.** In standalone mode, `cutwright picks`, `review` and `preview` notes are also written as
  feedback events to `<workspace>/.cutwright/feedback.jsonl` in the shape of the server's `feedback_events`
  (`architecture.md` §11). *Accept:* a review comment produces one schema-valid feedback line.

### CPU-first engines (P8)
- **F-90 Engine registry and bench.** Each node kind declares its engines (name, licence, device, quality check);
  presets choose `engine` and `device` per node; `cutwright bench [--node <kind>] [--fixture <id>]` times every engine
  on fixed fixtures on this host and writes `bench/<host>.json` with time, peak memory and the quality check result;
  `cutwright doctor` shows the chosen engine per node. *Accept:* bench runs on the build machine with every engine
  that has its weights; the report validates against its schema; choosing an engine whose quality check failed is a
  lint error.
- **F-91 Transcribe on CPU.** A generic multilingual engine (Whisper large-v3-turbo as CTranslate2 int8 through
  faster-whisper) for every language, and language-specific engines chosen by the preset's language: Taraneh-WLarge
  (Persian, MIT) converted the same way; both on CPU with VAD, on 16 kHz mono proxy audio. *Accept:* on reel 15 and a
  story fixture, word error rate within 1 point of the float model and at least 2x faster on CPU (bench numbers
  recorded).
- **F-92 Align on CPU.** wav2vec2 alignment on CPU per segment window; ONNX Runtime export kept only if the bench
  shows a win at equal output. *Accept:* reel 15 words within 20 ms at the same rate as LB-2 (`decisions.md`
  R-12), CPU time recorded.
- **F-93 Matte on demand.** Matte runs only on frame ranges used by `back` or `wall` cues plus handles; CPU engine
  BiRefNet_lite ONNX at 512 px on keyframes every N frames with blended alpha and guided-filter edge refinement at
  full size; full BiRefNet as the quality engine; FFmpeg chroma key engine for backdrops. *Accept:* reel 15 mattes
  only its cue ranges; alpha IoU at least 0.95 against full BiRefNet on 20 sampled frames; CPU time per cue-second
  recorded.
- **F-94 Head track without matte.** MediaPipe Face Landmarker on the 480p proxy every 2nd frame, smoothed, writes
  the head JSON that framing and reframe use. *Accept:* head centre within 12 px (1080 wide) of the matte-based track
  on reel 15; framing no longer depends on the matte node.
- **F-95 Depth and segment on CPU.** Depth Anything V2 Small ONNX stills, VDA Small at 720 px for beats up to 4 s,
  SAM 2.1 hiera-tiny for one frame or a short beat; each only on cue ranges. *Accept:* a 3 s beat completes on CPU
  within its budget in `bench/<host>.json`; licences checked by the licence gate.
- **F-96 Proxy drafts.** A `draft` render profile (720p, fast encode, proxy inputs) used by stations 2 to 6 and a
  `final` profile used by station 7; both from the same spec. *Accept:* a draft of reel 15 matches the final's cut,
  caption and cue timing frame for frame at proxy scale, and renders at least 4x faster on CPU.

- **F-97 Chunked render and splice.** Composite and encode in about 2 s chunks cut on closed-GOP keyframes, each
  cached by the hash of its inputs for its frame range; the file joined by stream copy; audio encoded once for the
  whole timeline and muxed; a change re-renders only overlapping chunks (`factory.md` §8). *Accept:* a caption word
  fix on reel 15 re-encodes at most 2 chunks and finishes at least 10x faster than a whole render; the chunked and
  whole renders have equal frame count and timing, no decode errors, and seam frames within PSNR 50 dB; export QA
  passes on the joined file.

### Server and database (P9)
- **F-100 Server.** `cutwright serve` runs the HTTP API (Fastify) and serves the app; every request and response is a
  zod schema; `--json` envelopes reused. *Accept:* API contract tests for every route; the OpenAPI document
  generated from the schemas validates.
- **F-101 Database.** PostgreSQL, external (any reachable instance, shared or not) or the one bundled in the compose
  file (D-34, D-40): schema for every table in `architecture.md` §11, forward-only migrations run by the migrator role
  (`cutwright db migrate|status`), the app role for everything else, a fixed connection budget, and a typed query layer
  (Kysely). *Accept:* migrations run up from empty on a throwaway database; a schema snapshot test fails on any
  untracked change.
- **F-102 Queues, pools and scheduler.** Jobs in Postgres, claimed with `FOR UPDATE SKIP LOCKED`, leases with
  renewal, retries with backoff, pools `heavy`, `render`, `light`, `agent` with slots from `factory.yaml`, order by
  priority, deadline, fair share and age, background work only on idle slots (`factory.md` §4a). *Accept:*
  property tests on ordering; a killed worker's job is reclaimed and resumes; two projects with equal priority get
  slot-time within 20 percent of each other over a simulated hour; an urgent job takes the next free slot; with host
  pressure above its threshold no new heavy or background job is claimed, and running ones continue.
- **F-103 Media store and uploads.** Content-addressed store on disk with reference counts, tus resumable uploads from
  the app (phone and desktop), disk admission across the whole queue, backup of originals through a storage backend
  extension (F-144; local disk built in, S3-compatible as a generic backend). *Accept:* an interrupted 2 GB upload
  resumes; a duplicate upload stores one copy; an upload that would break the disk reserve is refused with a finding.
- **F-104 Users, projects and roles.** Accounts with argon2id password hashes and session cookies; projects with
  members and roles `owner`, `approver`, `operator`, `viewer`; every API route checks the role. *Accept:* a role
  matrix test covers every route; an operator cannot approve.
- **F-105 Event stream.** Server-Sent Events per user: station states, drafts, holds and presence, queue position
  and ETA, notifications. *Accept:* a client sees a station change within 1 s; reconnect resumes from the last event
  id.
- **F-106 Versions, export and pull/push.** Every change to an edit, preset, playbook or golden set is a version row
  with author and reason, with diff and undo; a nightly export writes everything as the files of §1.1 to the backup
  area (optionally a read-only git mirror); `cutwright pull <edit>` and `cutwright push <edit>` move an edit between the
  database and a standalone folder, refusing a push whose base version is stale. *Accept:* undo restores the previous
  version exactly; export then import round-trips byte-identical specs; a stale push is refused with a finding.
- **F-107 Operations.** systemd units for `serve`, `worker` and `agents` inside `cutwright.slice` (CPU, memory and IO
  limits with a day and a night size, D-35); health endpoint; structured logs; nightly `pg_dump` of Cutwright's
  database and the media backup; a runbook for install, upgrade (C16) and restore. *Accept:* the units start on a
  staging machine; a restore of last night's dump onto an empty database passes `db status`.
- **F-123 Stations and invalidation.** The station state machine of `factory.md` §3.2, stations per format from the
  preset, holds with presence and expiry, notes, direct changes, redo, and range-only re-approval when an approved
  output changes. *Accept:* state machine property tests; changing a cut after captions are approved reopens only
  the stations whose output hashes changed, with the changed ranges listed.

### The app (P10)
- **F-110 App shell.** React app served by the server: sign in, English and Persian with RTL layout and a theme
  system (D-42), projects, edits,
  per-person inbox ordered as `factory.md` §4a says, live updates, notifications, upload. *Accept:* Playwright
  journey from sign-in to an upload with resume.
- **F-111 Script and read sheet.** Script editor, read sheet view (large type, one line per screen, phone friendly),
  transcript beside script with mismatches marked. *Accept:* Playwright edits a line and sees the read sheet update.
- **F-112 Takes station.** The take picker inside the app: lines, candidate takes as playable clips, the agent's pick
  with its reason, one-click change. *Accept:* changing a take records a direct change and re-plans the cut.
- **F-113 Player, timeline and range notes.** Frame-accurate proxy player with a timeline of segments, shots, cues
  and captions, layer toggles, safe-zone guides, and range selection that becomes a note (replaces F-61). *Accept:*
  Playwright selects 4.0 to 8.0 s, writes a note, and the note is stored with frames.
- **F-114 Captions station.** Editable caption list beside the player, inline fixes as direct changes, Persian
  rules checked as you type. *Accept:* fixing a word re-renders only that caption range.
- **F-115 Look, graphics and sound stations.** Stills at cuts with before and after grade, cue list, music and SFX
  lanes, mute and solo per lane. *Accept:* Playwright requests a change on a cue and sees the revised draft.
- **F-116 Final and review.** Full-resolution player with frame stepping, QA and judge results linked to frames,
  cover, approve (replaces F-62). *Accept:* approving final marks the edit done and writes its final version (F-106).

- **F-118 Progress and queue.** Progress events per node (stage, done, total, rate, ETA), per render layer, per
  station and per edit; a Queue page with every running and waiting job, position, bar and ETA, and owner actions
  (reorder by priority, cancel, pause a project); upload bars. *Accept:* Playwright watches a draft render's layer
  bars advance to done without a reload; a cancelled job stops and its bar shows cancelled within 1 s.
- **F-119 The app in Claude Code's browser.** Every page of the app works in the Claude Code app's built-in browser
  pane (narrow width, sign-in kept, live updates); `cutwright serve --dev` serves the same app on `localhost`;
  `cutwright mcp --server <url>` gives an agent read and note tools and no approve tool. *Accept:* every Playwright
  journey passes at the pane's width; an MCP test proves no tool can change a station's state.

### Knowledge: skills, docs, formats and the demo workspace (P11)
- **F-70 Agent skills.** The connected pack in `skills.md`, written to the kit's writing-for-agents rules, generic
  and versioned with the CLI. *Accept:* the usability test (`testing.md` → Usability) passes with only the skills as
  guidance.
- **F-72 Skill pack tooling.** Link graph check, generated references with a drift check, `cutwright skills
  install|check|list` for every major agent CLI, skills served over MCP. *Accept:* P11.20's done-when.
- **F-73 Skill evals.** Demo tasks run by fresh agents on at least three CLIs with only the pack; the results are a
  baseline releases must not fall below. *Accept:* P14.11's done-when.
- **F-71 Docs.** Generated spec reference, finding code reference, runbook. *Accept:* docs build; every finding code
  and every spec key documented.
- **F-82 Playbooks.** A format's playbook (a versioned database row, exported as `playbook.md`): plain-word rules
  grouped by station, each with its source, and a rubric section per station that the judge reads; the shape is
  checked on save. *Accept:* the demo formats' playbooks pass the shape check; station skills load the rules of
  their station.
- **F-83 Golden sets.** Per format, the approved edits the owner names as the bar, each with why (database rows).
  *Accept:* the demo formats each have at least 2 golden edits that render and pass QA.
- **F-84 Demo workspace.** Neutral demo creators and formats (reel, story, youtube) with synthetic or CC0 footage,
  presets, playbooks and golden sets, used by docs, examples, tests and a new instance's first run. *Accept:* a
  fresh instance seeded with the demo takes a demo reel through every station with the fake adapter.

### Agents on the server (P12)
- **F-120 Agent runner and adapters.** `cutwright agents` runs agent jobs through adapters for `opencode`, `codex`,
  `claude` and `agy` headless CLIs, plus a deterministic `fake` adapter for tests. *Accept:* each real adapter
  passes a smoke job that edits one caption; the fake adapter drives every test.
- **F-121 Ladder, usage and budgets.** Per-role provider ladders, usage per account, budgets per edit and per day,
  pause with a reason when exhausted. *Accept:* a simulated exhausted account moves the job down the ladder; an
  exhausted ladder pauses agent jobs only.
- **F-122 Station agents and the revision loop.** One skill per station; the input bundle of `factory.md` §4; drafts
  failing lint, QA or the judge go back to the agent at most 2 times. *Accept:* on reel 15's inputs every station
  produces a lint-clean draft; a range note produces a revision that changes only that range.
- **F-126 Actions and agent actions.** One action registry (name, schema, minimum role, direct or agent) behind
  the app's buttons, the command box on every page, the CLI and MCP; agent actions run as agent jobs that show their
  plan and progress, write versions with undo, and ask before anything that deletes or publishes; no action approves
  a station or decides a proposal for an agent. *Accept:* "new project" and "add a format" run end to end through the
  fake adapter; a command-box request becomes the expected actions; the registry test proves agents have no approve
  or decide action.
- **F-124 Agent sandbox.** Temp copy of the edit's text files, MCP tools scoped to that edit, allowed-file diff check,
  no database or other edits reachable. *Accept:* an agent that writes outside its allowed files is rejected with a
  finding and an issue event.

### Learning and quality (P13)
- **F-130 Feedback events.** Every note, direct change, redo and approval is a feedback event with the spec diff of
  the response and its outcome. *Accept:* a full station round writes the expected events.
- **F-131 Judge.** Vision-model scoring of drafts against the format rubric with time-ranged problems; agreement
  with approvers measured. *Accept:* on 20 past decisions the agreement rate is reported; the judge never changes a
  station state by itself.
- **F-132 Issues on the server.** Fingerprints, grouping, near-duplicates, verdicts, regression reopen, prune, the
  weekly audit (`cutwright issues audit`) (`factory.md` §7). *Accept:* a fixed issue that recurs reopens as
  `regressed`; closing as fixed needs a commit and test reference.
- **F-133 Learning pass and proposals.** Scheduled per format; groups events; writes proposals of the kinds in
  `factory.md` §6. *Accept:* seeded repeated notes on caption highlights produce one playbook proposal citing them.
- **F-134 Replay test.** Re-runs a station on the last N approved edits with and without a proposal and compares with
  the approved result. *Accept:* the numbers are stored per proposal and shown; a proposal with no replay numbers
  cannot be approved.
- **F-117 Issues, proposals and dashboard pages** (built in P13.09). Issues grouped by fingerprint with verdict
  actions; proposals with evidence and replay numbers; the metrics of `factory.md` §10. *Accept:* each page's journey
  passes in Playwright against seeded data.
- **F-136 Said-versus-script diff.** Script lines versus what was said, as feedback events for the script playbook.
  *Accept:* P13.10's done-when.
- **F-135 Metrics. Approver minutes per edit, first-pass approval, revision rounds, throughput, engine health, judge
  agreement, cost (`factory.md` §10). *Accept:* metrics match a hand count on seeded data.

### Cutwright v1: self-hosting, genericity and acceptance (P14)
- **F-140 YouTube kind.** `kind: youtube`: long-form 16:9 timeline, chapters on the rough cut, thumbnail at final,
  YouTube export preset. *Accept:* a 10-minute fixture renders with chapters and passes export QA.
- **F-141 Self-hosting.** A container image, a compose file (server, workers, agents, bundled PostgreSQL, optional
  external database), systemd units with a configurable resource slice, `cutwright doctor --instance <file>`, and a
  runbook for install, upgrade, backup and restore. *Accept:* a clean VM reaches a green `doctor` and health endpoint
  from the quickstart alone, both with the bundled and with an external database.
- **F-142 Factory acceptance test.** `testing.md` §9 rows S and G1 to G5 on a staging VM with the demo workspace and
  the maintainer's real footage. *Accept:* every row passes.
- **F-143 Genericity and public readiness.** A CI check bans names, hosts and private paths outside `plan/`
  (constitution C17); company-specific code built in P0 to P6 moved out or made configurable (series blocks to a block
  pack, the old-Studio migrate to an importer extension, the dash rule to a preset key, the shared GPU lock path to
  config); English docs, a quickstart a stranger can follow, contributor guide, `NOTICE` and third-party licences
  complete. *Accept:* the check passes; a fresh worker with only the public docs installs Cutwright and takes the demo
  reel through every station.
- **F-144 Extension points.** Typed interfaces for storage backends, auth providers, agent adapters, importers,
  themes, block packs and (reserved) publish targets, loaded from the instance config, each with a contract test and a
  sample extension (D-43). *Accept:* the sample extensions load from a separate package and pass their contract tests.
- **F-145 Languages and themes** (built in P10.01, checked again in P14.08). Every app string in English and Persian with RTL layout; a theme system for
  colours, type and logo; the instance chooses the default language and theme. *Accept:* a missing translation key
  fails CI; Playwright runs the main journeys in both languages.
- **F-146 Clip finder.** Short-form candidates from a long edit, made into reels by an agent action. *Accept:*
  P14.10's done-when.
- **F-81 Final system test. Root runs `testing.md` → Final system test. *Accept:* every row passes.

### Later (reserved, not built; D-26)
- **F-150 Publish station** through the Meta Graph API with a `PublishTarget` adapter.
- **F-151 Post metrics** as feedback events.
- **F-152 Trial reels.**

## 3. Out of scope for this build
Public release, cloud rendering, dubbing and eye contact, a native desktop GUI (the app is a web app served by the
instance's server), Windows-native renders, Rust, publishing to social networks (D-26). Ideas for later go to
`decisions.md` → Later.
