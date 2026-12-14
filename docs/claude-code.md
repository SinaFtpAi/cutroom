# Cutroom in Claude Code

Cutroom is one normal web app. Open its URL in the Claude Code app's
built-in browser pane, beside the chat, and the same app runs there as
in any browser: sign-in, inbox, stations, queue and review all work at
the pane's width (720px to 1099px), on a full screen and on a phone.
Nothing needs installing in Claude Code for the app itself.

An MCP-capable agent in Claude Code can also look at the factory through
`cutroom mcp --server <url>`. That server-mode MCP offers read tools
(inbox, queue, progress, edit status, issues, metrics, and one station's
notes) and one note tool for adding a note to a station. It has no
approve, request-changes, redo or direct-change tool, and it cannot
take or release a station hold or cancel a job, so an agent working
beside you can report what it sees and leave notes, but only a person
in the app moves a station.

## 1. Run the dev server locally

From a Cutroom checkout that has passed `bash setup.sh`, start the dev
server, which uses a local file account store and needs no database or
factory config:

```bash
pnpm --filter @cutroom/cli exec cutroom serve --dev
```

The server listens on loopback, `http://127.0.0.1:4310` by default. To
use another port or host, set `CUTROOM_SERVE_PORT` or
`CUTROOM_SERVE_HOST` in the environment before starting it. Stop the
server with Ctrl-C.

Create the account you sign in with. The password rides in the
environment by name only; never paste it into a chat, a commit or a
config file:

```bash
export CUTROOM_USER_PASSWORD='<choose a password>'
cutroom user add <name>
unset CUTROOM_USER_PASSWORD
```

## 2. Open the app in the browser pane

Serve the app itself with the Vite dev server, pointed at the dev API
server from step 1:

```bash
CUTROOM_SERVER_URL=http://127.0.0.1:4310 pnpm --filter @cutroom/app dev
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
1024px) as the `browser-pane-800` and `browser-pane-1024` projects:

```bash
pnpm --filter @cutroom/app run test:e2e
```

## 3. Connect the server-mode MCP

The MCP server is a stdio server: Claude Code starts it, and it exits
when the session closes. Add it to the MCP config Claude Code reads for
the project (a `.mcp.json` file or your user MCP settings), pointing
`cutroom` at this checkout's CLI if the `cutroom` command is not on
your path:

```json
{
  "mcpServers": {
    "cutroom": {
      "command": "cutroom",
      "args": ["mcp", "--server", "http://127.0.0.1:4310"],
      "env": { "CUTROOM_TOKEN": "<session token>" }
    }
  }
}
```

Get the session token by signing in to the app: sign-in sets the
`cutroom_session` cookie on the dev origin, and that cookie's value is
the session token the same bearer credential (`CUTROOM_TOKEN`) carries
for sync-style clients. Copy it from your own browser's cookie storage
for the dev origin. Keep the token value out of git and out of chat
text; set it only in the MCP config on your own machine or in the
environment Claude Code inherits.

From a terminal, the same server starts with:

```bash
export CUTROOM_TOKEN='<session token>'
cutroom mcp --server http://127.0.0.1:4310
```

It stays alive for one MCP session and writes nothing to stdout except
the MCP protocol. Ask the agent to read the inbox, the queue, one
edit's status, or the issues, and to leave a note on a station. If it
needs to approve, redo or change a draft, that still happens in the
app, by a person, in one click.
