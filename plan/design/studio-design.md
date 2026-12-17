# Cutwright app design spec (P10.00)

The design system and page layouts for the Cutwright app: the one web app every operator, project, format and station uses (`factory.md` sections 2 to 4c, decisions D-16, D-29, D-32, D-33, D-36, D-39, D-42). This file plus the static mock in `mock/` are the contract the P10 tasks build against. Sina reviews the built app in P10.13; there is no approval gate on this spec (D-39).

- **Spec:** this file, `plan/design/studio-design.md`.
- **Mock:** `plan/design/mock/` (`index.html`, `tokens.css`, `styles.css`, `app.js`), static files with no build step. Open `mock/index.html` in a browser.
- **Coverage check:** `node plan/design/mock/check-mock.mjs` fails if a page, a theme token, a breakpoint or a translation key is missing in either language.

A note on the filename: it is the name P10.00 prescribes. The contents are the generic Cutwright default theme (constitution C17). Nothing in the spec, the mock or the token names names a person, a company, a creator or a host. Studio, the company instance, later supplies its own theme values and logo only (section 2); it does not fork the layout.

## 1. Principles

1. **One pipeline, one app (C2).** Every creator and format uses the same pages, the same station frame and the same actions. Differences live in presets, playbooks and themes, never in a second layout.
2. **Approving stays cheap (C13).** Approve is one click with no confirmation dialog, except at final (P10.09). Requesting changes is a note on a range, a frame, a caption line, a take or the whole station, in Persian or English. A person never edits a file or names a technical setting.
3. **Keyboard first for review.** Every station action has a shortcut (section 12), the command box is one chord away on every page (section 6), and focus is always visible (section 9).
4. **Live without refresh (factory section 3.3, F-105).** Progress, presence, queue position and new drafts arrive over the event stream. No page polls by hand and no page needs a reload to be current.
5. **Fail kindly (C4).** Errors show the finding message and its hint, never a stack trace. Every data view has loading, empty, error with retry, partial and success states (section 7).
6. **Fast enough to scrub (section 13).** First load under 1.5 s on a local network, station switch under 150 ms, scrubbing at the proxy frame rate. Budgets are part of the design, not polish added later.
7. **Two languages, both directions (C8).** English and Persian are shipped together. Every string comes from a message catalogue, direction follows the language, and Persian typography rules (section 3) apply in every caption and card path.

## 2. The token contract

Components use semantic tokens only. Raw colour, radius, shadow, z-index and motion values never appear in component code; when a token is missing, it is added to `mock/tokens.css` (later, the app token file P10.01 creates from it) under the contract name. The mock file is the normative value list for the neutral default theme.

### 2.1 Colour tokens (theme may override)

Text pairs meet WCAG AA: 4.5:1 or better for normal text. Focus rings and active control boundaries (inputs and the dropzone) meet 3:1, in both themes.

| Token | Light (default) | Dark | Use |
|---|---|---|---|
| `--color-bg` | `#f7f8fa` | `#121419` | page background |
| `--color-surface` | `#ffffff` | `#1b1f27` | cards, panels, sidebar |
| `--color-surface-raised` | `#ffffff` | `#232833` | menus, toasts, dialogs |
| `--color-surface-sunken` | `#edf0f3` | `#262b36` | tracks, note bodies, hover wells |
| `--color-text` | `#171a20` | `#eef1f6` | primary text |
| `--color-text-muted` | `#525c6b` | `#aeb8c6` | secondary text |
| `--color-text-faint` | `#636c7a` | `#8d97a8` | timestamps, hints (never essential text) |
| `--color-border` | `#d5dbe4` | `#363e4f` | dividers, field borders |
| `--color-border-strong` | `#717b8a` | `#6b7789` | dropzones, active control borders, strong dividers |
| `--color-accent` | `#2456c8` | `#7ea7f7` | primary action, links, current step |
| `--color-accent-hover` | `#1c46a6` | `#9db9ff` | primary hover |
| `--color-accent-soft` | `#e3ebfd` | `#24365e` | selected rows, info wells |
| `--color-on-accent` | `#ffffff` | `#101216` | text on accent fills |
| `--color-success` | `#14663d` | `#6fd598` | approved, done, pass |
| `--color-success-soft` | `#e0f2e7` | `#1d3a2a` | success wells |
| `--color-warning` | `#7a4d00` | `#f0bc4e` | waiting, changed ranges, host pressure |
| `--color-warning-soft` | `#fdf0d5` | `#3d2f12` | warning wells |
| `--color-danger` | `#b3261e` | `#ff9d94` | failed, destructive act, regressed |
| `--color-danger-soft` | `#fde8e6` | `#451f1c` | danger wells |
| `--color-info` | `#2456c8` | `#8fb0f5` | ready, running, informational |
| `--color-info-soft` | `#e3ebfd` | `#24365e` | info wells |
| `--color-focus` | `#2456c8` | `#9db9ff` | focus ring; always paired with a 2px outline and offset |
| `--color-player-bg` | `#101216` | `#0a0b0e` | video surface in both themes |
| `--color-player-text` | `#f2f4f7` | `#f2f4f7` | player chrome text |
| `--color-player-overlay` | `rgb(255 255 255 / 0.14)` | `rgb(255 255 255 / 0.14)` | player bar divider over video |
| `--color-player-overlay-soft` | `rgb(255 255 255 / 0.1)` | `rgb(255 255 255 / 0.1)` | player control fill over video |
| `--color-player-overlay-strong` | `rgb(255 255 255 / 0.2)` | `rgb(255 255 255 / 0.2)` | player control border and hover over video |
| `--color-scrim` | `rgb(16 18 22 / 0.5)` | `rgb(16 18 22 / 0.5)` | dialog backdrop scrim |
| `--color-mark` | `#e8b34b` | `#f0bc4e` | note marks on the timeline |
| `--color-mark-changed` | `#b3261e` | `#ff9d94` | marks on invalidated ranges |

State chips map one to one: queued and waiting use warning soft, running uses info soft, awaiting approval uses info soft, approved and done use success soft, failed and regressed use danger soft, cancelled uses neutral sunken. Colour is never the only signal: every chip also carries text.

### 2.2 Type tokens (fixed sizes, theme may override families)

Type sizes are structural and fixed by this spec; a theme may override the font families and the logo, not the scale. Sizes use `rem` so browser zoom and OS text size work.

| Token | Size | Leading (Latin) | Use |
|---|---|---|---|
| `--text-xs` | 0.75rem | 1.55 | hints, chips, timestamps; never below this |
| `--text-sm` | 0.875rem | 1.55 | secondary text, buttons, table meta |
| `--text-base` | 1rem | 1.55 | body text, fields |
| `--text-lg` | 1.125rem | 1.55 | card titles, read sheet support text |
| `--text-xl` | 1.375rem | 1.3 | section titles on sparse pages |
| `--text-2xl` | 1.75rem | 1.3 | page titles, read sheet lines, metric values |

Latin stack: the system stack (`system-ui`, `-apple-system`, `Segoe UI`, Roboto, `Helvetica Neue`, Arial, sans-serif). No font download for Latin text; that is what the first-load budget in section 13 assumes. Persian stack: Vazirmatn first (already pinned for the engine in `scripts/fonts.json`, OFL-1.1, fetched by `setup.sh`), then the system stack. The app serves the instance theme fonts itself; it never hotlinks a font CDN (C15: no third party gets the instance traffic).

Persian leading is taller: `--leading-tight` 1.45, `--leading-normal` 1.8 and `--leading-relaxed` 2 under `[lang="fa"]`, because Vazirmatn ascenders collide at Latin leading. Weights: 400 regular, 500 medium, 600 semibold, 700 bold. Persian has no case: never uppercase or letter-space Persian text.

### 2.3 Spacing, radius, shadow, z-index, motion (fixed)

- Spacing on a 4px scale: `--space-1` 0.25rem through `--space-12` 3rem (steps 1, 2, 3, 4, 5, 6, 8, 10, 12).
- Radius: `--radius-sm` 6px, `--radius-md` 10px, `--radius-lg` 14px, `--radius-pill` for chips and progress tracks.
- Shadow: `--shadow-sm` cards on the page, `--shadow-md` raised panels and the player, `--shadow-lg` dialogs. Dark values are deeper blacks.
- Z-index scale: `--z-sticky` 30 (top bar), `--z-nav` 40, `--z-menu` 60, `--z-dialog` 80, `--z-toast` 90. Nothing sits between steps.
- Controls: `--control-h` 2.25rem (36px) on pointer layouts; `--touch-target` 2.75rem (44px) minimum on touch layouts (section 4).
- Motion: `--motion-fast` 120ms (hover, press), `--motion-base` 200ms (page and panel changes, progress fill), `--motion-slow` 320ms (dialog entry). One easing, `--ease-standard: cubic-bezier(0.2, 0, 0, 1)`. Components animate `transform` and `opacity` only; progress fills scale with `transform`, never `width`, so a 2 Hz event stream stays cheap. Under `prefers-reduced-motion: reduce` every duration token collapses to 1ms, smooth scrolling is off, and sliding or pulsing animations stop; state changes still happen, they just arrive without travel.

### 2.4 What a theme may override

| May override (instance theme, P10.01) | Fixed by this spec |
|---|---|
| All `--color-*` values above | Type sizes, weights and leading rules |
| `--font-sans` and `--font-mono` families, and the font files served | Spacing, radius, shadow, z-index scales |
| Logo and brand mark | Motion durations and easing |
| `data-theme` default (light, dark, or system) and the instance default language | Layout, breakpoints, component behaviour, keyboard map |

A test theme must restyle the whole app with token values and a logo and no code changes (P10.01 Done when). Dark mode is a token set selected by `data-theme` on the root element, from the user choice, falling back to the instance default, falling back to the OS `prefers-color-scheme`. The mock ships both sets; the theme toggle in the mock demonstrates the switch.

## 3. Language, direction and Persian rules

- **Catalogues, not literals.** Every user-visible string in the real app comes from the `en` and `fa` message catalogues (P10.01). A CI check fails on a key missing in either language. The mock demonstrates the contract: every string in `mock/index.html` carries a `data-i18n` key, `mock/app.js` holds both catalogues, and `check-mock.mjs` fails if a key is missing in either. Key namespaces: `nav.*` shell navigation, `station.*` station frame actions, `progress.*` progress and queue, `note.*` notes and topics, `state.*` station and job states, `error.*` error and empty-state copy. P10.01 owns the full catalogue files; this spec owns the rule and the namespaces.
- **Direction follows language.** `fa` sets `dir="rtl"` and Persian leading tokens; `en` sets `dir="ltr"`. Layout uses logical properties only (`margin-inline-start`, `inset-inline-start`, `border-inline-end`, `text-align: start`): the same stylesheet serves both directions. Direction-implying icons (back, forward, timeline playhead) flip with direction except where section 8 says time stays left to right.
- **Digits and dates.** Display numbers go through `Intl.NumberFormat` for the UI language (Persian digits ۰ to ۹ in `fa`, tabular numbers in tables and readouts). Dates go through `Intl.DateTimeFormat` (Jalali display in `fa`, stored Gregorian). Input fields accept Persian and Arabic-Indic digits and normalise them before validating. Frame numbers, timecode, ids, hashes, file names, emails and URLs are Latin islands: `dir="ltr"` with `unicode-bidi: isolate`, in both languages, so a frame readout never mirrors.
- **Persian copy rules (C8, `persian-writing` skill).** Formal voice with شما and plural imperatives; standard labels (ذخیره تغییرات for save, تلاش مجدد for retry, انصراف for cancel, حذف named with its object for delete); ZWNJ in می‌ and نمی‌ words, plural هاها and compounds; Persian punctuation (، ؛ ؟). No em dash or en dash in any user-visible text, caption text included; write ranges with words (4 to 8) or frames.
- **Timeline exception.** The timeline itself is a `dir="ltr"` island in both languages: time flows left to right and frame numbers increase to the right, so a Persian approver and an English approver read the same cut at the same place. Note text inside the timeline panels still follows the UI direction.

## 4. Layout and breakpoints

Three layout bands. The breakpoints are the same in the mock CSS and in this spec; `check-mock.mjs` pins the two boundary values.

| Band | Width | Layout |
|---|---|---|
| Desktop | above 1099px | Sidebar navigation (15.5rem) beside the content column. Station pages: work column plus a 21rem rail (notes, findings, actions) to the inline-end side. |
| Claude Code browser pane | 720px to 1099px | The pane beside the chat in the Claude Code app. Sidebar collapses to an icon rail (full labels visually hidden so every destination keeps its accessible name, short glyphs shown, badges kept, sidebar foot and sign-in link kept visible). Station rail stacks under the work: video first, then notes and actions, because at pane width the approver watches before reading. Tests run at 800px and 1024px (P10.12 adds the pane-width Playwright project; if the pane's exact width differs, the band still covers it). |
| Phone | up to 719px | Navigation becomes a horizontal scrollable row of short text links with the brand; the sign-in link stays in the same row. Content is one column, station rail stacks below the player, and every control is at least 44px tall. The read sheet is phone-first (P10.05). (The mock has no icon font; the real app may use icons here provided every destination keeps an accessible name.) |

Rules for all bands: content max width 90rem, centred, with page padding from `--space-6` (desktop and pane) and `--space-4` (phone). The top bar (command box, connection state, theme and language switches) is sticky in every band. No horizontal scrolling except inside the stills strip and the timeline, which scroll intentionally. Pinch zoom stays enabled; nothing sets `maximum-scale` or `user-scalable: no`. Text never goes below `--text-xs`; at 200 percent browser zoom every page still works in the pane band.

## 5. Page inventory

Every page phase P10 builds, with its owning task, its mock route and its one primary action. The dashboard, proposals and issues pages are in the app by `factory.md` section 2 (the app holds the dashboard, issues and proposals); P10 builds them inside the tasks named here. `check-mock.mjs` fails if any row below loses its mock page.

| Mock page | Route | Task | Primary action |
|---|---|---|---|
| `sign-in` | `#/sign-in` | P10.01 | Sign in; error shows message and hint, never detail |
| `inbox` | `#/inbox` | P10.02 | Open the next station waiting for this person |
| `projects` | `#/projects` | P10.02 | Open a project; owners create projects (agent action, section 6) |
| `project` | `#/project` | P10.02 | Open an edit; owners edit members, priority, deadline |
| `edit` | `#/edit` | P10.02 | Jump to the current station from the station strip |
| `upload` | `#/upload` | P10.02 | Create an edit and upload footage (resumable, pusheable from a phone) |
| `script` | `#/script` | P10.05 | Approve the script, or fix a line directly |
| `takes` | `#/takes` | P10.06 | Change a take directly (the agent pick and its reason stay visible) |
| `rough-cut` | `#/rough-cut` | P10.08a, P10.04 | Nudge a cut by frames, or note a range |
| `look` | `#/look` | P10.08b, P10.04 | Note a frame range against the before and after stills |
| `captions` | `#/captions` | P10.07 | Fix caption text inline; only the changed range re-renders |
| `graphics-sound` | `#/graphics-sound` | P10.08c | Toggle a layer, mute or solo a lane, drop a cue |
| `final` | `#/final` | P10.09 | Approve final (the one confirmation, section 7) |
| `queue` | `#/queue` | P10.11 | Cancel a job, or pause a project (owners) |
| `creators` | `#/creators` | P10.14 | Open a creator's formats |
| `formats` | `#/formats` | P10.14 | Edit a version, view its diff, or undo it |
| `dashboard` | `#/dashboard` | P10.01 shell metrics surface | Read the owner measures (factory section 10) |
| `proposals` | `#/proposals` | factory section 6 surface | Decide a proposal (owner only) |
| `issues` | `#/issues` | factory section 7 surface | Give an issue its verdict |

The progress component is not a page: it appears on the edit page (whole-line bar), in every station rail (per-layer bars), on queue rows and on upload rows (section 7). The station frame is not a page either: it is the shared chrome of the seven station pages (section 8).

## 6. App shell

The shell is mounted once and never remounts on navigation (section 13, station switch budget). It holds:

- **Brand and navigation.** Sidebar on desktop, icon rail at pane width, horizontal row on phone. Destinations: inbox, projects, queue, creators, formats, dashboard, proposals, issues. The inbox badge counts stations waiting for the signed-in person. Sign-in and sign-out live in the sidebar foot; on phone the foot joins the navigation row (section 4) so the way back to `sign-in` is never hidden. Signing out lands on `sign-in`.
- **Command box.** Present on every page, top centre, `Ctrl K` to focus. The user types in Persian or English in the current page context (factory section 4b); the server returns proposed actions through `POST /api/command`, the app shows them before anything destructive or publishing runs, and the user confirms. Example shapes: move this reel before that one and make it urgent; write the read sheet for tomorrow from this brief. The box is an enhancement: every action it offers also exists as a button, so nothing is reachable only by typing.
- **Connection state.** A live dot plus label (Live, or a plain offline sentence). When the event stream drops, the shell keeps the last known state, marks it stale in words, and reconnects with `Last-Event-ID` resume (P10.01). Pages never spin forever: stale data carries its age.
- **Theme and language switches.** Theme: light, dark, system. Language and direction follow the user, defaulting to the instance default (which may be Persian). Both choices persist per account in the real app; the mock keeps them in memory only.
- **Notifications.** A station waiting for a person, a deadline at risk, a failed job and an agent budget pause notify in the app (factory section 4a): a badge on the destination plus a toast with a link to the page. Toasts are polite (`aria-live="polite"`), auto-dismiss in 4s in the mock, and never steal focus.

Agent actions behind buttons (factory section 4b): small exact actions (approve, pick a take, fix a word, nudge a cut, move a priority) are direct API calls at once. Everything else (new project, new format, make three versions, fix what the judge flagged, import last week's shoots) opens a short form or nothing, then runs as an agent job whose plan, progress and undo are shown in place. The app distinguishes the two by behaviour, not by a separate screen: direct actions answer immediately, agent actions show a progress bar and a result with undo per version written.

## 7. Components

One recipe per role. Every interactive element has hover, focus-visible (2px `--color-focus` outline with offset), active and disabled states; every data view has loading (skeleton, not a spinner alone), empty (one sentence plus the next action as a button), error (human message, hint, retry button), partial (the rows that loaded, with a stale note) and success states.

- **Buttons.** Primary (approve, create, confirm situations), quiet (secondary actions, bordered surface), ghost (low emphasis inline), danger (the destructive act named on the button, never a bare confirm word), small (row actions). Approve at a station is primary and one click. Disabled buttons keep their label and explain why in the hint beside them when the reason is not obvious.
- **Chips.** Station states, job states, priorities (urgent, high, normal, low) and verdicts. Chip colour follows section 2.1; text always carries the meaning.
- **Progress.** One component, three forms, driven by the frozen progress event (`architecture.md` section 12: job, edit, optional station, node, stage, done, total, unit in frames, seconds, bytes or steps, rate, ETA, layer):
  - Determinate: track and fill scaled by `transform`, `role="progressbar"` with `aria-valuemin`, `aria-valuemax` and `aria-valuenow`, a visible label of the form done of total plus ETA where the event carries one.
  - Indeterminate (no known end, such as a model loading): sliding fill, label shows stage and elapsed time; no percentage is invented.
  - Terminal states: done uses success colour, failed uses danger, cancelled returns to neutral with its label. At most 4 updates per second reach a browser (factory section 3.3); the component coalesces and never animates width.
  Placements: per-layer bars in the station rail (base, matte ranges, captions, each graphics layer, composite, mix, encode, QA) so a slow layer is visible; a bar on the drafting station of the station strip; a whole-line bar on the edit page and edit cards; upload bars per file with speed and resume state; queue rows with position and ETA.
- **Player.** Proxy (720p) at stations 2 to 6, full resolution at final (P10.04). Frame-accurate: frame numbers come from the edit rate, never float seconds internally; the readout shows frame of total in a Latin island plus the time as a secondary reading. Play and pause, step one frame back and forward, and range playback. Scrubbing seeks by frame through Range requests against the proxy; the playhead moves by `transform` only. Safe-zone guides and layer toggles are overlays the user switches, drawn over the video, never baked into the mock.
- **Timeline.** Lanes for video segments and shots, captions, and cues; note marks pinned to frames; a selected range shown as frames (and seconds as a secondary reading). Clicking a mark seeks and opens its note. Invalidated ranges (factory F-123) are filled danger-soft with a mark, so a changed range after a later-station edit is visible at a glance while unchanged stations stay approved. The timeline is the section 3 LTR island.
- **Station strip.** The seven stations in order, each a link with its state chip where it fits: approved, current, queued. On the edit page it is the jump-to-station control; on station pages it is the same strip with the current step marked. Cards on inbox rows reuse the state words, not a second component.
- **Notes panel.** In the station rail: list ordered by time, each note with scope (range with frames, frame, caption line, take, whole station), author, topic (`cut`, `look`, `captions`, `graphics`, `sound`, `other`), text and resolved state. A new note starts from the selected range or the current frame. Resolve state is shown, never hidden: resolved notes stay visible and dimmed until the revision that answers them is approved.
- **Findings and judge panel.** In the rail under notes: each finding names its code, its frame or range and its hint, and links to that frame; each judge problem links to its range the same way. A draft that failed twice is shown with these marked, never hidden (factory section 3.2).
- **Hold and presence.** One person holds a station at a time (soft lock, 10 minutes idle expiry, visible takeover notice, factory section 4a). The station head shows who holds it in words (Sara is reviewing captions): the sentence survives translation as a catalogue string with a name slot. Take over and release are quiet buttons; takeover always shows the notice that the previous hold expired or was released.
- **Forms.** Labelled fields always (visible label, or `aria-label` where the label would duplicate the command box). Errors link with `aria-describedby` and `aria-invalid`, and the error text says the fix. Persian rules are checked as you type in script and caption fields (P10.05, C8): a banned dash or a thousands separator inside a Persian number is a finding at the field, not a failed submit.
- **Lists and tables.** Inbox rows (priority chip, title, project, station, review-time estimate, waiting state, open button), queue rows (job, project, priority, position, bar, ETA, cancel), issues rows (fingerprint short form, count, affected edits, verdict buttons), versions rows (version, reason, author, diff and undo). Long lists virtualise past 100 rows (section 13); numbers use tabular figures.
- **Dialogs.** Only two confirmations exist in the app: approving final (this marks the edit done and writes its final version) and naming a destructive act (delete with its object named, cancel beside it). Every dialog is `role="dialog"` with `aria-modal`, a labelled title, Escape to close, focus trapped inside and focus returned to the opener. No `alert()` or `confirm()` anywhere. Approve, request changes and redo never open a dialog: approve is immediate, request changes is the note form, redo takes its one-line reason in the rail field.
- **Empty states.** One sentence in the standard shape (still no X in Y) plus the next action as a button. The inbox empty state offers New edit; the issues empty state offers clearing the filter. The mock shows the issues empty state as its example.
- **Upload widget.** Dropzone (dashed strong border, words plus a choose-files button), per-file rows with name (Latin island), progress bar, speed while running, resume state while paused, and pause or resume buttons. Disk preflight failure is an error state on the widget with the hint, before any byte moves.

## 8. The station frame and the seven stations

Every station page shares one frame (P10.03): station strip, station head (state chip, round count, hold and presence sentence, take-over and release), player and timeline (except script, which has no video until intake), the station work area, and the rail (progress, notes, findings and judge, actions: Approve primary, Request changes, Redo with a reason field). Changed ranges from an invalidation are highlighted on the timeline and in the work area. The current round count is always visible in the head.

1. **Script (P10.05).** Numbered lines in an editor (direct text edits are direct changes). Below: the read sheet, one line per screen at `--text-2xl`, phone first, Space or swipe to advance, works offline once loaded. After intake, the transcript sits beside the script with mismatched words marked (deleted word in danger, inserted word in success soft). Persian rules checked as you type. Layout note: before intake the player column holds the script and read sheet; after intake the transcript takes the second half of the work column.
2. **Takes (P10.06).** One group per line: candidate takes as clips in a grid, the agent pick marked with its reason (script match, delivery, picture, mistakes). Clicking another take is a direct change and re-plans the cut; the picks page behaviour from `packages/takes` ports into this frame, and the standalone page stays for CLI mode.
3. **Rough cut (P10.08a, P10.04).** Proxy player and timeline of segments and shots; a cuts list with nudge-by-frames controls; layer toggles and safe-zone guides on the player. Selecting 4.0 to 8.0 s stores frames 96 to 192 at 24 fps and shows both readings.
4. **Look (P10.08b).** Stills at every cut before and after the grade (before and after pairs stay adjacent in the strip), the proxy playing the graded draft, preset look picker limited to the preset looks, and notes pinned to frames.
5. **Captions (P10.07).** Caption list beside the player: frame ranges in a Latin island, text (Persian lines render RTL with bidi isolation; mechanical Latin runs stay as one LTR run), inline edits as direct changes, chunk split and merge per row, style picker limited to the preset styles. A changed caption row is highlighted; fixing one word re-renders only that range and the job log line in the rail says the range.
6. **Graphics and sound (P10.08c).** Cue list with per-cue layer toggles, music and SFX lanes on the timeline, mute and solo per lane, drop-a-cue as a quiet button beside the cue (never a hidden swipe-only action on phone). Loudness readings are Latin islands.
7. **Final (P10.09).** Full-resolution player with frame stepping, stills strip at cuts, export QA, cue QA and judge results each linking to its frames, the cover, and Approve final behind the one confirmation. A note written at final names the station it reopens; the note form at final asks which station, in words (captions, look), never a code.

## 9. Accessibility

- Focus: every interactive element shows the 2px `--color-focus` outline with offset on `:focus-visible`, in both themes and both directions.
- Labels: every input has a visible label or `aria-label`; errors use `aria-describedby` and `aria-invalid`; progress uses the `progressbar` role with live values; the toast region is `aria-live="polite"` and the connection state is a status the user can find, not colour alone.
- Contrast: body text pairs at 4.5:1 or better in both themes (section 2.1); `--color-text-faint` is decoration and timestamps only, never essential text.
- Targets: 36px controls on pointer layouts, at least 44px on touch layouts (phone band, and coarse pointers at any width).
- Motion: `prefers-reduced-motion` collapses durations and stops sliding and pulsing (section 2.3). Progress still updates; it arrives without travel.
- Zoom: `rem` type, no disabled pinch zoom, no fixed pixel heights on text containers; every page works at 200 percent zoom in the pane band.
- Keyboard-only approval is a P10.10 gate: the full journey from inbox to final approval must be completable without a pointer, including opening a note on a selected range (section 12).

## 10. Inbox, projects, edits and uploads

- **Inbox ordering (factory section 4a):** priority first, then deadline, then waiting time, across all projects for the signed-in person, each row with a review-time estimate and its waiting or ready state. Urgent work is never below the fold behind a scroll of normal work on desktop; on phone the same order holds with the first row fully visible.
- **Projects.** List rows carry priority, edit count and deadline. The detail page carries members with roles (owner, approver, operator, viewer), the edits, priority and deadline editing (owner only, direct changes), and the daily slot limit with its visible reason when reached. Operators upload, note and make direct changes; they cannot approve (role matrix, P10.01 to P10.03).
- **Edit page.** Title, format, project and deadline; the station strip; whole-line progress; queue position and ETA for the waiting station; versions entry. This page is where a person lands from a notification.
- **Upload.** Section 7 widget. Resumable from phone and desktop (tus under the API, `architecture.md` section 12): an interrupted upload keeps its resume state and continues from the received byte count, shown on its row. Intake (proxy, transcribe, align) starts from the uploaded edit with no further action.

## 11. Queue, creators, formats, dashboard, proposals, issues

- **Queue page (P10.11).** Pools in order heavy, render, light, agent, each with its job rows: project, priority, position, determinate or indeterminate bar, ETA, and cancel for owners and operators on their projects. A pressure banner (warning chip plus sentence) shows when host pressure pauses heavy and background claims (factory section 4a); running jobs continue and the banner says so. Background work is labelled, so learning passes never look like station work. Upload bars reuse the progress component with bytes and speed.
- **Creators (P10.14).** One card per creator: display name, handle (Latin island), format count, open-formats action. The profile text lives on the page for owners; nothing here assumes a person (C17).
- **Formats (P10.14).** Format head (kind, creator), preset summary, playbook lines, rubric, station list, golden set entry, then the version history newest first: version, author, reason, view-diff, undo. Undo writes a new version restoring earlier values; history is never rewritten. Owners edit by hand or ask the agent (agent action, section 6); every save is a version with a reason.
- **Dashboard (factory section 10).** Metric cards, one number each in tabular figures: approver minutes per edit (lower is better, said in words under the title), first-pass approval rate per station and format, revision rounds per station, reels per week and upload-to-final time, open issues and regressions, failed runs per 100 runs, judge agreement, agent usage cost per reel per account. No card invents a number the API does not carry; a missing metric shows its empty state.
- **Proposals (factory section 6).** One card per proposal: kind, the change in words or diff, evidence (feedback event ids, counted in words), replay numbers (baseline against candidate: cut points frames off, caption edit distance, take agreement, judge preference), then owner actions approve, reject with a reason, or ask for a change. A proposal without evidence or replay numbers is not decidable and the page says why.
- **Issues (factory section 7).** Rows grouped by fingerprint (short form, Latin island): title, state chip (open, fix, wontfix, duplicate, needs-info, fixed, regressed), count, first and last seen, affected edits, and verdict buttons for owners. Regressed issues sort first. The empty filter state is the section 7 example in the mock.

## 12. Keyboard map

Shortcuts apply when no field has focus, except Escape and Ctrl K, which always work. Typing a letter in an input never triggers a station action.

| Key | Action | Where |
|---|---|---|
| Ctrl K (Cmd K on macOS keyboards) | Focus the command box | Everywhere |
| Escape | Close dialog or menu, return focus to opener | Dialogs, menus |
| Space | Play or pause | Player focused only; everywhere else it activates the focused control |
| `[` and `]` | Step one frame back and forward | Player and timeline |
| ArrowLeft and ArrowRight | Step one frame (hold to scrub) | Player focused |
| I and O | Set range start and end at the playhead | Timeline focused |
| N | New note on the selected range or current frame | Stations |
| A | Approve station | Station frame, not in a field; never at final |
| Ctrl Enter | Approve final (opens the confirmation) | Final station |
| R | Request changes (focuses the note field) | Stations |
| 1 to 7 with Alt | Jump to station 1 to 7 | Edit page and stations |
| G then I, Q, P | Go to inbox, queue, projects | Everywhere, not in a field |

The two-key G sequences follow the fast-mail pattern approvers already know; a single G does nothing, so no shortcut fires by accident while reading. Every shortcut is listed in the help dialog (?) on the command box, and buttons keep visible labels: shortcuts accelerate, they never gate.

## 13. Performance budgets

Budgets are pass or fail numbers with a measurement method, per task P10.00. All are measured on the machine serving the app (the factory server), over its local network, warm OS caches, on the desktop and pane bands unless a row says phone.

| Budget | Limit | How it is measured |
|---|---|---|
| First load | Under 1.5 s to interactive on a local network, cold browser cache | Performance timing on `#/inbox` after sign-in, served by `cutwright serve` on the same machine or the same LAN; the shell, inbox route code and tokens must fit the asset budget below |
| Asset weight | Shell HTML, CSS and JS at most 300 KB gzipped total; each station route at most 120 KB gzipped more; no font download for Latin; Persian fonts at most 120 KB total for the two weights in use, served as WOFF2 with `font-display: swap` (the static mock links the repo's TTF files, which are larger) | Built asset sizes reported by the P10.01 build; station code splits per station so the takes route never pays for the captions editor |
| Station switch | Under 150 ms from activating a station link to the station frame painted (player surface may still load) | Click-to-paint timing in Playwright, warm cache, local server; the shell stays mounted, station chunks prefetch on idle and on hover of the station strip |
| Interaction response | Under 100 ms for direct actions to acknowledge (approve, pick a take, nudge), with the server result following through the event stream | Playwright timing on the P10 journeys; optimistic state is allowed only where the server event confirms or rolls back in words |
| Scrubbing | At the proxy frame rate: the player paints the proxy frame at its own rate (24 or 25 fps typical) with no dropped-frame spiral | P10.04 journey on the test server: scrub a 2 minute proxy and count painted frames against requested frames; the playhead and readout update by `transform` and text only, never by rebuilding timeline DOM per frame |
| Live updates | An event reaches every open page within 1 s, coalesced to at most 4 updates per second per job | P10.11 journey: a layer bar advances without reload; a cancel reflects within 1 s |
| List rendering | Inbox, queue and issues lists stay interactive past 100 rows | Virtualised rows beyond 100 (windowing; row height fixed by the `--control-h` scale); measured in the P10.02 and P10.11 journeys with seeded rows |
| API latency (server side, for context) | Inbox and station reads p95 under 200 ms with 40 edits and 5 users | `testing.md` section 5a server budgets; the app budget above assumes it |

Techniques the budgets assume, stated so P10.01 to P10.11 can be reviewed against them: route-level code splitting per station; no webfont for Latin; the shell (sidebar, top bar, command box) mounted once outside the router; progress and playhead motion on `transform` only; skeleton states after 150 ms rather than instant spinners; images (stills, covers) served at display size with lazy loading off-screen.

## 14. Motion and state behaviour

Motion is feedback, not decoration. Buttons press (1px travel, `--motion-fast`), pages and panels cross-fade or slide by up to `--space-2` on `--motion-base`, dialogs enter on `--motion-slow`. The station strip current marker moves by transform. Progress fills transition on `--motion-base` between event values and hold still between events; indeterminate fills slide on a 1.4s loop unless reduced motion is on. Nothing animates layout properties (width, height, margins), and nothing loops except the indeterminate fill and the skeleton pulse, both of which stop under reduced motion. A state change that matters (approved, failed, hold taken over) is also announced in words through the toast region, so motion is never the only signal.

## 15. The mock: what it proves and what it simulates

Open `mock/index.html` directly from a checkout (fonts in `assets/fonts` are used when `setup.sh` has fetched them; without them the system fallback stack renders). Every page in section 5 is a hash route: `#/sign-in`, `#/inbox`, `#/projects`, `#/project`, `#/edit`, `#/upload`, `#/script`, `#/takes`, `#/rough-cut`, `#/look`, `#/captions`, `#/graphics-sound`, `#/final`, `#/queue`, `#/creators`, `#/formats`, `#/dashboard`, `#/proposals`, `#/issues`.

Real in the mock: the token contract (light and dark), the three layout bands, logical-property RTL (the FA toggle flips direction and swaps every catalogue string), focus rings and the skip link, the progressbar roles and states, the station frame and per-station layouts, the queue pools and pressure banner, and the final approve dialog with focus return and Escape.

Simulated in the mock, replaced by API calls in P10.01 to P10.14: sign-in, uploads, notes, approvals, take changes, cut nudges, job progress values (static samples plus the indeterminate animation; the real bars are driven by the section 12 progress events), playback (frame stepping advances the readout only; no media plays), the command box (it answers with the proposed-actions toast), and version diffs and undo. Sample names, titles and caption text are data, not catalogue strings, and are deliberately generic placeholders.

To review at the three widths: desktop at 1440px, the Claude Code browser pane at 800px and 1024px inside the 720 to 1099px band, and phone at 390px. Toggle FA for RTL at each width; toggle Dark for the dark token set. The weakest point of the mock as shipped is that station work areas show one step of each journey rather than a full edit; P10.10 (the phone, accessibility and polish pass) and P10.13 (Sina's review round) are where that gets judged on the built app.

## 16. Decisions and open points for later tasks

1. **Pane width assumption.** The pane band is defined as 720 to 1099px and tested at 800px and 1024px. P10.12 pins the Playwright pane project; if the Claude Code pane reports a different width, the band boundaries move in this file and in the CSS together, proven by `check-mock.mjs` boundary values being updated in the same commit.
2. **Icon rail at pane width.** Hiding sidebar labels at 720 to 1099px trades words for video width. If P10.12 journeys show approvers hunting for destinations, the pane band keeps labels and the rail stacks instead; that is a P10.12 evidence decision, recorded there.
3. **G-key sequences.** The G then key navigation (section 12) is a proposal for P10.03 to confirm against the station frame implementation; single-key A approve must never fire while a field has focus, and P10.03 tests that case explicitly.
4. **Font serving.** The spec budgets two Persian weights. If the instance theme ships more, its budget is the theme's to declare in P10.01; the neutral default ships Regular and Semibold only, with Bold mapped to Semibold until the theme supplies it.
