---
name: cutwright-sound
description: Use when adding, sourcing, placing or checking sound in Cutwright: music beds, anchored SFX, Openverse search and fetch, credits and licences, voice clean or enhance, mix and loudness findings.
cutwright-version: '>=0.1.0'
---

# Cutwright sound

Use this skill when an edit's music bed, sound effects, voice cleaning or loudness master needs work. Come back to the `cutwright` skill for core terms and the rest of the pack when sound work is done or moves to another area.

The format playbook owns the creator's taste in bed genre, effect palette and voice treatment; this skill holds generic craft and the guards.

## What to read

| Read                                                                                                                 | Use it for                                                               |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [../cutwright-spec/references/generated/spec-keys.md](../cutwright-spec/references/generated/spec-keys.md)           | Exact `edit.yaml` keys for `sound.bed`, `sound.sfx` and `asset_sources`. |
| [../cutwright-presets/references/generated/preset-keys.md](../cutwright-presets/references/generated/preset-keys.md) | Exact preset keys for `sound.*` and `nodes.voice-enhance`.               |
| `cutwright schema edit`, `cutwright schema preset`                                                                   | The live JSON Schema when you need boundary truth.                       |
| `formats/<creator>/<kind>/playbook.md`                                                                               | The format's taste rules for music, effects and voice treatment.         |
| [../cutwright-edit-reel/SKILL.md](../cutwright-edit-reel/SKILL.md)                                                   | The full reel flow that calls this skill.                                |
| [../cutwright-debug/SKILL.md](../cutwright-debug/SKILL.md) and `docs/findings/<code>.md`                             | The exact fix for a finding code.                                        |

## Live commands

These commands read schemas and example edits and change no files. Run them from `examples/` (or prefix paths with `examples/` from the repo root).

```bash
cutwright schema edit
cutwright schema preset
cutwright lint reel-min
cutwright preset explain demo/reel --key sound --workspace reel-min
```

## Steps

1. Read the live truth and the format's taste.
   - Read the edit's `sound` block and `asset_sources`, then the resolved preset with `cutwright preset explain <creator>/<kind> --key sound --json`. For voice enhancement, run the full `cutwright preset explain <creator>/<kind> --json` and inspect `nodes.voice-enhance.engine`; `--key nodes.voice-enhance` is only valid when the preset sets that key, and fails with `CR-E1101` otherwise. Read the playbook's sound rules: bed genre, effect palette and whether voice cleaning is on.
   - Done when you can name the bed path and section, every SFX cue, the voice clean choice, the master values and the playbook's taste rules.

2. Start from the picture and the voice.
   - The picture must work muted. Default to voice only and add an effect only when it belongs to something on screen (diegetic); avoid added thumps. Cursor moves, hard cuts and the hook get nothing (2026-10-23, 2026-11-03).
   - A bed must be a sound the room on screen really makes; when the on-screen action mutes the room (earbuds in, door closed), keep the bed muffled, never silent (2026-11-03). Specific bed and effect choices are format playbook taste.
   - Done when every cue names the picture event it belongs to, the hook needs no sound, and the picture still reads with sound off.

3. Choose the music bed against the beat grid.
   - Pick from the workspace's licensed library and identify the track (title, artist, URL, licence) in `asset_sources`. Tags or an audio summary cannot choose music: give the person 3 or 4 measured candidate sections with their beat grid and let their ear choose (2026-11-16). A reference is for the feel only; keep real contrast (2026-11-15).
   - `sound.bed.section: [from, to]` names source seconds that start on a strong section at a bar downbeat. The music node fits a robust beat grid (never a tempo guess), picks bar one from kick and snare strength, and loops whole bars with beat-aligned crossfades. Keep the section whole-bar-long, stretch the bed under about 1 percent so a turn still falls on a phrase downbeat, and play it muffled under cold shots and open on the turn (2026-11-04, 2026-11-18). No beat grid is `CR-E2121`; no whole bar or a section or crossfade past the file end is `CR-E2122`; undecodable audio is `CR-E2123`.
   - Start on the loudest sustained 4 s section snapped to a downbeat, fade in about 0.3 s and fade out about 3 s at the end, and loop only on bar boundaries (undated EP3). Keep the bed about 13 LU under the voice (`sound.bed.under_voice_lu: 13`; 20 dB was inaudible and 10 dB slightly too loud), high-pass at 40 Hz (`sound.bed.highpass_hz`), with voice-band dips. Plan a bed dip 0.2 to 1 s before the biggest visual change and let the gap read: a ding at +2 dB filled it where -3 dB let it land (2026-11-16).
   - A pre-drop low-pass sweep starts around 550 Hz, not 220 Hz, which is inaudible on a phone (2026-11-04). Judge a bass lift against the mids after the -14 LUFS master, use an RBJ low shelf and measure bands per section; changes under about 2 dB are inaudible (2026-11-04). Bed fades, EQ bands, dips and muffling have no schema key today; report a gap with `cutwright report missing` instead of inventing one.
   - Done when the section's grid and bar one are verified, the bed is audible on a phone and under the voice, and the person's pick is recorded.

4. Source SFX with a licence and a credit.
   - Search Openverse with `cutwright sound search "<query>" --licence cc0,by --json`; fetch an id with `cutwright sound fetch <id> --licence cc0,by --json`, adding `--from <saved-search.json>` when the record endpoint is down. Kept licences default to CC0 and CC BY; only those or own work pass by default. Failures: `CR-E2130` request failed, `CR-E2131` licence not allowed, `CR-E2132` recording not found.
   - A fetch lands the file in workspace `sound/sfx/`, appends one line to `sound/sfx/credits.txt` and returns a source record; copy that record into `asset_sources` in `edit.yaml` (`path`, `kind` `sfx` or `music`, `url`, `author`, `licence`, `credit`). The sourcing order is Openverse, real recordings, then made in code or earshot; the MOSS audio listener is gone (2026-10-27). Non-commercial foley weights are banned (C6); report a missing recording with `cutwright report missing "<text>" --edit <edit>`.
   - Every non-footage asset needs a complete source record (`CR-E7006`) with an allowed licence (`CR-E7007`); the final `credits.txt` is built from those records. The `sfx` node resolves sounds by stem in `sound/sfx/` and refuses a sound that is missing, ambiguous, outside the library or not in the credits file (`CR-E3003`).
   - Done when every used sound exists once in the library, carries a source record and credit line, and `cutwright lint` is clean.

5. Place SFX on frames.
   - `sound.sfx` is an explicit list; each cue has `at`, `sound` and `gain_db`. The anchor is one of `word` plus `segment` (and optional `occurrence`), `segment` (and optional `segmentEnd`), `frame`, `seconds` or `marker`.
   - Anchor the cue on the frame the sound should reach the ear, normally one frame after the picture event and never before it. The sfx node measures each sample's peak and places that peak on the anchor, so do not subtract the peak yourself; read the sample's peak time and sub share before cueing (2026-10-31). Verify the effect sample peak and mixer delay on the mixed track, and keep source peak versus mixed-track onset distinct in QA (2026-11-06).
   - Use few effects: about five designed effects per 10 s at most; diegetic effects at least 14 dB under the voice, and nothing on the hook (undated EP3). Keep the energy in the phone band, 200 Hz to 6 kHz, so a whoosh is not inaudible on a phone (2026-10-31). Keep a quiet effect quiet: never lift a phone mic or quiet keys into the limiter to make them audible (2026-11-03).
   - Done when every cue anchors to a real picture event, its peak lands on the anchor frame, and the phone-band check passes.

6. Check voice and the loudness master.
   - `sound.voice.clean` names the voice cleaner (base `deepfilternet`). Clean camera audio goes in as it is unless noise is a real problem: measure the floor first and use plain EQ and compression for presence; an enhancer made the voice robotic (2026-11-27). Set `sound.voice.clean: none` in the preset when the playbook wants raw audio. Enhancement is opt-in with `nodes.voice-enhance.engine: mossformer2`, never a default.
   - Loudness is set only on the final mix. Preset `sound.master` defaults to -14 LUFS integrated, -1.5 dBTP true peak and limiter 0.89; loudnorm runs in linear mode and the node re-measures the finished file. With many SFX cues a low limiter ceiling (0.84) left the mix at -14.30 LUFS, so raise the ceiling as cue count grows and check true peak after every change (2026-10-21). Keep the master at the preset loudness; never lift a phone mic +20 dB into the limiter (2026-11-03). Leave headroom before AAC so the final stays under -1 dBTP: a WAV about -2.2 dBTP kept the encoded file under the ceiling, while the preset `true_peak` is -1.5 dBTP (undated EP3).
   - Run `cutwright lint <edit> --json`, `cutwright run <edit> --json` (or a smaller `--until` or `--from` step), `cutwright check <edit> --json` and `cutwright qa <edit> --json`. Fix `CR-E7603` or `CR-E7005` at the mix or master, not by loosening the target. Read the finding, `docs/findings/<code>.md`, or `cutwright-debug`.
   - Done when lint, check and QA report no sound findings, the finished loudness is within the preset tolerance and true peak, and the mix plays cleanly on a phone.

7. On a server, change sound through the action registry.
   - Change only the station's allowed files (`edit.yaml`) through `cutwright-actions`; a person approves every station and an agent never approves.
   - Done when the action result names the new version and changed range, and no station was approved by an agent.

## Reference

- **Keys.** Edit: `sound.bed.path` and `sound.bed.section` (source seconds); `sound.sfx[].at`, `sound`, `gain_db`; `asset_sources[]` record fields. Preset: `sound.voice.clean`; `sound.bed.under_voice_lu` (13), `sound.bed.highpass_hz` (40); `sound.master.lufs` (-14), `true_peak` (-1.5), `limiter` (0.89); `nodes.voice-enhance.engine` (opt-in).
- **Findings.** `CR-E2121` no beat grid, `CR-E2122` no whole bar, `CR-E2123` music decode or render; `CR-E2130` to `CR-E2132` Openverse request, licence, not found; `CR-E3002` and `CR-E3003` media, sfx library, anchor or credit, `CR-E3101` frame count, `CR-E4303` file write; `CR-E7005` export QA loudness, `CR-E7006` missing source record, `CR-E7007` licence not allowed; `CR-E7603` loudness pre-check; `CR-E1101` to `CR-E1104` schema key or value. `CR-E9114` means ffmpeg is missing: run `cutwright doctor --json`.

## Never

- Add an effect with no visible cause, a thump, wrong crickets or a fan hum the room does not make; fill a pause with added sound; sound the hook.
- Choose music from tags or an audio summary instead of the person's ear; use non-commercial weights or an unlicensed recording.
- Fabricate a source record, credit line or licence; copy a credit from memory instead of the source page.
- Invent schema keys for bed EQ, dips, fades or muffling; report the missing capability.
- Lift a quiet mic or effect past the limiter; change the preset loudness to pass a finding.
- Print a secret value; refer to secrets by name and location only.

## Next

- Read `../cutwright-review/SKILL.md` after the mix for stills, playback tests and final QA.
- Read `../cutwright-debug/SKILL.md` when a command fails or a finding is unclear.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-edit-reel/SKILL.md` for the full editing flow; `../cutwright-spec/SKILL.md` and `../cutwright-presets/SKILL.md` for the keys.
- `../cutwright-grade/SKILL.md` for colour and finishing, `../cutwright-graphics/SKILL.md` for block sounds, and `cutwright-actions` for server changes.
