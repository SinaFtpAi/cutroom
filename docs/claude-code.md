# Cutwright in Claude Code

Cutwright is one normal web app. Open its URL in the Claude Code app's
built-in browser pane, beside the chat, and the same app runs there as
in any browser: sign-in, inbox, stations, queue and review all work at
the pane's width (720px to 1099px), on a full screen and on a phone.
Nothing needs installing in Claude Code for the app itself.

An MCP-capable agent in Claude Code can also look at the factory through
`cutwright mcp --server <url>`. That server-mode MCP offers read tools
(inbox, queue, progress, edit status, issues, metrics, and one station's
notes) and one note tool for adding a note to a station. It has no
approve, request-changes, redo or direct-change tool, and it cannot
take or release a station hold or cancel a job, so an agent working
beside you can report what it sees and leave notes, but only a person
in the app moves a station.

## 1. Run the dev server locally

From a Cutwright checkout that has passed `bash setup.sh`, start the dev
server, which uses a local file account store and needs no database or
factory config:

```bash
pnpm --filter @cutwright/cli exec cutwright serve --dev
```

The server listens on loopback, `http://127.0.0.1:4310` by default. To
use another port or host, set `CUTWRIGHT_SERVE_PORT` or
`CUTWRIGHT_SERVE_HOST` in the environment before starting it. Stop the
server with Ctrl-C.

Create the account you sign in with. The password rides in the
environment by name only; never paste it into a chat, a commit or a
config file:

```bash
export CUTWRIGHT_USER_PASSWORD='<choose a password>'
cutwright user add <name>
unset CUTWRIGHT_USER_PASSWORD
```

`cutwright user add` always creates a **viewer** account; it has no
role flag yet. That is enough for the app and for most server-mode
reads, but two server-mode tools need an **operator** account or
above: `metrics` and `note_add`. With a viewer token both are
refused with HTTP 403 and finding `CR-E9502` (minimum role
operator); the inbox, queue, progress, edit status, issues and
notes-list reads accept a viewer token. Section 3 says which token
to use.

For local `--dev` only, promote your own account before you start
(or while the server is stopped):

1. Stop `cutwright serve --dev` with Ctrl-C if it is running.
2. Open the accounts file `cutwright user add` wrote:
   `.cutwright/accounts.json` in the folder you ran it from, or the
   path in your `CUTWRIGHT_ACCOUNTS_FILE` environment variable.
3. In your user's JSON object, change `"role": "viewer"` to
   `"role": "operator"`. Keep the JSON valid (quotes and commas
   unchanged). Operator is the least role that passes both gates;
   `"isAdmin": true` also passes every route minimum.
4. Start `cutwright serve --dev` again and sign in again, so the
   session token you copy in section 3 belongs to the operator
   account.

This file is dev-store data: it is gitignored, so never commit it.
On a production server there is no file to edit: the instance owner
seeds operator or admin accounts in the server's database, and an
agent token must be a session token of such an account. Until
`cutwright user add` grows a role flag, a viewer token taken from the
account above cannot use `metrics` or `note_add`; that is a stated
limitation of the dev path, not a server fault.

## 2. Open the app in the browser pane

Serve the app itself with the Vite dev server, pointed at the dev API
server from step 1:

```bash
CUTWRIGHT_SERVER_URL=http://127.0.0.1:4310 pnpm --filter @cutwright/app dev
```

Then:

1. In the Claude Code app, open the built-in browser pane beside the
   chat.
2. Paste the app address in the pane's address bar:
   `http://127.0.0.1:5173`
3. Sign in with the account from step 1. Every page keeps its
   accessible names at pane width (720px to 1099px), in English and in
   Persian with right-to-left layout.

Every Playwright journey also runs at the pane's widths (800px and
1024px) as the `browser-pane-800` and `browser-pane-1024` projects,
on the desktop viewport as the `desktop` project, and on a phone
(390px) as the explicit `phone` project:

```bash
pnpm --filter @cutwright/app run test:e2e
```

No spec pins its own viewport: a spec-level pin silently overrides
the project viewport, which is how two journeys once ran at phone
width inside the pane projects while claiming pane coverage. The
`viewport` journey pins each project's effective width, and the
upload and script journeys assert their project's width before
they start, so a new pin fails in the project it defeats.

## 3. Connect the server-mode MCP

The MCP server is a stdio server: Claude Code starts it, and it exits
when the session closes. Add it to the MCP config Claude Code reads for
the project (a `.mcp.json` file or your user MCP settings), pointing
`cutwright` at this checkout's CLI if the `cutwright` command is not on
your path:

```json
{
  "mcpServers": {
    "cutwright": {
      "command": "cutwright",
      "args": ["mcp", "--server", "http://127.0.0.1:4310"],
      "env": { "CUTWRIGHT_TOKEN": "<session token>" }
    }
  }
}
```

Get the session token by signing in to the app: sign-in sets the
`cutwright_session` cookie on the dev origin, and that cookie's value is
the session token the same bearer credential (`CUTWRIGHT_TOKEN`) carries
for sync-style clients. Copy it from your own browser's cookie storage
for the dev origin. Keep the token value out of git and out of chat
text; set it only in the MCP config on your own machine or in the
environment Claude Code inherits.

The token's account role decides two tools: `metrics` and `note_add`
require operator or above, so with the viewer account from step 1
they answer 403 (`CR-E9502`). Promote the account first (step 1),
then sign in again and use that account's token here. The other
tools (inbox, queue, progress, edit status, issues, notes list)
accept a viewer token.

From a terminal, the same server starts with:

```bash
export CUTWRIGHT_TOKEN='<session token>'
cutwright mcp --server http://127.0.0.1:4310
```

It stays alive for one MCP session and writes nothing to stdout except
the MCP protocol. Ask the agent to read the inbox, the queue, one
edit's status, or the issues, and to leave a note on a station. If it
needs to approve, redo or change a draft, that still happens in the
app, by a person, in one click.
