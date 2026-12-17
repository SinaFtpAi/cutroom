# Operator workflow

Back to [the factory skill](../SKILL.md).

Use this page to explain what the Cutwright factory does on its own, what a person can change and what a server-mode assistant may do. The app's own pages stay the source of live state; this page gives the vocabulary and the rules behind the server-mode reads and notes.

## Stations

A station is one step of the line with one approvable result. Each format's preset lists its stations in order under `stations:`. The defaults are:

| #   | Station          | The agent drafts                                                                 | The approver sees in the app                                                           | Typical direct change or note                                |
| --- | ---------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 1   | `script`         | Clean lines from a brief, then the read sheet, then the transcript lined up      | Script editor, read sheet view and transcript beside the script with mismatches marked | "Line 4: say it shorter"; direct text edit                   |
| 2   | `takes`          | The best take per line with a reason (script match, delivery, picture, mistakes) | The take picker with playable takes and the agent's pick and reason                    | Click another take; "line 3: take 2 has more energy"         |
| 3   | `rough-cut`      | Segments, gaps, shots (layout and zoom)                                          | Proxy video with the timeline; segments and shots on a strip                           | "4 to 8 s drags, tighten"; "zoom in on 12 s"                 |
| 4   | `look`           | Grade, framing, camera drift and matte where cues need it                        | Stills at every cut and the proxy, before and after grade                              | "Too dark at 12 s"; "face too low in the S shots"            |
| 5   | `captions`       | Caption groups, text, highlights and style                                       | Proxy with captions and an editable caption list                                       | Fix a word inline; "highlight ۷۰ تا in red"                  |
| 6   | `graphics-sound` | Cues and blocks, music bed and section, SFX and mix                              | Proxy with every layer, layer toggles and the cue list                                 | "Drop the card at 20 to 23 s"; "music too loud under line 2" |
| 7   | `final`          | Full-resolution render, export QA, cue QA, judge report and cover                | Full player with frame stepping, QA and judge results, cover                           | Approve, or a note that reopens the station it names         |

Stations 2 to 6 render proxy drafts (720p, fast encode) so each round takes minutes on CPU; only `final` renders at full resolution. Stories default to `script` (optional), `rough-cut`, `captions`, `graphics-sound` and `final`. YouTube edits add chapters to `rough-cut` and a thumbnail to `final`.

## Station states and invalidation

A station follows this state machine:

```
queued -> drafting -> rendering -> checking -> awaiting-approval -> approved
             ^                         |
             |                    fails: agent fixes, at most 2 rounds
             +---- revising <-- changes-requested
```

- A draft that fails lint, QA or the judge goes back to the agent for at most 2 rounds before a person sees it; after that it is shown with its findings marked, never hidden.
- A change at a later station that alters an earlier station's output re-plans the edit. Every approved station whose output hash changed returns to `awaiting-approval` for the changed ranges only; the app highlights those ranges and unchanged stations stay approved.
- Every state change is a row in `station_events` with who, when and why, so each reel keeps a complete history.

## What a person can do at a station

- **Approve.** The next station starts at once. Only a person with the approver role does this; an agent never approves.
- **Request changes** with one or more notes. A note has a scope, an optional topic and free text in Persian or English. The agent revises and the station comes back for approval.
- **Direct change.** Small exact changes that need no agent: pick another take, fix caption text, nudge a cut point by frames, toggle a cue. The server applies the spec change, re-renders the affected range and records feedback like a note.
- **Redo.** Throw the draft away with a one-line reason; the agent drafts again from scratch.

Note scopes are:

| Scope     | Fields                                       | Meaning                                                              |
| --------- | -------------------------------------------- | -------------------------------------------------------------------- |
| `range`   | `startFrame` inclusive, `endFrame` exclusive | A time range in edit-timeline frames, such as 4.0 to 8.0 s.          |
| `frame`   | `startFrame`                                 | One exact frame; inspect the frame before and after if it is a cut.  |
| `caption` | `ref` naming the caption line                | One caption line's text, timing, highlight or style.                 |
| `take`    | `ref` naming the take                        | One take choice, reason, layout or sound.                            |
| `station` | none                                         | A whole-station instruction applied consistently across the station. |

Topics are `cut`, `look`, `captions`, `graphics`, `sound` and `other`. A station note has no status field: `resolvedByVersionId` is null while the note is open and names the edit version that answered it once resolved, and `createdAt` records when it was written. Adding a note to an approved station reopens that station: the server records the `reopen` event and moves it to `changes-requested`. The `open`, `resolved` and `reopened` statuses belong to QA review-pack notes, not station notes.

## Progress and the queue

- **Per node:** stage name, frames or seconds done of total, rate and ETA, updated from the worker every half second, at most 4 updates a second per job reach a browser. Nodes without a known end show as running with elapsed time.
- **Per render:** one bar per layer and step of the draft or final (base, matte ranges, captions, each graphics layer, composite, mix, encode, QA).
- **Per station and per edit:** the station strip shows a bar on the station being drafted (agent thinking, then rendering, then checking), and the edit card shows the whole line's progress.
- **Queue:** the Queue page lists every running and waiting job in every pool with its project, priority, position, bar and ETA; owners can reorder by priority, cancel or pause a project, and operators see their own projects.
- **Uploads:** each file has a bar with speed and resume state.

The scheduler runs jobs in Postgres pools: `heavy` (matte, depth, segment, transcribe, align, voice enhance, full-resolution final renders), `render` (HyperFrames layer renders, proxy drafts, encodes), `light` (ingest probes, lint, check, stills, QA, cache work) and `agent` (station agents, judge, learning and triage agents, per account and provider limits). Order inside a pool is priority, then nearest deadline, then weighted fair share across projects, then oldest job. Station work runs before learning and background work, which uses idle slots and pauses when station work arrives. A running job finishes or is cancelled; urgent work takes the next free slot. Leases let a dead worker's job return to the queue and resume; a job that fails 3 times stops with an issue event. The scheduler backs off heavy and background claims while host pressure is high.

## Projects, roles and people

- A project groups edits (a series, campaign, client or channel) with an owner, members, a priority (`urgent`, `high`, `normal`, `low`) and optional deadline per edit. Every edit belongs to one project.
- Roles per project: `owner` (settings, members, format changes), `approver` (approves stations), `operator` (uploads, notes, direct changes, cannot approve) and `viewer`. The instance's first account is owner everywhere by default. A station can be assigned to one person; otherwise any approver of the project can take it.
- One inbox per person lists every station waiting for that person across all projects, ordered by priority, then deadline, then waiting time, with an estimate of the review time.
- Many people can watch an edit; one person holds a station at a time (a soft lock with presence, shown as another person reviewing, expiring after 10 minutes idle and takeable with a visible notice). Notes and direct changes merge in order; two direct changes to the same caption or cut point conflict and the second person sees the first result and confirms.
- Pages update through the event stream; nobody refreshes manually. A station waiting for a person, a deadline at risk, a failed job and an agent budget pause notify in the app.

## Direct actions, agent actions and the action registry

- Small exact actions run at once: approve, pick another take, fix a caption word, nudge a cut by frames, move a station's priority. They are API calls recorded as feedback.
- Everything else is an agent action: new project, add a format, make story versions, fix what the judge flagged, import last week's shoots. The action opens a short form (or nothing), an agent job carries it out through the same API actions a person has, shows its plan and progress live, and reports what it changed with undo for each version it wrote.
- A command box on every page accepts what the person wants in Persian or English, turns it into actions in that page's context and shows them before running any that delete or publish.
- Every action is one registry with strict input schemas, a minimum role, a mode (`direct` or `agent`), `destructive`/`publish` flags and `agentAllowed`. Person-only decisions (`approve-station`, `request-changes`, `decide-proposal`) are never allowed to agents. A destructive or publish action stops in state `proposed` until a person confirms it. Undo never deletes history; it writes a new version equal to the parent with its own reason.
- Server-mode MCP is deliberately narrower: it has no action tool and no station-changing route. A server-mode assistant reads, notes and explains; the person or a correctly scoped action session with `../cutwright-actions/SKILL.md` does the change.

## What the assistant reports

Lead with what needs the person: edit id, station name, state, round, range or frame and what the app will do next. Name the tool result used. Separate read facts, notes added and decisions that belong to a person. Never state that a station was approved, changed, redone or cancelled unless a later read shows that state; an approval always comes from a person's click (constitution C13). Never include a token, password or private host in a note or report.
