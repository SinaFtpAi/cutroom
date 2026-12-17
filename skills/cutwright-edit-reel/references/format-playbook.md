# Reading the format playbook for taste

Back to [the reel edit workflow](../SKILL.md).

A format is one creator and one kind (for example `reel` or `story`). Its numbers live in `presets/<creator>/<kind>.yaml`; its words and taste live in the format folder:

```
formats/<creator>/<kind>/
  playbook.md      plain-word rules grouped by station, each with a source
  rubric.md        what good means per station for the judge
  golden.yaml      approved edits that set the bar, each with why
  examples/        short approved extracts used as worked examples
```

On a server the same files are versioned rows on the format's current version; on a standalone workspace they are files under the workspace root. `cutwright preset explain <creator>/<kind> --json` shows the numbers and which layer set each one.

## What the playbook is for

The playbook holds the creator's taste: palette, type, graphic density, what may never appear on screen, preferred hook shape, length target for the format, which words go on screen, music and bed preferences, and shooting or framing preferences. The skills hold generic craft that is true for every creator ("captions are what was said", "every cut needs a reason", "pick on picture").

Use both, in this order:

1. A finding, guard or the constitution wins over any playbook rule. If the playbook asks for something a guard forbids (an em dash, an invented number, a safe-zone breach), fix the data and record the conflict in the living plan and as a format proposal.
2. The playbook decides taste where the skill leaves a choice. For example, the skill says a hook reads at phone width; the playbook says which words the format puts in the hook. The skill says one graphic moves at a time; the playbook says the palette and whether words go on cards.
3. Where the playbook is silent, use the skill's generic craft and the demo examples. Never import another creator's taste from memory.

## How to read it

1. Locate the format folder from the edit's `preset` key (`<creator>/<kind>`), read `playbook.md` and read every section for the stations this edit runs: `script`, `takes`, `rough-cut`, `look`, `captions`, `graphics-sound`, `final` (fewer for a story). Shooting and lighting preferences live here too; read them before giving advice.
   - Each section groups plain-word rules by station. Read the rule's source line: a person's note, an approved edit or a feedback event. When two rules conflict, prefer the more specific and later rule with a named source, and record the ambiguity for the format owner.
   - Done when you can list the rules that apply to each step you are about to do.
2. Read `rubric.md` sections for the stations you touch. They say what the judge and the creator look for there; they are not extra craft rules and they never replace a guard.
   - Done when you know what good means for this format at that station.
3. Read `golden.yaml` and the matching extracts in `examples/`.
   - Each golden edit names why it sets the bar and gives a cut list or caption list to compare against. Use it for structure, pacing and taste; never copy its content, numbers or facts into a new edit.
   - Done when you can compare your plan with at least one golden edit for the same format.
4. Read the numbers in the preset with `cutwright preset explain <creator>/<kind> --json` and `--key <keyPath>` for one key. The playbook says "warm grade" or "tight gaps"; the preset key says the exact value or range. Change numbers in the edit's `overrides` only when this edit needs it and the reason is in the living plan.
   - Done when each taste rule that maps to a key has its effective value and origin recorded.

## Working with the playbook over a run

- Keep a living plan for the edit that lists every instruction the person gives, added the moment they say it. Check the plan and the playbook before each planning or revision step.
- When the person gives a rule for this edit, apply it in `edit.yaml` and record it in the living plan. When the rule is repeatable across edits of the format, record it in the format playbook with its source: in a standalone workspace update the format files; on a server propose the change through `cutwright-actions` (`propose-format-change`) and let the owner decide; never save a format version directly. Never edit an old version in place and never write creator taste into a skill or a shared block default.
- A station agent reads only the sections for its own station and the files its station may change. It points to the playbook instead of copying its rules. The general workflow is in [cut-craft.md](cut-craft.md).
- When the format has no playbook yet, follow the skill's generic craft and draft the first taste rules from the person's own notes and approved edits. In a standalone workspace, write them into the format files; on a server, propose them through `cutwright-actions` (`propose-format-change`) and let the owner decide; never save a format version directly. Do not invent preferences the person never stated.
