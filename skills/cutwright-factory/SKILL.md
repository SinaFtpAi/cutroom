---
name: cutwright-factory
description: Use when working beside the Cutwright app as an operator's assistant through the server-mode MCP (`cutwright mcp --server <url>`): read the inbox, queue, edit progress, edit status, issues, metrics and station notes, add scoped notes, explain station state and direct or agent actions, and help a person decide what to click without ever approving, redoing or changing a station.
cutwright-version: '>=0.1.0'
---

# Cutwright factory assistant

Use this skill when you help an operator watching or running a Cutwright server, normally through the server-mode MCP from an MCP client such as Claude Code. Come back to the `cutwright` skill for core terms and the rest of the pack when the session moves to local edit work or ends.

The server-mode MCP gives you a read view of the factory and one write tool that adds a station note. It has no approve, request-changes, redo, hold, release, cancel or direct-change tool. A person in the app moves every station; you report what needs attention, add the note they ask for, and say what they need to click.

## What to read

| Read                                                               | Use it for                                                                                                                                  |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [references/server-mode-mcp.md](references/server-mode-mcp.md)     | Connecting `cutwright mcp --server <url>`, token and role rules, every tool and its inputs and routes, refusals and error codes.            |
| [references/operator-workflow.md](references/operator-workflow.md) | The station line, states, progress, queue pools, note scopes and topics, roles, direct changes, agent actions, redos and approval rules.    |
| `docs/claude-code.md`                                              | Running the dev server, opening the app in Claude Code's browser pane, promoting a dev account and connecting the server-mode MCP.          |
| `../cutwright-actions/SKILL.md`                                    | The action registry, direct and agent actions, role rules, destructive and publish confirmation, and undo, for non-server-mode action work. |
| `../cutwright/SKILL.md`                                            | Core terms and the route to station and editing skills.                                                                                     |

## Connection and tools

Run `cutwright mcp --server <server-url>` as a stdio MCP server; the server URL is an http or https base URL such as `http://127.0.0.1:4310`. Put the session token in `CUTWRIGHT_TOKEN` in the client's environment or MCP config, never in argv, chat text, logs or a commit. The tool list is fixed:

- Read tools: `inbox` (no inputs), `queue` (optional `editId`), `progress` (`editId`), `edit_status` (`editId`), `issues` (no inputs), `metrics` (no inputs), `notes_list` (`stationId`).
- Note tool: `note_add` (`stationId`, `scope`, optional `startFrame`, `endFrame`, `ref`, `topic`, and required `text`).
- No tool approves, requests changes, redoes, takes or releases a hold, cancels a job or changes a draft. `metrics` and `note_add` need an operator account or above; a viewer token is refused with HTTP 403 and `CR-E9502` (minimum role operator). The other reads accept a viewer token.

## Steps

1. Connect and check the session before speaking about the factory.
   - Confirm the client started `cutwright mcp --server <url>` and that `CUTWRIGHT_TOKEN` is set in the environment the client inherits. Never print, echo, copy or summarize the token value; refer to it by name and location only.
   - Confirm the session serves the server-mode tools above. If `--server` is missing or malformed the entry refuses with `CR-E8001` (exit 2); an unknown flag such as `--edit` or `--scope` is also a server-mode usage error because those belong to the local `cutwright mcp`.
   - Done when you can name the server URL, the account role you are using (or that it is unknown) and the eight server-mode tools available.

2. Read the inbox first, then the edit's state.
   - Call `inbox` to list the stations waiting on the signed-in user across projects, ordered by project priority, then deadline, then waiting time. Lead with those items when the operator asks what is open.
   - Call `edit_status` with an `editId` for the edit row and its stations with names, states and rounds. Call `progress` or `queue` with an `editId` for the edit's jobs; without `editId`, `queue` lists all factory jobs. `progress` is a snapshot of the jobs route, not a live per-frame stream.
   - Call `issues` for factory issues grouped by fingerprint, and `metrics` for the dashboard metrics series when the operator asks about reliability or speed. Both are read-only; `metrics` needs operator or above.
   - Done when you can name the edits, stations, states, rounds, waiting people, queue fields and any failed or grouped issue that needs a person's attention.

3. Read notes and add a note only on request.
   - Call `notes_list` with a `stationId` before advising on a station draft, so you answer the open notes instead of repeating them. Notes are ordered oldest first; a note's scope and topic say what it is about.
   - Call `note_add` only when the operator asks you to leave a note. Pick the narrowest scope: `range` uses `startFrame` inclusive and `endFrame` exclusive, `frame` uses `startFrame`, `caption` or `take` uses `ref`, and `station` covers the whole station. `topic` may be `cut`, `look`, `captions`, `graphics`, `sound` or `other`. Write `text` in plain words in the operator's language (Persian or English) with the exact frame, range or line and the change wanted.
   - Missing scope fields return `CR-E8001` before any request is sent: `range` needs both `startFrame` and `endFrame`, `frame` needs `startFrame`, and `caption` or `take` needs `ref`. A note never approves, redoes or changes the station draft or state; the server records its author and history.
   - Done when every added note has the right scope, frame or ref and text, the result names the note id and author, and no station state changed.

4. Explain what can happen next and what a person must click.
   - Read [references/operator-workflow.md](references/operator-workflow.md) for the station states, progress shapes, queue pools, roles and invalidation rules. A station moves `queued` to `drafting` to `rendering` to `checking` to `awaiting-approval` to `approved`; a failed check goes back to the agent for at most 2 rounds, then is shown with findings marked, never hidden. Request changes moves a draft to `revising`; a redo throws the draft away and starts fresh with a one-line reason.
   - Small exact changes (pick another take, fix a caption word, nudge a cut point by frames, toggle a cue, move a station's priority) are direct actions in the app. Larger jobs (new project, add a format, make story versions, fix what the judge flagged, import shoots) are agent actions that show a plan and progress and return undo for each version. The app, command box, API, CLI and action MCP call one action registry; see `../cutwright-actions/SKILL.md` for action names, roles, confirmation and undo.
   - Server-mode MCP exposes none of those changes. Tell the operator the exact app action or one-click choice, the station and frames involved, and why it matters. Only a person with the right project role approves a station, requests changes, confirms a destructive or publish action or decides a proposal; an agent never does.
   - Done when the operator knows what is waiting, what the app will do next on its own, and which single click or note is theirs to make.

5. Report clearly and never overstate.
   - Lead with the answer and the items that need the person. Name edit ids, station names, states, frame ranges, queue position or ETA, and the tool result you used. Say plainly when a read failed or a role refused a tool.
   - Separate what you read, what you noted and what remains a person decision. Never say a station is approved, changed, redone or cancelled unless the app state you read afterwards says so; an approval always comes from a person's click (constitution C13).
   - Never put a secret value, session token, password or private host in a report or note. Keep the token in the environment or MCP config only.
   - Done when the operator can act from your report without re-reading the raw envelopes, and every claim matches a read result.

6. Handle refusals and errors by their code.
   - `CR-E9502` means the account role is below the route minimum: for `metrics` or `note_add`, ask the owner for an operator account or use a viewer only for inbox, queue, progress, edit_status, issues and notes_list. The dev path promotes an account by editing `.cutwright/accounts.json` while the server is stopped, as `docs/claude-code.md` shows; never edit a production database.
   - `CR-E8104` means a server-mode request was not on the allowlist or the server could not be reached or did not answer a valid envelope. Check the `--server` URL, that the server is running, and that `CUTWRIGHT_TOKEN` is set, then call a read or note tool again; never try a station-changing route.
   - `CR-E8001` means the note fields or a server-mode argument are malformed; fix the scope fields or the invocation. `CR-E8002` names a missing server path; `CR-E9501` and server refusal codes come from the server envelope as sent, so show the code, message and hint without retrying in a loop.
   - Done when the failure is reported with its code and exact fix, or the corrected read or note succeeds.

## Reference

- **Server-mode tool surface.** Seven read tools: `inbox`, `queue`, `progress`, `edit_status`, `issues`, `metrics`, `notes_list`. One note tool: `note_add`. The client allowlists only GET `/api/me/inbox`, `/api/jobs`, `/api/edits/<id>`, `/api/edits/<id>/stations`, `/api/issues`, `/api/metrics`, `/api/stations/<id>/notes`, plus POST `/api/stations/<id>/notes`; any other route is refused locally with `CR-E8104`.
- **Connection.** `cutwright mcp --server <url>` is stdio only, exits when the session closes, and accepts no `--edit` or `--scope`. The token is the session token a sign-in sets as the `cutwright_session` cookie; pass it as `CUTWRIGHT_TOKEN` in the environment, never in argv or text.
- **Station line.** Seven stations: `script`, `takes`, `rough-cut`, `look`, `captions`, `graphics-sound`, `final`. Stories default to `script` (optional), `rough-cut`, `captions`, `graphics-sound` and `final`; YouTube adds chapters and a thumbnail. Station 2 to 6 render proxy drafts; only `final` renders full resolution.
- **Never approve.** Server-mode MCP has no approve, request-changes, redo, direct-change, hold, release or cancel tool. The app and browser pane are for the person's clicks; the agent reads, notes and explains.
- **Dev setup.** `cutwright serve --dev` listens on loopback (`http://127.0.0.1:4310` by default); the app runs separately with `CUTWRIGHT_SERVER_URL=http://127.0.0.1:4310`. `cutwright user add <name>` creates a viewer account; only the local dev store `.cutwright/accounts.json` may be promoted by hand, and it is gitignored. See `docs/claude-code.md`.

## Never

- Approve a station, request changes, redo a draft, take or release a hold, cancel a job or change a station draft through any path, or claim one happened.
- Print, echo, paste, commit or summarize `CUTWRIGHT_TOKEN` or any password or secret value.
- Call a station-changing route or bypass a server-mode refusal; never edit a production account database or server code.
- Forget that `metrics` and `note_add` need operator or above, or silently retry a refused call with the same role.
- Add a note the operator did not ask for, or write a note with the wrong scope, a missing frame range or an invented fact.
- Treat a server-mode read as live progress; it is a snapshot and the app's event stream shows live updates.

## Next

- Read `../cutwright-actions/SKILL.md` when the job moves to action registry work with the right agent identity and role.
- Read the matching `../cutwright-station-script/SKILL.md` (or another station skill) when the operator asks how a station agent drafts its work.
- Read `../cutwright-review/SKILL.md` when the operator wants to review a draft, notes or the final.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-presets/SKILL.md` for format taste and station order; `../cutwright-debug/SKILL.md` for finding codes; `../cutwright-judge/SKILL.md` for judge results shown at a station.
- `../cutwright-edit-reel/SKILL.md` and `../cutwright-edit-story/SKILL.md` for local edit work outside the server.
