# Studio: the company's instance of Cutwright

Studio is Sina's company's video factory, built **on** Cutwright and kept **out of** Cutwright (constitution C17, D-40,
D-41). Cutwright stays generic and public-ready; everything that names the company, its people, its server, its
database, its storage or its taste lives here. This file is the Studio plan while it sits in the Cutwright plan
folder; task S1.01 moves it into the Studio repo, and from then on the Studio repo's copy is the only one that
changes.

**When:** after Cutwright's P14 gate and the `v1.0.0` tag. No S task starts before that, so Cutwright is never shaped
around one company. Then Sina sets everything up on the server, tests and fixes it, and only then hands it to the
operators.

## 1. What Studio is

| Part | What it holds |
|---|---|
| **The Studio repo** (the existing company GitLab repo `studio`, reshaped; its old content kept under `legacy/` until S4 archives it) | The instance: `studio.yaml` and `factory.yaml` for the company server, the theme and branding, Persian as the default language, the company's extensions, seed data (formats, presets, playbooks, golden sets, block packs) and the deployment runbook |
| **The Studio database** (the company's central PostgreSQL instance, database `cutwright`) | Everything the instance does day to day: projects, creators, formats and their versions, edits, stations, notes, jobs, issues, feedback, proposals, metrics |
| **The Studio server** (the shared company machine, 80 vCPU and 128 GB RAM) | A released Cutwright inside `cutwright.slice`, the media store, the agents |
| **Studio's extensions** (packages in the Studio repo, loaded through Cutwright's extension points) | Arvan S3 backup of originals (storage backend), the importer for the old Studio repo (importer), the company theme (theme), later Meta Graph API publishing for its accounts (publish target, D-26) |

## 2. Sina's answers (2026-12-12) and what is still needed

Answered:
- **Server:** 80 vCPU and 128 GB RAM, shared with many other services and developer platforms. Proposed starting
  share: 24 vCPU and 48 GB by day, 48 vCPU and 80 GB from 01:00 to 07:00, to agree with the server's operators;
  pressure back-off on.
- **Database:** Cutwright's own database `cutwright` on the company's central PostgreSQL instance; nothing installed on
  the server for it.
- **Agent accounts and budgets:** decided later with the operators.
- **Time per reel:** lower is better, measured against the old way for each format.
- **Design:** the Cutwright app as built with the best taste and performance practice; Sina reviews the built app
  (Cutwright P10.13) and Studio adds only its theme and defaults.
- **Order:** Studio is built after Cutwright is finished; Sina sets it up on the server, tests and fixes it, then hands
  it to the operators.

Still needed (S1 lists them under "Waiting on Sina"):
1. From the central database's operators: database `cutwright`, roles `cutwright_migrator` and `cutwright_app`, the
   connection budget, whether connections go through a pooler, and the instance's backup policy.
2. From the server's operators: the agreed `cutwright.slice` sizes, free disk for the media store, OS version, and how
   people reach Studio (company network, VPN, a domain with HTTPS).
3. Arvan S3 bucket and credentials for originals (by name and location only).
4. Later, with the operators: agent accounts, ladders and budgets.

## 3. Structure (C18 holds here too)

The Studio repo follows the same structure rules as Cutwright (constitution C18, `architecture.md` §20 of Cutwright):
a `structure.yaml` map, the same checks in CI, ADRs for structural changes. Its fixed layout:

| Folder | Holds | Never holds |
|---|---|---|
| `instance/` | `studio.yaml`, `factory.yaml` (secrets by name), the pinned Cutwright version | Code |
| `extensions/<name>/` | One package per extension (storage-arvan, import-legacy, theme-studio, blocks-production-ready, later publish-meta), each with its contract tests | Changes to Cutwright: a generic need goes upstream as a Cutwright issue, never a copied or patched Cutwright file |
| `seeds/formats/<creator>/<kind>/` | Formats in the export layout, loaded with `cutwright import --formats` | Media |
| `deploy/` | The server runbook, slice sizes, units overrides | Secret values |
| `docs/` | Operator guide (Persian), ADRs | Cutwright's own docs (linked, not copied) |
| `legacy/` | The old repo content until S4.03 | Anything new |

Studio never forks Cutwright: it pins a released version and upgrades by changing that pin.

## 4. Phases

### S1: the Studio repo as an instance (agents, in a Studio worktree; never pushed without Sina, C12)
- **S1.01 Move this plan.** Copy `studio.md` into the Studio repo as `plan/README.md`; leave a pointer here.
- **S1.02 Reshape the repo.** Move today's content under `legacy/` (unchanged, read only); lay out §3: `instance/`
  with `studio.yaml` and `factory.yaml` (values of §2, secrets by name), `extensions/` (already there from Cutwright P14.08's branch
  `cutwright/handover`: the series block pack and the old-cut-format importer; S1.02 starts by merging it), `seeds/`, `deploy/`, a README; pin the
  released Cutwright version. Read agent-kit `products/studio.md` hazards first (never commit media; Sepehr's content read only).
- **S1.03 Theme and defaults.** The company theme through Cutwright's theme system; Persian default language; the
  company's role names and notification texts.
- **S1.04 Storage extension.** Arvan S3 backup of originals through Cutwright's storage backend interface, with the
  old `system/studio/media.py` behaviour (D-11) as its reference; tests against a local S3-compatible server.
- **Done when:** `cutwright doctor --instance studio.yaml` is green on a development machine with a development
  database, and the extension tests pass.

### S2: the company's content (agents)
- **S2.01 Importer.** The old-Studio importer as a Cutwright importer extension, grown from the migrate code in
  `extensions/` (S1.02): creators, profiles, reel and story
  folders (through the old cut formats Cutwright's `migrate` reads), scripts, notes, media manifests; `--dry-run`;
  idempotent.
- **S2.02 Presets.** Formats for sina (reel, story), sepehr (reel), siavash (story), each non-base value citing its
  source (profiles, `HANDOFF.md`, the last approved reel settings, Siavash's locked decisions: no GPU, gemini
  transcription), with stations and CPU engines.
- **S2.03 Playbooks.** One per format from Cutwright's `plan/lessons-map.md` (rows marked "creator taste"; the
  generic lessons are already guards or skill lines), the old `EDITING_PLAYBOOK.md`, profiles and looks, and the notes of the last approved reels; rules grouped
  by station, each citing its source; a rubric section per station.
- **S2.04 Block packs.** Sina's series kit (already a block pack in `extensions/`, from Cutwright P14.08) and any
  other creator-specific blocks, with their golden stills.
- **S2.05 Import reels 10 to 15** and fix lint by new spec versions only; one run each, then fully cached.
- **S2.06 Golden sets.** Proposed per format with why; Sina confirms (park only this task until then).
- **Done when:** every format lints and explains clean from a development database; every imported reel renders and
  passes export QA; Sina has confirmed the golden sets.

### S3: on the server (Sina leads; agents help only when asked, C16)
- **S3.01 Staging.** Sina (or an agent Sina asks) installs a released Cutwright with Studio's config on the server
  inside a staging slice, against a staging database on the central instance; `doctor` green.
- **S3.02 Bench on the real machine.** `cutwright bench` inside the slice by day and by night; engines, pool slots and
  pressure thresholds chosen; other services checked for slowdowns.
- **S3.03 Seed and import** S2's content into the staging database.
- **S3.04 Soak.** Cutwright's soak test (`testing.md` §9 row S) on this server with Studio's content.
- **S3.05 Production install** when Sina says so: production database, production slice, backups, HTTPS.
- **Done when:** staging passes the soak and production is installed, both on Sina's word.

### S4: Sina's own testing, then the operators
- **S4.01 Sina's acceptance.** The rows below on real shoots in Studio, with Sina approving; every problem becomes
  a Cutwright issue (generic, fixed in Cutwright and released) or a Studio task (company-specific), fixed and retested.

| Id | What | Pass when |
|---|---|---|
| A1 | Sina shoots a new series reel no task used and uploads it from a phone | the line reaches station 1 with no other action from anyone |
| A2 | Sina takes it through every station in the app | approved at every station using only clicks, notes and direct changes; no person edits a file; agents write zero code files |
| A3 | Sina's time | measured active minutes (F-135) clearly below the old way for the same format (the baseline: Sina times one reel of that series made the old way, or the records of the last three); lower is better and the dashboard tracks it weekly (D-38) |
| A4 | Quality | final passes export QA, cue QA and loudness; the judge lists no problem Sina left open; Sina says it is as good as the last hand-made reel of that series; the final version is recorded and in the nightly export |
| A5 | Parallel and learning | during A1 to A4 another operator takes a story through another project; neither station waits more than 25 percent past its shown ETA; afterwards a learning pass on A2's notes writes at least one proposal with replay numbers, and Sina decides it in the app |

- **S4.02 Operator readiness.** Accounts, roles, projects, agent ladders and budgets with the operators; a short
  guide in Persian; a first week with Sina watching the dashboard.
- **S4.03 Archive the old repo content.** `legacy/` removed from the main branch after the import is verified (it
  stays in git history and in the nightly export), on Sina's word.
- **Done when:** Sina signs off on A1 to A5 and the operators have their first approved reels.
