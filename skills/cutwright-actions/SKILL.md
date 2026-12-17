---
name: cutwright-actions
description: Use when you need to change anything on a Cutwright server (projects, edits, stations, formats, notes, uploads, versions or proposals) through the action registry from the API, CLI, MCP or command box. Covers direct actions, agent actions, role and agent rules, confirmation for destructive or publish actions, progress and undo.
cutwright-version: '>=0.1.0'
---

# Cutwright actions

Use this skill when a person or agent asks to change Cutwright server data. Come back to the `cutwright` skill for core terms and the rest of the pack.

Every change goes through one action registry. The app's buttons, the command box, the API, the MCP tools, the CLI and agent jobs all call the same registry entries, so a button and a typed request do the same thing.

## What the registry tells you

An action entry carries:

- `name`: the registry name, such as `pick-take` or `add-format`.
- `schema`: a strict JSON Schema for the input; unknown keys are refused.
- `minimumRole`: `viewer`, `operator`, `approver` or `owner`.
- `mode`: `direct` runs at once; `agent` queues an `agent` pool job.
- `destructive` / `publish`: true when a person must confirm before it runs.
- `agentAllowed`: false for person-only decisions (`approve-station`, `request-changes`, `decide-proposal`).

Agents never get `approve-station`, `request-changes` or `decide-proposal`. Those are person decisions.

## Steps

1. Read the registry before choosing an action.
   - `GET /api/actions` returns every entry with its schema.
   - `cutwright action` with no name lists the generated CLI bindings.
   - Done when you have the exact action name, input schema, mode and minimum role.

2. Check which role the request needs.
   - The server derives the actor and role from the authenticated session and the project membership; a client never sends them.
   - An agent may call only actions marked `agentAllowed: true`.
   - Done when the action is allowed for the actor and the role meets `minimumRole`, or you tell the person which role is needed.

3. Run a direct action (for example `pick-take`, `fix-caption-word`, `nudge-cut`, `toggle-cue`, `set-priority`, `assign-station`).
   - API: `POST /api/actions/<name>` with the JSON body `{input}` or the action's own route from the generated API table.
   - CLI: `cutwright action <name> --input '<json>'`; the server names an action to call, never an actor or role.
   - MCP: call the generated `action_<name with underscores>` tool with the schema fields and `confirm: true`; the server identity is the session.
   - Done when the returned action row has state `done` and its result names the version or row it changed.

4. Run an agent action (for example `new-project`, `add-format`, `propose-format-change`, `make-story-versions`, `fix-judge-problems`, `import-shoots`).
   - Dispatch the same way; the server queues an `agent` pool job and returns the action id.
   - The agent shows its plan first (`announcePlan`), then streams progress events. Plan steps may call only agent-allowed registry actions.
   - Done when the action shows its plan before any step runs and ends in state `done` with the result's `steps` and `versions`.

5. Handle destructive and publish actions.
   - If the entry has `destructive: true` or `publish: true`, the action stops in state `proposed` and runs nothing.
   - An agent can never confirm it. A person with the minimum role confirms the proposed action in the app or through the confirmation request.
   - Done when the person confirms and the action reaches `done`, or when the person declares it and the action is cancelled with nothing changed.

6. Undo a version an action wrote.
   - Every version in the action result carries `versionId`, `reason` and `undoable: true`.
   - Run the `undo-version` action with `{versionId}` on the target's current version.
   - Undo never deletes or rewrites history: it writes a new version equal to the parent, with its own reason, and makes that new version current.
   - Done when the action returns `undone: true`, `currentVersionId` names the new version, and the undone row is unchanged.

7. Report what changed.
   - Name the action id, state, result row ids and version ids with reasons.
   - Done when the person can find every change and its undo from your report.

## Error codes

| Code       | Meaning                      | Fix                                               |
| ---------- | ---------------------------- | ------------------------------------------------- |
| `CR-E9350` | Unknown action               | List the registry and use a real name             |
| `CR-E9351` | Invalid action input         | Match the action schema; check the path in `data` |
| `CR-E9352` | Role too low                 | Ask a member with `minimumRole`                   |
| `CR-E9353` | Action not allowed to agents | Let a person do it                                |
| `CR-E9354` | Person confirmation needed   | Ask a person to confirm the proposed action       |
| `CR-E9355` | Confirmation not valid       | Confirm a proposed action that is still waiting   |
| `CR-E9356` | Action could not run         | Read the message and plan finding, fix it, retry  |

## Never

- Send an `actor` or `role` from a client; the server derives both from the session.
- Call a handler or write server tables outside the registry.
- Pass an agent confirmation for a destructive or publish action.
- Approve a station, request changes on a person's behalf or decide a proposal as an agent.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright/SKILL.md` for the core Cutwright vocabulary and command map.

## Related

- `../cutwright-factory/SKILL.md` for projects, inbox, stations and queue work.
- `../cutwright-review/SKILL.md` for notes and review decisions.
