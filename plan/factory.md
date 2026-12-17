# The Cutwright factory

What Cutwright becomes after the engine (P0 to P6): a 24/7 editing factory that any team can run on its own server.
Creators shoot and upload; agents on the server edit every reel, story and YouTube video through a
fixed line of stations; a person approves every station in one web app with short notes ("I don't like 4 to 8 s,
tighten it"); and the factory learns each format from those approvals and notes, so the same note is not needed
twice. Decided with Sina on 2026-12-12 (`decisions.md` D-15 to D-47). Where this file and `spec.md` disagree, this
file wins until the root folds the difference into `spec.md`; the constitution wins over both.

## 0. Cutwright is generic; Studio is one company's instance (D-40, constitution C17)

Everything in this file describes **Cutwright**, a generic product that anyone could self-host, and that Sina may
publish later. Nothing in it names a person, a company, a server, a database host, a storage provider or a language
as a fixed choice: those are configuration, data or extensions. **Studio** is Sina's company's instance of Cutwright,
a separate repo built **after** Cutwright is finished (phases S1 to S4, `studio.md`).

| Cutwright (this repo, generic, public-ready) | Studio (separate repo, Sina's company) |
|---|---|
| Engine, CLI, MCP, CPU engines, chunked render | Nothing of its own; it uses a released Cutwright version |
| `cutwright serve`: API, scheduler, workers, media store, agents runner, learning loops, issue loop | The instance config: which database, which machine share, which agent accounts and budgets |
| The Cutwright app (web UI) with English and Persian (RTL) built in, a theme system and the action registry | Branding and theme, Persian as the default language |
| Generic base presets (reel, story, youtube), neutral demo formats and examples | The creators, formats, presets, playbooks, golden sets and block packs of Sina, Sepehr, Siavash and later ones |
| Extension points: storage backends, auth, agent adapters, importers, publish targets (later) | Its extensions: Arvan S3 backup, the importer for the old Studio repo, later Meta publishing for its accounts |
| Self-hosting: a container image and a compose file with a bundled database, systemd units with a configurable resource slice, a runbook | The company's server setup: the central PostgreSQL instance, `cutwright.slice` sizes on the shared 80-vCPU machine, HTTPS, people's accounts |
| Acceptance on demo data and the maintainer's real-footage suite | Acceptance on real shoots by Sina, then by the operators |

## 0.1 Two ways to run Cutwright: local mode and server mode (D-53)

Cutwright runs one engine in two modes. Only the storage and auth layers differ, behind the same
interfaces in `packages/server`; server mode adds PostgreSQL, the scheduler and multiple operators.

| | Local mode (`cutwright serve --local`; default on a fresh install) | Server mode (`cutwright serve --config factory.yaml` or `--server`) |
|---|---|---|
| Operators | one operator, no login (fixed local owner session behind the same auth interface) | many operators, accounts, roles and sign-in |
| State | files under `<workspace>/.cutwright/local/` for accounts, projects, stations, versions, events, notifications and media; no PostgreSQL | PostgreSQL database and media store from `factory.yaml` |
| Work | same engine, nodes, stations and web app; local GPU when present, under the same local machine locks (`~/.cache/cutwright/heavy.lock`, `~/.cache/cutwright/gpu.lock`) | scheduler pools, workers and agent runner from `factory.md` |
| When | laptop or single creator; fresh install with no `factory.yaml` or PostgreSQL URL configured | shared team server or any deployment with PostgreSQL |

`cutwright serve` with no flags chooses local mode when no `factory.yaml` or PostgreSQL URL is
configured. `--config <factory.yaml>`, `--server` or a configured server deployment selects server
mode unchanged. `--dev` keeps the development file-account server.

## 1. The idea in one picture

```
 SHOOT ──► UPLOAD ──► INTAKE ──► 1 SCRIPT ─► 2 TAKES ─► 3 ROUGH CUT ─► 4 LOOK ─► 5 CAPTIONS ─► 6 GRAPHICS+SOUND ─► 7 FINAL ─► DONE
 (phone)   (web app)  (server:    │           │           │               │          │              │                   │      (later:
                      proxy,      └───────────┴───────────┴───────────────┴──────────┴──────────────┴───────────────────┘       publish,
                      transcribe, each station: an agent drafts ─► Cutwright renders a draft ─► QA + judge ─► a person          metrics)
                      align)      approves, or asks for changes with notes on time ranges ─► the agent revises ─► again
                                                │
                                                ▼
                            every note, change and approval is saved (Postgres)
                                                │
               ┌────────────────────────────────┴───────────────────────────────┐
               ▼                                                                 ▼
   TASTE LOOP (data: formats)                                      ENGINE LOOP (code, Cutwright)
   notes cluster per format and station ─► a learning agent        failures, QA misses, agent reports and flags
   proposes a preset value, a playbook rule or a golden example    become fingerprinted issues ─► the owner audits weekly
   ─► replay test on past reels ─► the owner approves ─► new format version ─► a fix lands only with a regression test
```

Three things make it a factory and not a tool:
1. **It runs without being asked.** An upload starts the line. Agents draft every station on their own, 24/7, and
   the line only waits for a person's approval.
2. **A person still approves every station** (constitution C13). Approving is cheap: one click, or a note on a time
   range. Nobody edits a file or explains a technical setting.
3. **It learns.** Every note is data. The factory turns repeated notes into format knowledge (data) and repeated
   failures into engine fixes (code), each tested before the owner accepts it.

## 2. Who holds what

| Part | Holds | Never holds |
|---|---|---|
| **The Cutwright app** (`packages/app`, served by `cutwright serve`) | The interface for everything: projects, creators and formats (presets, playbooks, golden sets), reels, stories and videos, stations, the queue, issues, proposals, the dashboard; every button either does a small exact thing at once or asks an agent to do the work (§4b) | Engine logic; its own copy of any data (it reads and writes through the API) |
| **Cutwright engine** | All technical work: nodes, tools, rendering, QA, the CLI, the MCP server | Any creator's taste (that is preset and playbook data, C2) |
| **Cutwright server** (`cutwright serve`) | The API, the scheduler and workers, the media store, the agents runner, the event stream | State outside the database and the media store |
| **The database** (PostgreSQL: any reachable instance, or the one bundled in the compose file; D-34) | Everything that is text or a record: projects, creators, formats and their versions, edits and every spec version, scripts, stations, notes, jobs, runs, issues, feedback, proposals, evaluations, judge scores, agent runs and usage, users, metrics | Media bytes; anything sent to a third-party telemetry service (C15) |
| **Media store** (local disk by default; a storage backend extension can mirror originals elsewhere) | Footage, proxies, renders, render chunks, caches, stills, content-addressed by SHA-256 | Text records |

- **Versions instead of files in git.** Every change to an edit, a preset, a playbook or a golden set is a new
  version row with its author (a person, an agent run or the server) and reason, so history, diff and undo work in
  the app. A nightly export writes every format and edit as the plain files of `spec.md` §1.1 (optionally to a git
  mirror), so nothing is locked in the database.
- **Importers.** An importer extension turns another system's content into creators, formats and edits (P14.09
  defines the interface; Studio's importer for its old repo is S2's).
- **Standalone mode stays.** The CLI still works on a laptop with plain files (P0 to P6): `cutwright pull <edit>`
  writes an edit and its format as files, `cutwright push <edit>` sends a changed spec back as a new version, and
  `.cutwright/issues.jsonl` and `.cutwright/feedback.jsonl` sync up with `cutwright sync push` (F-66).

## 3. The stations

A **station** is one step of the line with one approvable result. Each format's preset lists its stations in order
(`stations:` key); the defaults:

| # | Station | The agent drafts | The approver sees in the app | Typical note or direct change |
|---|---|---|---|---|
| 1 | **Script** (before or after the shoot; optional per format) | Clean lines from a brief, then the **read sheet** (large-type pages for reading while recording); after intake, the transcript lined up against the script | Script editor, read sheet view for a phone or laptop, transcript beside the script with mismatches marked | "Line 4: say it shorter"; direct text edit |
| 2 | **Takes** | The best take per line with a reason (script match, delivery, picture, mistakes) | The take picker: every line, its candidate takes as playable clips, the agent's pick marked with its reason | Click another take; "line 3: take 2 has more energy" |
| 3 | **Rough cut** | Segments, gaps, shots (layout and zoom) | Proxy video with the timeline; segments and shots on a strip | "4 to 8 s drags, tighten"; "zoom in on 12 s" |
| 4 | **Look** | Grade, framing, camera drift, matte where cues need it | Stills at every cut and the proxy, before and after grade | "Too dark at 12 s"; "face too low in the S shots" |
| 5 | **Captions** | Caption groups, text, highlights, style | Proxy with captions, an editable caption list | Fix a word inline; "highlight ۷۰ تا in red" |
| 6 | **Graphics and sound** | Cues and blocks, music bed and section, SFX, mix | Proxy with every layer, layer toggles, cue list | "Drop the card at 20 to 23 s"; "music too loud under line 2" |
| 7 | **Final** | Full-resolution render, export QA, cue QA, judge report, cover | Full player with frame stepping, QA and judge results, cover | Approve, or a note that reopens the station it names |

Stations 2 to 6 render **proxy drafts** (720p, fast encode) so each round takes minutes on CPU; only station 7
renders at full resolution (F-96). Stories default to stations 1 (optional), 3, 5, 6, 7; YouTube videos add
chapters to station 3 and a thumbnail to station 7 (F-140).

### 3.1 What a person can do at a station

- **Approve.** The next station starts at once.
- **Request changes** with one or more notes. A note has a scope: a time range (`4.0 to 8.0 s`), a frame, a caption
  line, a take or the whole station; an optional topic (`cut`, `look`, `captions`, `graphics`, `sound`, `other`);
  and free text in Persian or English. The agent revises and the station comes back for approval.
- **Direct change.** Small exact changes that need no agent: pick another take, fix caption text, nudge a cut point
  by frames, toggle a cue. The server applies them to the spec, re-renders the affected range and records them as
  feedback exactly like a note.
- **Redo.** Throw the draft away with a one-line reason; the agent drafts again from scratch.

### 3.2 Station states and invalidation

```
queued ─► drafting (agent) ─► rendering ─► checking (lint, QA, judge) ─► awaiting-approval ─► approved
                ▲                                    │ fails: agent fixes, at most 2 rounds        │
                └──────── revising ◄── changes-requested ◄───────────────────────────────────────┘
```

- A draft that fails lint, QA or the judge goes back to the agent (at most 2 rounds) before a person sees it; after
  that it is shown with its findings marked, never hidden.
- A change at a later station that alters an earlier station's output (a cut change during captions) re-plans the
  edit. Every approved station whose output hash changed goes back to `awaiting-approval` **for the changed ranges
  only**; the app highlights those ranges, and unchanged stations stay approved (F-123).
- Every state change is a row in `station_events` with who, when and why, so the history of each reel is complete.

### 3.3 Progress you can watch, live

Every piece of work reports progress, and every screen shows it without a refresh (F-105, F-118):
- **Per node:** stage name, frames or seconds done of total, rate, ETA, from the worker every half second (at most
  4 updates a second per job reach a browser). Nodes without a known end (a model loading) show as running with
  their elapsed time.
- **Per render:** one bar per layer and step of the draft or final (base, matte ranges, captions, each graphics
  layer, composite, mix, encode, QA), so you see which part is slow.
- **Per station and per edit:** the station strip shows a bar on the station being drafted (agent thinking, then
  rendering, then checking), and the edit card shows the whole line's progress.
- **Queue:** a Queue page lists every running and waiting job in every pool with its project, priority, position,
  bar and ETA; owners can reorder by priority, cancel, or pause a project; operators see their own projects.
- **Uploads:** per file bar with speed and resume state.

## 4. Agents on the server

- **Runner.** `cutwright-agents` (a systemd service) takes agent jobs from the queue and runs a headless agent CLI
  through an adapter (`opencode`, `codex`, `claude`, `agy`; F-120). Each job gets a sandbox: a temp copy of that
  edit's text files, the station skill, the format's playbook, preset and golden examples, the notes, stills at the
  noted ranges, and the Cutwright MCP tools scoped to that edit. The agent's only output is a changed spec (C1); the
  server diffs it, rejects changes outside the allowed files, lints it and applies it atomically (F-124).
- **Provider ladder and budget.** Each agent role has an ordered list of model and account choices (as the build
  uses the Muse Ember ladder). The runner tracks usage per account, moves down the ladder when one is exhausted,
  and pauses agent jobs (never render jobs) with a visible reason when all are exhausted. Per-reel and per-day
  budgets stop a runaway loop (F-121).
- **Roles.** Station agents (one skill per station), the learning agent (taste loop), the issue triage agent
  (engine loop; groups and drafts, never changes code on the server), and the judge (F-131).
- **Concurrency.** Agent jobs run in the `agent` pool, separate from the media pools, so agents keep drafting for
  every project while heavy renders run (§4a).

## 4a. Many operators, many projects at once

Several people (operators: creators, editors, producers) work at the same time on several projects, and
the factory schedules all of it (D-30).

- **Projects.** A project groups edits (a series, a campaign, a client, a YouTube channel) with an owner, members,
  a priority (`urgent`, `high`, `normal`, `low`) and an optional deadline per edit. Every edit belongs to one
  project.
- **Roles per project.** `owner` (settings, members, format changes), `approver` (approves stations), `operator`
  (uploads, notes, direct changes, cannot approve), `viewer`. The instance's first account is owner everywhere by default. A station can be
  assigned to one person; otherwise any approver of the project can take it.
- **One inbox per person.** The app's home page lists every station waiting for that person across all projects,
  ordered by priority, then deadline, then waiting time, with an estimate of how long the review takes.
- **Working together on one edit.** Many people can watch an edit; one person holds a station at a time (a soft
  lock with presence, shown as "Sara is reviewing captions"; it expires after 10 minutes idle and can be taken
  over with a visible notice). Notes and direct changes from different people on one station are merged in order;
  two direct changes to the same caption or cut point conflict, and the second one is shown the first one's result
  and asked to confirm. Every change is attributed to its author.
- **Live updates.** Every page updates through the event stream (F-105): new drafts, state changes, who holds what,
  queue position and ETA. Nobody refreshes.
- **Notifications.** A station waiting for a person, a deadline at risk, a failed job and an agent budget pause
  notify in the app; email or a messenger bot later.

### The scheduler (the engine handles the timing)

All work is jobs in Postgres queues (D-19). One scheduler decides what runs next, so many projects share the server
fairly and urgent work goes first.

| Pool | What runs in it | Slots (set from the server's bench, `factory.yaml`) |
|---|---|---|
| `heavy` | Matte, depth, segment, transcribe, align, voice enhance, full-resolution final renders | Default 1 per 8 cores, never above available RAM divided by the largest node's `memoryMb` (replaces the single heavy lock on the server; the CLI keeps the lock) |
| `render` | HyperFrames layer renders, proxy drafts, encodes | Chromium workers share the cores left after `heavy` |
| `light` | Ingest probes, lint, check, stills, QA, cache work | Many; short jobs never wait behind long ones |
| `agent` | Station agents, judge, learning and triage agents | Per account and provider limits (F-121), not CPU |

- **Order inside a pool:** priority first; within a priority, the edit nearest its deadline; then weighted fair
  share across projects (a project that used more slot-time in the last hour yields), so one big project cannot
  starve the others; then the oldest job.
- **Stations before learning.** Work a person is waiting for (station drafts, revisions) runs before background
  work (learning passes, replay tests, night-quality renders, cache prune), which uses idle slots only and pauses
  when station work arrives.
- **No preemption of a running node.** A running job finishes or is cancelled; urgent work takes the next free
  slot. A job is cancellable from the app, and its partial outputs never land under a final name (C4).
- **Leases and recovery.** A worker claims a job with a lease it renews; a worker that dies loses its lease, and the
  job returns to the queue and resumes from the run state (F-06). A job that fails 3 times stops with an issue
  event.
- **ETA.** Each job's estimate comes from the bench and from the history of the same node kind on similar inputs;
  the app shows queue position and ETA for every waiting station.
- **Admission.** An upload checks disk before it starts (C9 disk preflight across the whole queue). When the queue
  for one project passes its daily limit, new work for that project waits with a visible reason instead of crowding
  the others.

### Living on a shared machine

Many teams will run Cutwright on a machine that also serves other work (Studio does: `studio.md`). Cutwright takes a
bounded share and gives way when others need the machine (D-35):
- **Its own resource slice.** The systemd units run inside `cutwright.slice` (or the compose file's CPU and memory
  limits) with a CPU quota, a memory limit and lower IO weight; an optional night size applies in a configured window.
  The scheduler's pool slots are derived from the slice, never from the whole machine.
- **Backs off under pressure.** The scheduler reads Linux pressure stall information (CPU, memory, IO) for the host
  every 10 s; above the thresholds in `factory.yaml` it stops claiming new `heavy` and background jobs until pressure
  falls. Running nodes are never killed for this.
- **Heavy background work in a quiet window.** Learning passes, replay tests, quality engines for non-urgent finals
  and cache prune run in the configured quiet window by default.
- **Measured, not guessed.** `cutwright bench` runs inside the slice, so engine choices and ETAs match what Cutwright
  really gets.

## 4b. Buttons, with an agent doing the work

The Cutwright app has a proper interface with buttons for everything, and agents do the work behind them (D-36):
- **Small exact actions run at once:** approve, pick another take, fix a caption word, nudge a cut by frames, move
  a station's priority. They are plain API calls, recorded as feedback.
- **Everything else is an agent action:** "New project", "Add a format for a new map series", "Make three story
  versions of this reel", "Fix what the judge flagged", "Import last week's shoots". The button opens a short form
  (or nothing), and an agent job carries it out through the same API actions a person has, shows its plan and
  progress live, and reports what it changed with undo for each version it wrote.
- **A command box on every page.** Type what you want in Persian or English ("move reel 16 before 17 and make it
  urgent", "write the read sheet for tomorrow's shoot from this brief"); the agent turns it into actions in that
  page's context and shows them before running any that delete or publish.
- **Every action is one list.** The API's actions are a single registry with schemas; the app's buttons, the command
  box, the MCP tools and the CLI all call into it, so an agent can do anything a person can, except approve a station
  or decide a proposal (C13, C14).

## 4c. One web app, in any browser, including Claude Code's

The app is a normal web app, so it runs in any browser and on a phone, and it is built to live in the Claude Code
app's built-in browser pane, where Sina works all day (D-32): open the app's URL there and everything is in that one
web app beside the chat, with the sign-in kept: inbox, stations, approvals, the Queue page and every live progress
bar (§3.3). Nothing needs installing in Claude Code.
- Every page works at the browser pane's narrow width as well as full screen and on a phone (P10.10).
- `cutwright serve --local` (the default on a fresh install) runs the same app on `localhost` against
  files under `<workspace>/.cutwright/local/` with no login; `cutwright serve --config factory.yaml` runs
  it in server mode.
- Any MCP-capable agent can help through `cutwright mcp --server <url>` (read the inbox, queue, progress, issues and
  metrics; write notes); it has no approve tool: approving stays a person's click in the app (C13).

## 5. Quality: how outputs stay high

1. **Golden sets.** Each format has a golden set: approved edits the owner marks as the bar, each with a line on
   why (F-83). Every change to a preset, playbook, skill or engine is scored against it before it is accepted.
2. **Automatic gates.** Lint, `check` runtime audits, export QA, cue QA and loudness on every draft (P1 to P7).
3. **The judge.** A vision-capable model scores station drafts (look, captions, graphics, final) against the
   format's playbook rubric, from stills and QA reports, and lists concrete problems with time ranges. It never
   approves; it only sends a draft back to the agent or flags it for the person. Its agreement with the approvers'
   decisions is measured, and a judge rubric change is itself a proposal tested on past decisions (F-131).
4. **People approve every station** (C13) and their notes feed both loops.
5. **Real-footage tests.** The build's real-world tests (RW-1 to RW-8) stay, and the factory adds a soak test and a
   factory acceptance test on a new real shoot (`testing.md` §5, §9).

## 6. The taste loop (formats learn)

Where knowledge lives (the database, one format per creator and kind, each part versioned, edited in the app's
format pages and exported nightly as files):
- **preset:** numbers (gaps, zoom, loudness, caption style, stations, engines).
- **playbook:** rules in plain words that agents read at every station ("never put words on cards", "this series
  opens on the map"). Each rule has its evidence (note ids or a date) and the station it applies to.
- **golden set:** the approved edits that set the bar, with why each one does.
- **examples:** short extracts the agents use as worked examples (an approved caption list, an approved cut list).

How it learns:
1. **Feedback events.** Every note, direct change, redo and approval is a `feedback_events` row: format, station,
   range, topic, text, the spec diff the agent made in response, and whether that revision was then approved (F-130).
2. **Learning pass.** A scheduled job (weekly, or after 20 new events for a format) runs the learning agent over
   one format's open events. It groups repeated notes and writes **proposals**, each one of: a preset value change,
   a playbook rule (new, edited or removed), a golden example, a new or changed block request, or an engine issue
   (handed to the engine loop) (F-133).
3. **Replay test.** For a preset, playbook or skill proposal, the server re-runs the affected station's agent on
   the inputs of the last N approved edits of that format (default 5), once with the proposal and once without, and
   compares both drafts with what the approver approved: cut points (frames off), caption text (edit distance), take picks
   (agreement), and a pairwise judge preference. A proposal is shown only with its numbers (F-134).
4. **The owner decides** in the app's Proposals page: approve (the server writes a new format version with the proposal
   id and evidence as its reason), reject with a reason (kept, so it is not proposed again), or ask for a change.
   Nothing changes a format without the owner's yes (C14).

## 7. The engine loop (Cutwright improves)

Built on agent-kit's lesson loop (`rules/global/durable-work.md`, `scripts/lessons.py`, `workflows/gather-lessons.md`):
record at the moment, gather on a schedule, one verdict per item, every fix gets a guard, ideas need the owner's yes,
prune what is done. Adapted for an engine, with error-tracker grouping:

1. **Capture** (F-66 local, F-132 server). An issue event is written automatically for: a failed node or run, a
   lint, check or QA error on a draft the agent could not fix in its 2 rounds, a judge flag the approver agreed with, a
   station that took more than 3 revision rounds. Agents add events with `cutwright report <kind> "<what happened>"`
   (kinds from the kit: `slowed`, `wrong`, `missing`, `conflict`, `dead-weight`, `idea`, plus `crash`). People add
   them with the app's "flag a problem" button on any frame.
2. **Fingerprint and group.** `fingerprint = sha256(code | node kind | node version | preset family | normalised
   message)`. Events with one fingerprint are one issue with a count, first and last seen, affected edits and
   stills. Near-duplicate issues (text similarity at or above 0.8, as `lessons.py` does) are shown side by side for
   merging.
3. **Audit** (`cutwright issues audit`, and the app's Issues page): weekly, from a board reminder. Each issue gets one
   verdict: `fix` (becomes a Cutwright task), `wontfix` with a reason, `duplicate` of another, `needs-info`. Issues of
   kind `idea` are always shown with evidence and wait for the owner's yes, never applied by an agent alone.
4. **Fix with a guard.** An issue closes as fixed only with a link to the commit and the regression test built from
   the edit that showed it (C5). A fixed issue whose fingerprint appears again reopens as `regressed` and is shown
   first.
5. **Prune.** Closed issues older than 90 days drop their event detail and keep the summary row.

Fixes are made by the normal Cutwright development flow (agent-kit dispatch, review, merge), never by an agent on the
production server, and a new Cutwright version reaches a production server only when its owner deploys it (C16).

## 8. Efficiency without a GPU

The server may have no GPU. Every node needs a CPU path that meets its budget (C9). Three rules, then one engine
per tool:

1. **Do less work.** Analyse on proxies (720p, 16 kHz mono audio). Matte, depth and segment run **only on the frame
   ranges where a cue needs them** (plus handles), never on a whole take. Clean and enhance only the cut audio, after
   picks. Cache everything by hash (F-04) so a revision reruns only what changed.
2. **Draft fast, finish once.** Stations 2 to 6 render 720p proxies with a fast encode; the full-resolution render
   with the slow, high-quality settings runs once, at station 7.
3. **Measure on the real server.** `cutwright bench` (F-90) runs every engine of every tool on fixed fixtures on the
   server itself and writes `bench/<host>.json`; each tool's default engine for that host is the fastest one that
   passes the tool's quality check, recorded in the server config. Runtime choice (ONNX Runtime by default, OpenVINO
   when the server is an Intel CPU with AVX-512 or AMX and the bench shows a win) is made by the same bench.

### Fix one thing, re-render only that part (D-37, F-97)

A caption typo must not re-render the reel. Three layers make a small change cost seconds, and the result is
checked to be identical in timing and clean at every seam:
1. **The graph reruns only what changed** (F-04, built): fixing a word changes the captions node's output; matte,
   grade, base, sound and every other node stay cached.
2. **Layers render only the changed frames:** the caption layer renders only the frames of the changed caption
   group (F-49 already renders unique caption keyframes).
3. **The video is built from cached chunks.** The composite and encode work in chunks of about 2 s cut on
   closed-GOP keyframes (`-force_key_frames` at chunk starts, fixed encoder settings per profile). Each chunk is
   cached by the hash of its inputs for that frame range; a change invalidates only the chunks it overlaps. The file
   is assembled by joining chunks without re-encoding (FFmpeg concat, stream copy). Audio is mixed and encoded once
   for the whole timeline and muxed in, because joining AAC pieces clicks, and a caption change does not touch it.

So a typo at 6 s re-renders one caption group's frames, re-encodes one or two chunks, joins and muxes: seconds, not
minutes. **Clean** is proven, not assumed: a test renders the same reel whole and in chunks and requires the same
frame count and timing, no decode errors, and every frame at each seam within PSNR 50 dB of the whole render; export
QA runs on the joined file, and cue QA runs on the changed range. If a change does touch the whole timeline (a new
grade, a music change), the same machinery simply rebuilds every chunk.

| Node | Today in Cutwright | CPU-first default (server) | Quality or fallback engine | Work avoided |
|---|---|---|---|---|
| `transcribe` | Taraneh-WLarge (Whisper large-v3 fine-tune, MIT) with a CTranslate2 decoder | Taraneh converted to CTranslate2 **int8**, faster-whisper on CPU, VAD skips silence | `gemini` cloud engine (exists) | Proxy audio once per source, cached by audio hash |
| `align` | wav2vec2 CTC (transformers) | Same model on CPU fp32; ONNX Runtime export if the bench shows a win; aligned per segment window | none needed | After picks, only chosen takes need exact word times |
| `voice-clean` | DeepFilterNet 3 | Same (real time on CPU) | FFmpeg EQ chain alone | Cut audio only |
| `voice-enhance` | MossFormer2 (ClearerVoice) | Off by default; CPU fp32 on cut audio when a preset turns it on | `voice-clean` | Cut audio only |
| `matte` | BiRefNet-matting (MIT), 1024 px | BiRefNet_lite ONNX at 512 px on keyframes every N frames, alpha blended between keyframes, edges refined at full size with a guided filter | Full BiRefNet in the night queue for station 7 when the bench allows; FFmpeg chroma key when the shot has a backdrop | Only cue ranges that use the `back` or `wall` layer, plus handles |
| `head-track` | Read from the matte alpha (`matte head`) | MediaPipe Face Landmarker (Apache-2.0; model card terms checked in the task) on the 480p proxy every 2nd frame, smoothed | Matte-based head | Framing no longer waits for matting |
| `segment` | SAM 2.1 large | SAM 2.1 hiera-tiny, single frame or a short beat | none | Only cues that need an object layer |
| `depth` | Video Depth Anything Small (Apache-2.0) | Depth Anything V2 **Small** (Apache-2.0; never Base or Large, they are non-commercial) ONNX for stills; VDA Small at 720 px for beats up to 4 s | none | Only cue ranges |
| `grade` | FFmpeg LUT and transform | Same (CPU) | none | Graded once on the base, cached |
| `music` (beat grid) | Robust fit (P6.02) | Same (CPU) | none | Used section only |
| `render-layer` | HyperFrames, headless Chromium, `--disable-gpu` | Same; workers = cores minus 2; unique caption keyframes only (F-49) | none | Proxy size for stations 2 to 6 |
| `encode` | x264 | Drafts: 720p `veryfast`; final: preset `slow` and CRF | none | Final once |

Banned on licence grounds (C6): RVM (GPL-3.0; the old Studio CPU matte uses it, Cutwright must not), MODNet until its
current licence is verified in writing (sources disagree), MMAudio weights, Depth Anything V2 Base and Large.

## 9. Data model (server Postgres; frozen shapes in `architecture.md` §11)

`users`, `sessions`, `workspaces`, `projects`, `project_members`, `formats`, `edits`, `station_holds`,
`notifications`, `edit_versions` (spec and script versions), `creators`, `format_versions`, `actions`, `render_chunks`, `stations`,
`station_events`, `notes`, `jobs`, `runs`, `run_nodes`, `media_objects`, `uploads`, `agent_runs`, `agent_usage`,
`feedback_events`, `issues`, `issue_events`, `proposals`, `proposal_evals`, `judge_scores`, `golden_items`;
later `publications`, `post_metrics`.

## 10. What the owner measures (the app's dashboard, F-135)

- **Approver minutes per edit:** active time in the app across all stations. This is the number the factory exists to
  shrink.
- **First-pass approval rate** per station and format, and **revision rounds** per station.
- **Reels per week** through the line, and time from upload to final.
- **Engine health:** open issues, regressions, failed runs per 100 runs.
- **Judge agreement** with the approvers' decisions.
- **Cost:** agent usage per reel per account.

## 11. Later (designed for now, built after P14)

- **Publishing** through the Meta Graph API: a `publish` station after final, scheduled posts, trial reels; a
  `PublishTarget` adapter interface and the `publications` and `post_metrics` tables are reserved (F-150 to F-152).
- **Performance learning:** post metrics (retention, shares, trial results) become feedback events, so the taste loop
  learns from the audience as well as from the approvers.
- **Auto-approve** for a station of a format, only when the owner turns it on for that station after its first-pass
  approval rate earns it. Off everywhere until then (C13).

## 12. Where Studio's answers went

Sina's answers of 2026-12-12 about the company's server (80 vCPU and 128 GB shared), its central PostgreSQL
instance, agent accounts, the time target and the design review are Studio's, recorded in `studio.md` with the
inputs Studio still needs. Cutwright keeps only the generic capabilities they asked for: an external or bundled
database with a connection budget and a pooler fallback (D-34), a resource slice and pressure back-off (D-35), and
time per edit tracked as "lower is better" (D-38).
