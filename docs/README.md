# Cutwright documentation

Cutwright turns a short spec file and a creator preset into finished reels,
stories and YouTube edits through one deterministic pipeline, with lint,
check and QA gates before heavy work starts.

## Start here

- [Quickstart](quickstart.md): go from a clean machine to a first story.
- [Setup](setup.md): tool minimums, the one-command setup, fonts and
  troubleshooting.
- [Glossary](glossary.md): the one word for each concept, used by code,
  CLI text, findings, docs and skills.

## Running a workstation

- [Workstation runbook](runbook.md): locks, caches, memory and disk limits,
  and real-world fixtures on a local machine.
- [CLI reference](reference/README.md): generated specification and preset
  references, with every finding code and its fix hint.
- [Engine defaults](engines.md): how CPU engines are chosen and what the
  benchmark evidence shows.
- [Extensions](extensions.md): storage, auth, agent, importer, theme and
  block-pack extension points.
- [Cutwright in Claude Code](claude-code.md): the app in the browser pane and
  the server-mode MCP connection.

## Generated references

- [Edit spec reference](reference/spec.md): every `edit.yaml` key.
- [Preset reference](reference/preset.md): every preset key and default.
- [Finding reference](reference/findings.md): every finding code, severity,
  title and fix hint.
- [Finding pages](findings/README.md): one page per finding code.

## Running a server

- [Cutwright server runbook](runbook-server.md): installing, upgrading,
  rolling back, backing up, restoring and rotating secrets on one Linux host
  running the factory server.

## Architecture and decisions

- [Architecture decision records](adr/): the recorded structural choices.
- [Plan](../plan/README.md): the maintainer plan, tasks and milestones.
