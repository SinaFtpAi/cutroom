# Server-mode MCP

Back to [the factory skill](../SKILL.md).

`cutwright mcp --server <url>` starts a stdio MCP server that lets an agent beside the Cutwright app read the factory and add station notes. It cannot approve, request changes, redo, hold, release, cancel or directly change a station. This page lists the connection contract, every tool and its inputs, the allowlisted routes and the refusals.

## Connecting

1. Start the factory server, or use an existing one. For local development `cutwright serve --dev` listens on loopback at `http://127.0.0.1:4310` by default; `CUTWRIGHT_SERVE_PORT` and `CUTWRIGHT_SERVE_HOST` change the address. See `docs/claude-code.md` for the dev account and browser-pane steps.
2. Get a session token for the account the session will use. A sign-in sets the `cutwright_session` cookie on the origin, and that cookie's value is the bearer credential `CUTWRIGHT_TOKEN` carries. Keep the value out of argv, chat, logs, config files that commit and reports.
3. In the MCP client config, start `cutwright` with args `mcp --server <http(s) base URL>` and set `CUTWRIGHT_TOKEN` in the environment the client inherits. A token set in the option or environment wins over an empty value; a missing token leaves requests unauthenticated and the server refuses protected routes.
4. `cutwright mcp --server <url>` accepts only `--server <url>`. It exits with `CR-E8001` (exit 2) when `--server` is missing, its value is not an http or https URL, or an unknown flag such as `--edit` or `--scope` appears; those flags belong to the local `cutwright mcp` server. It stays alive for one MCP session and writes only the MCP protocol to stdout; a refusal goes to stderr.

The server-mode entry uses the same MCP server name `cutwright` as the local server, but the tool set is the eight tools below, not the local edit, schema, plan, lint, check, run, stills, report or action tools.

## Tool surface

| Tool          | Mode | Inputs                                                                          | HTTP call(s)                                                 |
| ------------- | ---- | ------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `inbox`       | read | none                                                                            | GET `/api/me/inbox`                                          |
| `queue`       | read | optional `editId`                                                               | GET `/api/jobs` or `/api/jobs?edit=<editId>`                 |
| `progress`    | read | `editId`                                                                        | GET `/api/jobs?edit=<editId>`                                |
| `edit_status` | read | `editId`                                                                        | GET `/api/edits/<editId>` and `/api/edits/<editId>/stations` |
| `issues`      | read | none                                                                            | GET `/api/issues`                                            |
| `metrics`     | read | none                                                                            | GET `/api/metrics`                                           |
| `notes_list`  | read | `stationId`                                                                     | GET `/api/stations/<stationId>/notes`                        |
| `note_add`    | note | `stationId`, `scope`, `text`; optional `startFrame`, `endFrame`, `ref`, `topic` | POST `/api/stations/<stationId>/notes`                       |

- `edit_status` combines the edit row and its stations list into one envelope; each source route's findings ride along.
- `progress` is a snapshot of the edit's jobs from the jobs route (states, attempts and queue fields), not a live stream. Live per-frame progress uses the app's event stream.
- `note_add` validates its body against the frozen note schema before posting. A `range` note needs `startFrame` and `endFrame`, a `frame` note needs `startFrame`, and a `caption` or `take` note needs `ref`; otherwise it returns `CR-E8001` locally without posting. `scope` is `range`, `frame`, `caption`, `take` or `station`; `topic` is `cut`, `look`, `captions`, `graphics`, `sound` or `other`. `startFrame` and `endFrame` are non-negative whole numbers; `ref` and `text` are non-empty trimmed strings.
- `note_add` adds a note only. It never approves, redoes or changes the station draft or state; the server records its author and history.
- The client sends only a Bearer `authorization` header when a token is set, accepts JSON, and parses every reply with the core envelope schema. The token never enters an error message, so a refusal cannot leak it.

## Roles

- `metrics` and `note_add` need an operator account or above. A viewer token gets HTTP 403 and finding `CR-E9502` (minimum role operator) for both.
- `inbox`, `queue`, `progress`, `edit_status`, `issues` and `notes_list` accept a viewer token.
- `cutwright user add <name>` creates a viewer account; `docs/claude-code.md` shows how to promote the account in the local dev `.cutwright/accounts.json` store while the server is stopped. On a production server the instance owner seeds operator or admin accounts in the database; never edit a production account store or database from an agent session.
- The server derives the actor and role from the token's session; a client never sends an actor or role.

## Refusals and errors

- `CR-E8104` covers a server-mode request that is not on the allowlist and a failed server call. The allowlist is the seven read routes plus POST `/api/stations/<id>/notes`. Any other route, including approve, request-changes, redo, direct-change, hold, release and cancel paths, is refused locally before a request is sent. Their hints tell you to call a read or note tool; approving, redoing and direct changes stay in the app.
- A server that cannot be reached, answers HTTP without a JSON envelope, or answers a value that is not an envelope becomes `CR-E8104` with the server and path named and a hint to start the server, check `--server`, set `CUTWRIGHT_TOKEN` and call the tool again.
- `CR-E9502` means the account role is below the route minimum; it is not a retryable error. Ask the owner for an operator account or stay with viewer reads.
- `CR-E8001` means malformed note scope fields or a malformed server-mode argument. Fix the fields or invocation before trying again.
- `CR-E8002` names a missing path on the server. A server-origin refusal (for example a sign-in refusal) arrives as the server sent it; show the code, message and hint and stop rather than looping.

## Security rules

- Refer to `CUTWRIGHT_TOKEN` and every password by name and location only; never print, copy, summarize or commit a value.
- Keep the token in the client's environment or MCP config. A config file holding the token must not be committed; `.mcp.json` with a literal token stays out of git.
- Use the least role that answers the questions: a viewer token is enough for inbox, queue, progress, edit status, issues and notes list. Do not promote an account unless the operator asks and the server is the local dev store.
- Never call a station-changing API directly, never send an action from a server-mode session, and never claim a person's approval.
