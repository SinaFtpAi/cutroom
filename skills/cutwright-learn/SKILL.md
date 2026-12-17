---
name: cutwright-learn
description: Run the Cutwright learning pass for one format: group its open feedback events and write evidence-backed proposals for preset, playbook, golden, skill, judge-rubric, block-request or engine-issue changes. Use when a learning agent job runs or an owner reviews why a proposal exists.
cutwright-version: ">=0.1.0 <1.0.0"
---

# Format learning pass

The learning agent runs per format on the weekly schedule or after 20 new open feedback events (`plan/factory.md` section 6). It reads the format's open feedback events, its playbook, its preset and its rejected proposals, groups repeated notes, and writes proposals that carry their evidence event ids. It never edits a format, preset, playbook, skill or code directly. Engine code changes only through the engine issue loop, and format changes only through the owner's yes (C14).

## Read first

- The learning bundle from the job: `openEvents`, `playbook`, `preset` and `rejectedProposals`, plus the prompt carrying this contract.
- `plan/factory.md` section 6: feedback events, learning pass, replay test and the owner's decision.
- The format's playbook and preset in the bundle, so a proposed rule or value does not duplicate or contradict them.

## Steps

1. Read every open feedback event, oldest first. Group events that ask for the same change, for example six caption notes that all ask for red number highlights.
   Done when: every repeated idea in the open events is grouped once with every supporting event id listed.
2. Check each group against the playbook, preset and `rejectedProposals`. Drop any idea that already exists in the format knowledge or matches a rejected proposal. A rejected idea is not proposed again.
   Done when: every remaining group asks for a new, allowed change and no rejected idea remains.
3. Choose the proposal kind: `preset` for a value change, `playbook` for a rule, `golden` for a worked example, `skill` for a station skill change, `judge-rubric` for the judge rubric, `block-request` for a new or changed block, and `engine-issue` for a Cutwright engine bug. Engine-issue proposals become issue events for the issue loop, not format proposals.
   Done when: every proposal has exactly one kind from that list.
4. Write each proposal with a short title, a structured `change` object, and `evidenceEventIds` naming only open events from the bundle. Every cited id must exist in `openEvents`. Keep one proposal per distinct idea.
   Done when: every proposal carries its evidence event ids and no idea appears twice.
5. Reply with one JSON object and no prose outside it: `proposals` with `kind`, `title`, `change` and `evidenceEventIds`. Stop after the reply: do not edit files, change a format version, approve a proposal or record a verdict.
   Done when: the reply validates against the bundle contract, and the run wrote only proposals or engine issue events.

## Reference

- Output shape: `{"proposals":[{"kind":"playbook","title":"Highlight numbers in red","change":{"station":"captions","rule":"Highlight numbers in red."},"evidenceEventIds":["event-id-1","event-id-2"]}]}`.
- `change` is a non-empty plain JSON object, or `{diff}` for a text change.
- Evidence ids must be open feedback events from this bundle; unknown, repeated or fabricated ids reject the whole reply and write nothing.
- A candidate matching a rejected proposal, or repeating an earlier candidate in the same reply, is skipped.
- The learning pass is a background job in the agent pool; it uses idle slots only and never delays station work.

## Next

- A preset, playbook, skill or judge-rubric proposal goes to the replay test (P13.06) before the owner decides it in the Proposals page.
- An engine-issue proposal goes to the issues audit (P13.03) as an issue event.

## Related

- [cutwright-factory](../cutwright-factory/SKILL.md): projects, formats, stations and operator work on a Cutwright server.
- [cutwright-review](../cutwright-review/SKILL.md): notes and review feedback that feed the learning pass.
