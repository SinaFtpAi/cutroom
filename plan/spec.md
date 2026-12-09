# Cutroom spec

What Cutroom does. Each feature has an id (`F-xx`), the phase that builds it, and its acceptance test: the
observable result that proves it works. Tasks in `tasks/` implement features and cite their ids. Where this file
and a task disagree, this file wins; where this file and `constitution.md` disagree, the constitution wins.

## 1. The user's view

### 1.1 The workspace
A **workspace** is a folder with `cutroom.workspace.yaml`. Studio's repo becomes one (task P9.01). It holds:

```
cutroom.workspace.yaml          # workspace name, fixtures root, default creator, paths
presets/<creator>/reel.yaml     # creator presets (inherit from Cutroom's built-in base presets)
presets/<creator>/story.yaml
creators/<creator>/reels/NN-slug/edit.yaml     # one edit = one folder with an edit.yaml
creators/<creator>/stories/NN-slug/edit.yaml
blocks/                          # workspace-local graphics blocks (optional)
```

Footage, audio, renders and caches stay in each edit folder under gitignored `footage/`, `audio/`, `renders/` and
`.cutroom/`.

### 1.2 The everyday flow (a reel)
```
cutroom new reel sina 16-some-slug          # makes the folder and an edit.yaml from the preset template
# Sina drops footage into footage/
cutroom run --until picks                   # ingest, transcribe, align, match takes, open the picks page
# Sina picks takes in the picks page and says "read the choices"
cutroom run                                 # cut, clean voice, base, matte, captions, graphics, sound, render, QA
cutroom review                              # review page: final, stills at every cut, findings, frame comments
```
An agent's job is to write and refine `edit.yaml` (lines, cues, graphics choices) and act on `check` findings. The
same flow serves stories with fewer steps.

### 1.3 Commands (all accept `--json`; exit 0 ok, 1 findings or failure, 2 usage error, 3 human gate waiting, 130 interrupted)
`init`, `new`, `doctor`, `lint`, `check`, `plan`, `run`, `render`, `picks`, `review`, `preview`, `stills`,
`preset explain`, `schema`, `blocks`, `cache`, `migrate`, `mcp`. Exact flags: `architecture.md` → CLI.

## 2. Features

### Foundation (P1)
- **F-01 Schemas.** Every file a user writes (workspace, preset, edit spec, cue list, block manifest) has a zod schema
  and a generated JSON Schema. *Accept:* `cutroom schema edit` prints a JSON Schema that validates every example in
  `examples/` and rejects every file in `tests/fixtures/invalid/` with the expected finding code.
- **F-02 Presets with inheritance.** Base preset → creator preset → edit overrides, deep-merged (objects merge,
  arrays and scalars replace, `null` deletes). *Accept:* `cutroom preset explain` shows each effective key and the
  layer that set it; merge rules covered by property tests.
- **F-03 Timeline model.** OpenTimelineIO-shaped: timeline, stack, tracks, clips, gaps, transitions, nested
  sequences, adjustment clips; integer frames with a rational rate. *Accept:* unit and property tests; `.otio` export
  opens in OpenTimelineIO's Python reader (contract test).
- **F-04 Plan graph and cache.** The spec compiles to a typed graph of nodes with typed ports; every node output is
  stored by a SHA-256 of its kind, version, canonical params and input hashes. *Accept:* `cutroom plan --explain`
  shows hit or miss per node with the reason; changing one caption re-runs only caption and render nodes.
- **F-05 Findings and errors.** One finding type for lint, check, nodes and QA (`architecture.md` → Findings).
  *Accept:* every error path in the codebase produces a finding with a code from the registry, and the registry
  documents every code with a fix hint (a test fails if a code is used but not documented).
- **F-06 Run state and resume.** A run records each node's status; `cutroom run` resumes after a crash or Ctrl-C
  without redoing finished nodes; a lock stops two runs in one edit. *Accept:* kill test (SIGINT mid-node, rerun
  completes, no corrupt outputs).

### Media and bridge (P2)
- **F-10 ffmpeg layer.** Typed probe, typed filtergraph builder, encode presets, frame-exact trims (`-t` agrees with
  `-frames:v`), dense keyframes (`-g` = fps), metadata strip, `-aac_coder fast`. *Accept:* golden tests on
  synthetic media; probe of every fixture matches ffprobe.
- **F-11 Python bridge.** Python tools run as built-in nodes through one JSON protocol with pydantic models that
  match the TypeScript schemas. *Accept:* contract test compares generated JSON Schemas of both sides; a bridge error
  becomes a normal finding.
- **F-12 Machine guards.** Heavy lock, GPU lock, memory caps, disk preflight, one-4K-decoder rule. *Accept:* tests
  prove a second heavy node waits; a node over its memory cap fails with a finding, not a crash of the run.
- **F-13 Doctor and setup.** `./setup.sh` installs everything project-local (asks before system packages);
  `cutroom doctor` reports each dependency, its version and the fix. *Accept:* on a clean Ubuntu container the
  setup plus doctor reaches all green except the GPU line.

### Stories (P3)
- **F-20 Ingest.** Probe, rotation, HDR/log detection, metadata strip, proxy. *Accept:* fixtures from iPhone
  (Blackmagic app, -90 rotation, HLG and Rec.709) probe correctly.
- **F-21 Transcribe and align.** Engines `gemini` (cloud via OpenRouter) and `local` (Taraneh/Whisper family on the
  GPU), then forced alignment; output `words.json` with per-word start, end, confidence and zero-length flags.
  *Accept:* on a story fixture, words cover every spoken phrase; zero-length words flagged.
- **F-22 Phrase-edge cuts.** Cuts on measured silence of the raw mic, handles, frame grid, edge proof (RMS of the
  first and last 0.10 s per segment). *Accept:* every segment edge sits in silence by measurement.
- **F-23 Punch and framing.** Per-shot zoom and anchor (centre, head, manual), lanczos, light sharpen, safe area.
  *Accept:* stills match the preset framing within 2 px of the expected anchor.
- **F-24 Story captions.** Libass path and HyperFrames path, one chosen per preset; RTL punctuation rules.
  *Accept:* Persian golden stills pass for both paths.
- **F-25 Overlays.** Image or page cards with position, timing, fade, no scrim unless asked. *Accept:* card timing
  within one frame.
- **F-26 Story export.** Story profile (1080x1920, preset fps, H.264, BT.709, AAC, loudness). *Accept:* rebuild
  Siavash story 01 v3 from a spec (when its footage is on the run machine) and a new synthetic story; export QA passes.

### Reels: takes, cuts, base (P4)
- **F-30 Take matching.** Persian-safe matcher (ZWNJ, Arabic yeh and kaf, digits) scores takes against script lines.
  *Accept:* reel 15's `takes.yaml` regenerated with the same line-take matches as the hand-fixed one.
- **F-31 Picks gate.** `cutroom picks` opens the take-picker page, saves `choices.json`, and the run waits for it.
  *Accept:* a run with no choices stops at the gate with a finding that says how to continue.
- **F-32 Silence cuts and tightening.** Gaps 0.12 to 0.18 s inside acts, 0.3 to 0.4 s at chapter breaks (preset),
  word membership by shrunk speech times, short fades at every join, optional atempo on setup lines. *Accept:* reel 15
  cut from its choices passes the edge checks; word count in equals word count out.
- **F-33 Voice clean.** DeepFilterNet chain from `voiceclean`. *Accept:* output 32-bit float, no clipping, loudness
  untouched.
- **F-34 Grade.** LUT and transform per preset; Apple Log, HLG and Rec.709 inputs; skin-first checks from
  `grade_check`. *Accept:* reel 11 night footage grades with face luma in the preset range.
- **F-35 Base video.** Frame-exact base from the cut (layouts F and S, zoom per shot, drift, eye anchor). *Accept:*
  frame count equals the timeline; camera rows on both sides of every shot change are right.
- **F-36 Matte and head track.** BiRefNet through `mattehq` (GPU, CPU fallback), alpha and head JSON per frame,
  re-encode with `setpts` before matting. *Accept:* alpha frame count equals base; head track smooth.
- **F-37 Reframe.** Crop windows per export size from the head track. *Accept:* face inside the 4:5 and 3:4 crops on
  every frame of reel 15.

### Captions and graphics (P5)
- **F-40 Caption model.** Groups chunked by a small dynamic program (3 to 5 words, multi-word terms kept, highlight
  breaks), times from shrunk word times, starts rounded up and ends rounded down to frames so no caption leaks across
  a cut. *Accept:* cue QA passes on reels 10 to 15.
- **F-41 Caption styles.** Named styles as data in presets (highlight, karaoke box, pop, bold stack, minimal, and
  Sina's series band style). *Accept:* golden stills for each style with Persian, mixed Latin, digits and emoji.
- **F-42 Persian text rules.** Bidi isolation of Latin runs in one element, ZWNJ preserved, digit style, separator
  ban, dash ban. *Accept:* the Persian golden corpus (`testing.md` → Persian corpus) passes.
- **F-43 Graphics blocks.** A block is a HyperFrames composition with declared typed variables and a manifest
  (name, description, variables, layer, safe zone, duration rules). Blocks come from Cutroom's library, the workspace
  and the HyperFrames registry. *Accept:* `cutroom blocks list` and `cutroom blocks lint` pass on all shipped blocks.
- **F-44 Cues.** A cue places a block on the timeline anchored to a spoken word, a segment, a frame or a marker,
  with variables. *Accept:* every word-anchored cue lands within one frame of its word.
- **F-45 Layers.** `back` (behind the person: multiplied by 1 minus matte), `front` (over everything), `wall`
  (room layer), `full` (full-frame sheet that drops the person). *Accept:* reel 15 stills match the old final's
  layer order at 10 sample frames.
- **F-46 Series kit port.** Sina's Production Ready engine (`engine.js`, `captions.js`, `paper.js`, `props.js`,
  `props3d.js`) becomes Cutroom blocks and styles. *Accept:* reel 15 rebuilt from `edit.yaml` alone.
- **F-47 Motion vocabulary.** Springs stretched to a frame count with named presets, keyframes with easing,
  sequence/all/delay/loop, markers bound to words, as data available to every block. *Accept:* unit tests and a
  motion fixture composition rendered to golden stills.
- **F-48 Transitions.** Cut, fade, slide, wipe, zoom, blur, and HyperFrames shader transitions. *Accept:* golden
  stills at the transition midpoint.
- **F-49 Layer render.** HyperFrames renders each layer; only unique caption keyframes are rendered for `front`; 8
  workers on 12 cores; frames stream to the compositor. *Accept:* reel 15 renders without a PNG pile over 2 GB.

### Sound, export, QA (P6)
- **F-50 Mix.** Voice, music bed (gain under voice in LU, high-pass, EQ), SFX on frames, short fades, master limiter,
  two-pass loudnorm to -14 LUFS and true peak -1.5 dBTP (preset). *Accept:* export QA loudness within 0.5 LU.
- **F-51 Beat grid.** Robust beat fit of the used music section and kick onset under 120 Hz for drops. *Accept:*
  on reel 06's music, beat period within 1 ms of the recorded 0.48004 s style fit.
- **F-52 Compositor.** Base, back layer times (1 minus matte), person, wall, front; 3-channel PNG treated as opaque;
  float intermediate. *Accept:* golden composite stills.
- **F-53 Export presets.** reel, story, feed 4:5, 1:1, shorts, 16:9, each with safe zones. *Accept:* a caption box
  outside a preset's safe zone is a `check` error.
- **F-54 Export QA.** Port of `export_qa.py` as a node and command. *Accept:* same verdicts as the Python tool on all
  reel finals.
- **F-55 Stills and contact sheets.** Stills at every cut (f-1 and f), at word anchors and at 0.5 s, plus a contact
  sheet. *Accept:* sheet produced for reel 15 within memory cap.
- **F-56 Cover.** Cover still from a frame with the preset's cover layout. *Accept:* reel 15 cover rebuilt.

### Agent and human surfaces (P7)
- **F-60 Check.** One browser session: lint, then runtime audits (layout overflow, safe zones, contrast, Persian
  order, caption overlap, black or frozen frames, loudness pre-check) with stills. *Accept:* seeded faults in
  `tests/fixtures/faulty/` are each found with the right code.
- **F-61 Preview.** Managed local preview server (`--status`, `--stop`, `--json`) using HyperFrames studio/player
  for compositions and a timeline page for the whole edit; scrubbing, layer toggles, safe guides, cue list that
  seeks. *Accept:* preview starts, seeks to a frame, stops; a Playwright test drives it.
- **F-62 Review.** Review page with the final, stills, findings and frame-anchored comments saved to
  `review_notes.json` (port of `review_notes.py` and the review server). *Accept:* comment saved at a frame survives a
  rebuild and is marked stale when its frame changes.
- **F-63 MCP server.** The same commands as MCP tools with generated input schemas; read-only and mutating tools
  separated. *Accept:* an MCP client lists tools, validates a spec and runs a plan.
- **F-64 Interchange.** `.otio`, EDL and FCPXML export with a list of dropped features. *Accept:* reel 15 cut opens
  in OpenTimelineIO's reader; FCPXML validates against the DTD.
- **F-65 Migrate.** `cutroom migrate` turns an old Studio edit folder (`cut.yaml`, `captions.yaml`, `sfx.yaml`,
  `choices.json`) into `edit.yaml`. *Accept:* reels 10 to 15 migrate with zero errors.

### Skills and docs (P8)
- **F-70 Agent skills.** The skills in `skills.md`, written to the kit's writing-for-agents rules. *Accept:* the
  usability test (`testing.md` → Usability) passes with only the skills as guidance.
- **F-71 Docs.** Generated spec reference, finding code reference, runbook. *Accept:* docs build; every finding code
  and every spec key documented.

### Workspace and final system (P9)
- **F-80 Studio as a workspace.** Presets for sina (reel, story), sepehr (reel), siavash (story); workspace file.
  *Accept:* `cutroom lint` passes on every migrated edit.
- **F-81 Final system test.** Root runs `testing.md` → Final system test. *Accept:* every row passes.

## 3. Out of scope for this build
Public release, hosted review links, cloud rendering, dubbing and eye contact, a native desktop GUI, Windows-native
renders, Rust. Ideas for later go to `decisions.md` → Later.
