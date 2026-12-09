# Cutroom skills

Cutroom ships its own agent skills in `skills/<name>/SKILL.md`, written to agent-kit's `writing-for-agents` skill
(`.agents/skills/writing-for-agents/SKILL.md`): a description that says when to use it, numbered steps each with a
"Done when", a short reference, no history. The skills are how an agent edits without reading Cutroom's source, so
the usability test (`testing.md` §6) is their test.

Each skill is built from sources that already exist. The lead of P8 reads the sources, keeps what is still true
under Cutroom, and drops what Cutroom now does by itself (a skill must not tell an agent to do by hand what a node
already does).

| Skill | Use when | Sources (paths: agent-kit `packs/creator/.claude/skills/…` unless marked Studio) |
|---|---|---|
| `cutroom` | Any Cutroom work: which command, which skill next | `architecture.md` CLI; `quality.md` UX rules |
| `cutroom-edit-reel` | Editing a reel end to end | `reel-edit`, `take-picker`, `ig-reel-scene`, `short-form-video`, Studio `system/docs/EDITING_PLAYBOOK.md` §1, §2, §5 and dated lessons |
| `cutroom-edit-story` | Editing a story | Studio `creators/siavash/stories/01-first-story/edit/PLAN.md`, `creators/siavash/profile/edit.md` |
| `cutroom-spec` | Writing or fixing `edit.yaml` | generated spec reference; examples |
| `cutroom-presets` | Making or tuning a creator preset | Studio `creators/*/profile/{edit,sound,voice}.md`, `look/*.md`; `architecture.md` §3.2 |
| `cutroom-captions-fa` | Captions and any Persian on-screen text | EDITING_PLAYBOOK caption lessons (2026-10-21, 11-06, 11-16, 11-27), `persian-writing` (kit), product hazard on dashes |
| `cutroom-graphics` | Choosing, placing and building blocks; motion choices | `motion-art-direction`, `animation-vocabulary`, `hyperframes`, `hyperframes-cli`, `hyperframes-registry`, `visual-media-design` (kit), EDITING_PLAYBOOK §2 "the look", §6, §7, creator `look/graphics.md` |
| `cutroom-sound` | Music, SFX, mix and loudness | EDITING_PLAYBOOK §3, `beat-sync-editing`, `real-sound`, creator `sound.md` |
| `cutroom-grade` | Grading log, HLG or Rec.709 footage | `video-color-grade`, `color-grading-finishing`, creator `look/grade.md`, playbook night-grade lessons |
| `cutroom-review` | QA, stills, review page, acting on Sina's notes | EDITING_PLAYBOOK §5 quality gate, review_notes lessons, Gemini sampling lessons |
| `cutroom-debug` | A command failed or a finding is unclear | finding registry; doctor; `quality.md` §2 |
| `cutroom-develop` | Changing Cutroom itself (a node, block, check) | this plan's `quality.md`, `testing.md`, `architecture.md` |

Rules for every Cutroom skill:
- Every command in a skill is real and tested: P8.10 runs a script that extracts each fenced `cutroom …` command from
  the skills and runs it against `examples/` (with `--json`), failing on any non-zero exit not marked `# expect-fail`.
- Every lesson copied from Studio keeps its date and turns into either a Cutroom guard (a lint, check or node
  behaviour, preferred) or a skill line (only when no guard can enforce it). P8.01 lists each lesson and where it
  went (`docs/lessons-map.md`), so none is lost.
- Creator-specific taste (Sina's "no words on cards", Sepehr's map world) lives in presets and preset docs, not in
  generic skills.
