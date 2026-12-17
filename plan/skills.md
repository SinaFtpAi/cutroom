# Cutwright skills

Cutwright ships one connected skill pack, versioned with the CLI, so that any agent (Claude Code, Codex, OpenCode,
Cursor, Antigravity or any tool that reads the open Agent Skills format) can use Cutwright the best way possible
without reading its source (D-45). The skills are written to agent-kit's `writing-for-agents` skill
(`.agents/skills/writing-for-agents/SKILL.md`): a description that says when to use it, numbered steps each with a
"Done when", a short reference, no history. They are Cutwright's real interface for agents, held to the same bar as
the code.

## How the pack is built

- **One door.** `cutwright` is the entry skill every agent reads first: what Cutwright is, the core ideas (workspace,
  edit, preset, format, station, node, finding) in a short glossary, and a routing table "you want to … → read
  this skill next". Every other skill starts with one line naming when to come back to `cutwright`.
- **A graph, not a pile.** Each skill ends with "Next" and "Related" links. `skills/INDEX.md` (generated) draws the
  graph; a test fails on a broken link, an orphan skill (not reachable from `cutwright`), or two skills claiming the
  same job.
- **Live truth over copied truth.** References that change with the code are generated, never hand-written: spec and
  preset keys from the schemas, finding codes with their fixes from the registry, CLI commands and flags from the
  command tree, MCP tools from the server, the block catalogue (built-in, pack and registry) from `blocks list`.
  They are regenerated in every build; CI fails when a committed reference drifts from the code. Skills point to
  commands that answer live (`cutwright schema`, `preset explain`, `blocks search`, `explain <code>`) for anything
  else.
- **Small and loaded on demand.** A `SKILL.md` stays under 150 lines; depth lives in `references/*.md` named in a
  "What to read" table, the way the HyperFrames skills do.
- **Installed in one command.** `cutwright skills install [--agent …] [--scope user|project]` puts the pack where each
  agent looks (`.claude/skills`, `.agents/skills`, `.codex/skills`, `.opencode/skills`, `.cursor/rules` pointer) and
  writes a short `AGENTS.md` block; `--with-hyperframes` adds the official HyperFrames skills at the pinned version
  for block authors; `cutwright skills check` warns when installed skills and the CLI version differ. The MCP server
  serves the same skills as resources, so an MCP-only agent gets them too.
- **Generic** (C17): no creator, company, host or private path; examples use the demo workspace (P11.13).
- **Kept current with the code.** A task that adds or changes a command, key, finding, block, station or action
  updates the skill that teaches it in the same commit (`quality.md` §3 item 10b).
- **Measured.** The skill evals (P14.11) give fresh agents of at least three different CLIs only the installed pack
  and a set of demo tasks; success rate, commands, findings hit and time are recorded; a release that makes the
  numbers worse fails.

## The pack

| Group | Skill | Use when | Sources (paths: agent-kit `packs/creator/.claude/skills/…` unless marked) |
|---|---|---|---|
| Door | `cutwright` | Any Cutwright work: concepts, which command, which skill next | `architecture.md` CLI; `quality.md` UX rules; glossary (P11.11) |
| Edit | `cutwright-edit-reel` | Editing a reel end to end | `reel-edit`, `take-picker`, `ig-reel-scene`, `short-form-video`, old Studio `system/docs/EDITING_PLAYBOOK.md` §1, §2, §5 and dated lessons |
| Edit | `cutwright-edit-story` | Editing a story | old Studio story plan and profile notes (craft only) |
| Edit | `cutwright-edit-youtube` (P14.11) | Editing a long 16:9 video with chapters and a thumbnail | F-140, `short-form-video` (inverted), YouTube export preset |
| Edit | `cutwright-clips` (P14.11) | Cutting short clips from a long video | F-146, old Studio `shorts.py` notes |
| Pieces | `cutwright-spec` | Writing or fixing `edit.yaml` | generated spec reference; examples |
| Pieces | `cutwright-presets` | Presets, formats, playbooks, rubrics and golden sets | `architecture.md` §3.2, `docs/formats.md` (P11.16) |
| Pieces | `cutwright-captions` | Captions and any on-screen text, any language; `references/persian.md` for Persian and RTL | caption lessons (2026-10-21, 11-06, 11-16, 11-27), `persian-writing` (kit), dash rule |
| Pieces | `cutwright-graphics` | Choosing and placing blocks and effects; motion choices | `motion-art-direction`, `animation-vocabulary`, `visual-media-design` (kit), EDITING_PLAYBOOK §2, §6, §7 |
| Pieces | `cutwright-blocks` (P11.21) | Making or adapting a block: HyperFrames contract, runtimes, registry search and add, `blocks check`, `blocks dev`; every HyperFrames capability (generated `hyperframes-features.md`) | `hyperframes`, `hyperframes-cli`, `hyperframes-registry` (linked at the pinned version, telemetry steps removed), `parity.md` |
| Pieces | `cutwright-sound` | Music, SFX, sourcing with credits, mix and loudness | EDITING_PLAYBOOK §3, `beat-sync-editing`, `real-sound`, F-59 |
| Pieces | `cutwright-grade` | Grading log, HLG or Rec.709 footage; finishing treatments | `video-color-grade`, `color-grading-finishing`, night-grade lessons, F-38 |
| Pieces | `cutwright-reference` (P11.21) | Studying a reference video's pacing; finding B-roll with rights | F-69 |
| Quality | `cutwright-review` | QA, stills, review page, acting on notes | EDITING_PLAYBOOK §5 quality gate, review_notes lessons, Gemini sampling lessons |
| Quality | `cutwright-debug` | A command failed or a finding is unclear | finding registry; doctor; `quality.md` §2 |
| Factory | `cutwright-factory` (P11.21) | Working with a Cutwright server as an operator's assistant: projects, inbox, queue, stations, notes, actions | `factory.md` §3, §4, §4b; the MCP server-mode tools |
| Factory | `cutwright-station-<name>` (7, P11.18) | A station agent on the server drafting or revising one station | `factory.md` §3 and §4, `architecture.md` §14, the matching skill above, the format playbook's station section (linked, never copied) |
| Factory | `cutwright-judge` (P11.19) | Scoring a draft against a format's rubric | the playbook rubric sections, `factory.md` §5 |
| Factory | `cutwright-triage` (P13.04) | Grouping new engine issues and drafting fix tasks before the weekly audit | `factory.md` §7, `templates/task.md` |
| Factory | `cutwright-learn` (P13.05) | Turning a format's feedback events into proposals | `factory.md` §6, the format's playbook and rejected proposals |
| Build on | `cutwright-self-host` (P14.11) | Installing, upgrading, backing up and sizing a Cutwright server | `docs/runbook-server.md`, F-141 |
| Build on | `cutwright-extensions` (P14.11) | Writing a storage, auth, agent, importer, theme or block-pack extension | `architecture.md` §19, `docs/extensions.md` |
| Build on | `cutwright-develop` | Changing Cutwright itself (a node, block, check) | this plan's `quality.md`, `testing.md`, `architecture.md` §20 |

Rules for every Cutwright skill:
- Every command in a skill is real and tested: P11.10 runs a script that extracts each fenced `cutwright …` command from
  the skills and runs it against `examples/` (with `--json`), failing on any non-zero exit not marked `# expect-fail`.
- Every lesson copied from Studio keeps its date and turns into either a Cutwright guard (a lint, check or node
  behaviour, preferred) or a skill line (only when no guard can enforce it). P11.01 lists each lesson and where it
  went (`plan/lessons-map.md`), so none is lost.
- Creator-specific taste (Sina's "no words on cards", Sepehr's map world) lives in presets and format playbooks
  (versioned in the database, exported as `formats/<creator>/<kind>/playbook.md`), not in skills; station skills
  point to the playbook section. Studio's playbooks are written in `studio.md` S2.03, not by Cutwright tasks.
- Skills ship with Cutwright and are generic (C17): no creator, company, host or private path in them; examples use the
  demo workspace (P11.13); the genericity check (P14.08) covers `skills/`.
- Every skill names the version range of Cutwright it teaches in its frontmatter; `skills check` compares it.
