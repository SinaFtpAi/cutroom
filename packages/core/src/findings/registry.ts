import type { Severity } from '../findings.js';

/**
 * One registry entry of {@link FINDINGS}: the severity, short title and
 * default hint every finding with that code starts from. The title
 * becomes the finding message unless the caller overrides it.
 */
export interface FindingRegistryEntry {
  severity: Severity;
  title: string;
  hint: string;
}

/**
 * One documented code range: the numeric part of a code and the work it
 * covers. The `E`, `W` and `I` prefixes share these ranges; the prefix
 * fixes the severity and the digits fix the category.
 */
export interface FindingCodeRange {
  range: string;
  category: string;
}

/**
 * The documented code ranges (architecture section 4 and task P1.03).
 * A range with no registered code yet stays listed here, so a code is
 * never invented outside a documented range.
 */
export const FINDING_CODE_RANGES: readonly FindingCodeRange[] = [
  { range: 'E0xxx', category: 'Internal' },
  { range: 'E1xxx', category: 'Schema and lint' },
  { range: 'E2xxx', category: 'Bridge and processes' },
  { range: 'E3xxx', category: 'Media' },
  { range: 'E4xxx', category: 'Graph, cache and run' },
  { range: 'E5xxx', category: 'Text and captions' },
  { range: 'E6xxx', category: 'Graphics and render' },
  { range: 'E7xxx', category: 'QA' },
  { range: 'E8xxx', category: 'CLI and usage' },
  { range: 'E9xxx', category: 'Machine and doctor' },
];

/**
 * The finding-code registry: every code Cutroom can raise, with its
 * severity, title and default hint. P1.03 registers the codes already
 * named in `plan/architecture.md` section 4 and `plan/tasks/P1.md`,
 * plus `CR-E0002` for the unknown-code error `finding()` itself raises.
 * Later tasks register their own codes here when they start raising
 * them; `scripts/gen-findings-docs.mjs` turns this table into the
 * pages under `docs/findings/`, and a core test fails if a code used in
 * package sources is missing here or from those pages.
 */
export const FINDINGS: Record<string, FindingRegistryEntry> = {
  // Internal errors (E0xxx).
  'CR-E0001': {
    severity: 'error',
    title: 'Not implemented yet',
    hint: 'This part of Cutroom is not implemented yet; check the task that owns it.',
  },
  'CR-E0002': {
    severity: 'error',
    title: 'Unknown finding code',
    hint: 'Register the finding code in the registry before using it.',
  },
  'CR-E0003': {
    severity: 'error',
    title: 'Unexpected internal error',
    hint: 'Run the command again with --debug to see the stack trace, and report what you ran.',
  },
  // Schema, time and preset lint errors (E1xxx).
  'CR-E1001': {
    severity: 'error',
    title: 'Invalid time value',
    hint: 'Fix the time value to a finite number of seconds or a whole frame number.',
  },
  'CR-E1101': {
    severity: 'error',
    title: 'Unknown key',
    hint: 'Remove the key or replace it with a valid key at the reported location.',
  },
  'CR-E1102': {
    severity: 'error',
    title: 'Wrong value type',
    hint: 'Set the value to the correct type for this key.',
  },
  'CR-E1103': {
    severity: 'error',
    title: 'Missing required value',
    hint: 'Add the missing required value at the reported location.',
  },
  'CR-E1104': {
    severity: 'error',
    title: 'Invalid value',
    hint: 'Use one of the allowed values for this key.',
  },
  'CR-E1105': {
    severity: 'error',
    title: 'Invalid YAML',
    hint: 'Fix the YAML syntax at the reported line and column.',
  },
  'CR-E1106': {
    severity: 'error',
    title: 'Environment expansion is not allowed here',
    hint: 'Use environment expansion only in workspace paths, or replace the value with a literal.',
  },
  'CR-E1201': {
    severity: 'error',
    title: 'Preset extends cycle',
    hint: 'Break the cycle in the preset extends chain.',
  },
  'CR-E1202': {
    severity: 'error',
    title: 'Preset not found',
    hint: 'Fix the extends value to name a preset that exists.',
  },
  'CR-E1203': {
    severity: 'error',
    title: 'Invalid preset extends value',
    hint: 'Set extends to a built-in preset or a workspace preset path.',
  },
  // Preset engine choices (E121x, registered by P8.01 for the
  // `nodes.<kind>.{engine,device}` lint in core/src/lint/engines.ts).
  'CR-E1210': {
    severity: 'error',
    title: 'Unknown engine for node',
    hint: 'Set the engine to a name registered for that node kind.',
  },
  'CR-E1211': {
    severity: 'error',
    title: 'Engine licence is not allowed',
    hint: 'Pick an engine with an allowed licence, or record the licence ruling in scripts/licences.allow.json.',
  },
  'CR-E1212': {
    severity: 'error',
    title: 'Engine failed its bench quality check on this host',
    hint: 'Pick another engine for this node, or rerun cutroom bench and fix the engine quality first.',
  },
  'CR-E1213': {
    severity: 'error',
    title: 'Unknown node kind in preset nodes key',
    hint: 'Fix the node kind name to one that has an engine registry entry.',
  },
  'CR-E1214': {
    severity: 'error',
    title: 'Engine does not support the preset device',
    hint: 'Use device auto, or a device the chosen engine supports.',
  },
  // Bridge and process errors (E2xxx).
  'CR-E2001': {
    severity: 'error',
    title: 'Process failed',
    hint: 'Read the process output in the finding data and fix the failing tool or its inputs.',
  },
  'CR-E2002': {
    severity: 'error',
    title: 'Process timed out',
    hint: 'Increase the timeout for the process or fix the slow tool, then run again.',
  },
  // Python tool bridge codes (E21xx, registered by the P2 gate).
  'CR-E2101': {
    severity: 'error',
    title: 'Transcribe request is missing its audio input',
    hint: 'Connect an audio asset to the audio input of the transcribe node.',
  },
  'CR-E2102': {
    severity: 'error',
    title: 'Invalid transcribe parameters',
    hint: 'Use only the options for one transcription engine; remove options meant for another engine.',
  },
  'CR-E2103': {
    severity: 'error',
    title: 'Transcribe CUDA request refused: no GPU is available',
    hint: 'Run with device auto or cpu, or allow the CPU fallback.',
  },
  'CR-W2103': {
    severity: 'warning',
    title: 'Transcribe fell back to the CPU after a CUDA request',
    hint: 'This run will be slower; use device cpu to make the choice explicit.',
  },
  'CR-E2110': {
    severity: 'error',
    title: 'Tool request is missing a required input',
    hint: 'Connect the named asset to the missing input port of the node, then run again.',
  },
  'CR-E2111': {
    severity: 'error',
    title: 'Missing or corrupt ML setup, checkpoint or weights',
    hint: 'Run the tool setup script for this node, or delete the cached weights and run again to re-download them.',
  },
  'CR-E2112': {
    severity: 'error',
    title: 'ML tool CUDA request refused: no GPU is available',
    hint: 'Run with device auto or cpu, or allow the CPU fallback.',
  },
  'CR-E2113': {
    severity: 'error',
    title: 'Optional ML stack is not installed',
    hint: 'Install the ml extra for this tool with uv sync --extra ml, then run again.',
  },
  'CR-E2114': {
    severity: 'error',
    title: 'Track prompt frame is not inside every cue range',
    hint: 'Move the prompt frame so every cue range holds it, or drop the cue ranges to track the whole segment.',
  },
  'CR-W2110': {
    severity: 'warning',
    title: 'Depth beat is longer than 4 seconds',
    hint: 'Split the beat into ranges under 4 seconds, or accept the estimated time and run on the CPU.',
  },
  'CR-W2111': {
    severity: 'warning',
    title: 'Segment beat is longer than 4 seconds',
    hint: 'Split the beat into ranges under 4 seconds, or accept the estimated time and run on the CPU.',
  },
  // Music beat-grid codes (E212x, registered by P6.02).
  'CR-E2121': {
    severity: 'error',
    title: 'No beat grid could be fitted to the music section',
    hint: 'Pick a section with a clear, steady beat, then run again.',
  },
  'CR-E2122': {
    severity: 'error',
    title: 'The picked music section holds no whole bar to loop',
    hint: 'Pick a section inside the audio file that holds at least one whole bar, or shorten the crossfade, then run again.',
  },
  'CR-E2123': {
    severity: 'error',
    title: 'Music audio could not be decoded or rendered',
    hint: 'Check the audio file exists and ffmpeg can read it, then run again.',
  },
  // Openverse sound sourcing codes (E213x, registered by P6.10).
  'CR-E2130': {
    severity: 'error',
    title: 'Openverse request failed',
    hint: 'Check the network connection and try again; if the record endpoint stays down, save a search result and fetch from it with --from.',
  },
  'CR-E2131': {
    severity: 'error',
    title: 'Openverse licence is not allowed',
    hint: 'Choose a CC0 or CC BY recording, or pass --licence with a licence the preset allows.',
  },
  'CR-E2132': {
    severity: 'error',
    title: 'Openverse recording was not found',
    hint: 'Run cutroom sound search again and fetch an id it printed, or save the search results and pass --from.',
  },
  // Reference study codes (E214x, registered by P7.12).
  'CR-E2140': {
    severity: 'error',
    title: 'Reference fetch failed',
    hint: 'Check the link is reachable and yt-dlp is installed with uv tool install yt-dlp, then run again.',
  },
  'CR-E2141': {
    severity: 'error',
    title: 'Reference measure failed',
    hint: 'Check the video file and any labels file, then run cutroom reference measure again.',
  },
  // B-roll library codes (E215x, registered by P7.12).
  'CR-E2150': {
    severity: 'error',
    title: 'B-roll index failed',
    hint: 'Run cutroom broll index with folders that exist, then run again.',
  },
  'CR-E2151': {
    severity: 'error',
    title: 'B-roll search has nothing to search',
    hint: 'Run cutroom broll index <folders> first, or pass --folder <dir> to this search.',
  },
  'CR-I2110': {
    severity: 'info',
    title: 'Tool ran on the CPU',
    hint: 'Nothing to fix; use device cuda on a machine with a GPU to run faster.',
  },
  // Media errors (E3xxx).
  'CR-E3001': {
    severity: 'error',
    title: 'Media file is missing',
    hint: 'Check the file path and ensure the media file exists.',
  },
  'CR-E3002': {
    severity: 'error',
    title: 'Media file is corrupt or unreadable',
    hint: 'Verify the file is a valid media file with ffprobe, or re-export/copy it.',
  },
  'CR-E3003': {
    severity: 'error',
    title: 'Invalid ffmpeg filter argument',
    hint: 'Pass valid filter parameters and non-empty labels to the filtergraph builder.',
  },
  'CR-E3101': {
    severity: 'error',
    title: 'Encoded frame count mismatch',
    hint: 'Re-encode with the exact frame count and frame rate the edit expects.',
  },
  'CR-I3001': {
    severity: 'info',
    title: 'Apple Log colour detection is unknown',
    hint: 'Specify the colour profile explicitly in the preset or edit if Apple Log grading is required.',
  },
  // Graph, timeline and run errors (E4xxx).
  'CR-E4101': {
    severity: 'error',
    title: 'Timeline is invalid',
    hint: 'Fix the timeline at the reported location and run lint again.',
  },
  'CR-E4102': {
    severity: 'error',
    title: 'Malformed timeline value',
    hint: 'Supply a valid frame rate, range, duration, or timeline node kind.',
  },
  'CR-E4103': {
    severity: 'error',
    title: 'Timeline operation out of bounds',
    hint: 'Check the child reference, index, duration, or split offset and retry.',
  },
  'CR-E4201': {
    severity: 'error',
    title: 'Port type mismatch',
    hint: 'Connect matching port types or fix the node that produces the wrong type.',
  },
  'CR-E4202': {
    severity: 'error',
    title: 'Graph dependency cycle',
    hint: 'Remove the dependency cycle from the plan graph.',
  },
  'CR-E4203': {
    severity: 'error',
    title: 'Graph plan is invalid',
    hint: 'Give every node a unique id, wire every required input port to a produced or external asset of the right type, and remove unknown input ports.',
  },
  'CR-E4204': {
    severity: 'error',
    title: 'Graph target selection is invalid',
    hint: 'Use a node id from the plan, run missing ancestors first, and keep --force inside the selected nodes.',
  },
  'CR-E4301': {
    severity: 'error',
    title: 'Edit is already running',
    hint: 'Wait for the other run to finish or stop it before starting again.',
  },
  'CR-E4302': {
    severity: 'error',
    title: 'Run state is corrupt',
    hint: 'Delete the run state file under .cutroom/runs and run again; completed nodes rerun from the cache.',
  },
  'CR-E4303': {
    severity: 'error',
    title: 'Run file operation failed',
    hint: 'Read the reported path and error, fix the disk or permission problem, then run again.',
  },
  'CR-E4304': {
    severity: 'error',
    title: 'A node failed',
    hint: 'Read the node error for the exact fix, then run again; finished nodes are reused.',
  },
  'CR-E4305': {
    severity: 'error',
    title: 'Invalid run option',
    hint: 'Pass a jobs count of at least 1 and a memory budget that fits every node.',
  },
  'CR-E4306': {
    severity: 'error',
    title: 'Run was interrupted',
    hint: 'Run the command again; finished nodes are reused from the saved state.',
  },
  'CR-E4307': {
    severity: 'error',
    title: 'Node parameters are invalid',
    hint: 'Fix the node parameters at the reported node so they match the kind schema, then run again.',
  },
  'CR-E4308': {
    severity: 'error',
    title: 'Picks server port is already in use',
    hint: 'Stop the other picks server (cutroom picks --status shows it), then run cutroom picks --open again.',
  },
  'CR-I4301': {
    severity: 'info',
    title: 'Stale lock taken over',
    hint: 'Nothing to fix; the lock belonged to a process that is no longer running.',
  },
  // Human-gate info (I43xx, registered by P3.09 for `cutroom run` exit 3).
  'CR-I4307': {
    severity: 'info',
    title: 'Run is waiting for a human',
    hint: 'Complete the gate named in the finding, then run the command again.',
  },
  // Story pass-through and camera warnings (W43xx, registered by the
  // P3.09 fix round for `cutroom run` on stories).
  'CR-W4308': {
    severity: 'warning',
    title: 'Story node kind is not implemented yet and was passed through unchanged',
    hint: 'The named kind has no implementation yet, so the run copied its input to its output without the requested processing; implement the kind in its own task to get the real result.',
  },
  'CR-W4309': {
    severity: 'warning',
    title: 'Preset camera anchor is not honoured yet',
    hint: 'The compiled punch anchors on the centre until the head-track work lands; set camera.anchor to centre in the preset to silence this, or continue with centre framing.',
  },
  'CR-E4401': {
    severity: 'error',
    title: 'Node kind is not implemented',
    hint: 'Use a node kind that Cutroom implements, or implement the missing kind first.',
  },
  // Cache and canonical JSON errors (E45xx, registered by P1.08).
  'CR-E4501': {
    severity: 'error',
    title: 'Value cannot be written as canonical JSON',
    hint: 'Pass only plain JSON data with finite numbers.',
  },
  'CR-E4502': {
    severity: 'error',
    title: 'Cache entry is corrupt',
    hint: 'Run cutroom cache prune to remove the corrupt entry, then run again.',
  },
  'CR-E4503': {
    severity: 'error',
    title: 'Cache store operation failed',
    hint: 'Read the reported path and error, fix the disk or permission problem, then run again.',
  },
  'CR-E4504': {
    severity: 'error',
    title: 'Invalid cache key or hash',
    hint: 'Pass a 64 character lowercase hex cache key or hash from cacheKey or a blob.',
  },
  // Spec-compiler errors (E46xx, registered by P1.11).
  'CR-E4601': {
    severity: 'error',
    title: 'Edit cannot be compiled',
    hint: 'Fix the edit at the reported location and run lint again.',
  },
  // CLI and usage errors (E8xxx, registered by P1.12).
  'CR-E8001': {
    severity: 'error',
    title: 'Invalid command line',
    hint: 'Run cutroom <command> --help for the exact arguments and flags.',
  },
  'CR-E8002': {
    severity: 'error',
    title: 'Path not found',
    hint: 'Check the path, or pass --workspace <dir> for the workspace folder.',
  },
  'CR-E8003': {
    severity: 'error',
    title: 'Workspace already exists',
    hint: 'Choose another folder, or run cutroom lint in the folder that already has a workspace.',
  },
  'CR-E8004': {
    severity: 'error',
    title: 'File cannot be read or written',
    hint: 'Check the file path and its permissions, then run the command again.',
  },
  // Installed skill pack version warning (W84xx, registered by P11.20).
  'CR-W8401': {
    severity: 'warning',
    title: 'Installed skill version differs from the CLI',
    hint: 'Run cutroom skills install for this agent and scope to update the installed Cutroom skills.',
  },
  // Machine and doctor errors (E9xxx).
  'CR-E9001': {
    severity: 'error',
    title: 'Required tool is missing or too old',
    hint: 'Install the tool with the command in the finding, then run cutroom doctor again.',
  },
  'CR-E9002': {
    severity: 'error',
    title: 'Doctor check could not run',
    hint: 'Run bash setup.sh --check-only --json yourself and fix the reported problem.',
  },
  'CR-I9001': {
    severity: 'info',
    title: 'Optional tool is not available',
    hint: 'Install it only if you need it; Cutroom has a CPU fallback without it.',
  },
  'CR-I9002': {
    severity: 'info',
    title: 'Doctor repair is not run yet',
    hint: 'Run bash setup.sh yourself to install missing tools; this doctor stub only checks.',
  },
  'CR-E9101': {
    severity: 'error',
    title: 'Process exceeded its memory cap',
    hint: 'Raise the memory limit for this node in its preset, or split the work into smaller steps.',
  },
  // Doctor tool and machine checks (E91xx, registered by the P2 gate).
  'CR-E9110': {
    severity: 'error',
    title: 'Node.js is missing or below the required minimum',
    hint: 'Install Node.js with the install command in the finding, then run cutroom doctor again.',
  },
  'CR-E9111': {
    severity: 'error',
    title: 'pnpm is missing or below the required minimum',
    hint: 'Install pnpm with the install command in the finding, then run cutroom doctor again.',
  },
  'CR-E9112': {
    severity: 'error',
    title: 'uv is missing or below the required minimum',
    hint: 'Install uv with the install command in the finding, then run cutroom doctor again.',
  },
  'CR-E9113': {
    severity: 'error',
    title: 'Python environments do not match uv.lock',
    hint: 'Run uv sync --all-packages in the py/ directory, or run cutroom doctor --fix.',
  },
  'CR-E9114': {
    severity: 'error',
    title: 'ffmpeg is missing or below the required minimum',
    hint: 'Install ffmpeg with the install command in the finding, then run cutroom doctor again.',
  },
  'CR-E9115': {
    severity: 'error',
    title: 'ffmpeg is missing a required encoder',
    hint: 'Install an ffmpeg build that provides libx264, libvpx-vp9, aac and prores_ks, then run cutroom doctor again.',
  },
  'CR-E9116': {
    severity: 'error',
    title: 'HyperFrames is missing or not the pinned version',
    hint: 'Run pnpm install --frozen-lockfile in the repo root, or run cutroom doctor --fix.',
  },
  'CR-E9117': {
    severity: 'error',
    title: 'The HyperFrames headless browser does not launch',
    hint: 'Run pnpm --filter @cutroom/render exec hyperframes browser ensure to download the headless browser.',
  },
  'CR-E9118': {
    severity: 'error',
    title: 'A pinned font is missing or has the wrong hash',
    hint: 'Run bash setup.sh --fonts-only to fetch the pinned fonts, or run cutroom doctor --fix.',
  },
  'CR-W9119': {
    severity: 'warning',
    title: 'No NVIDIA GPU driver is available',
    hint: 'Install NVIDIA drivers only if you need the GPU; GPU work falls back to the CPU without one.',
  },
  'CR-W9120': {
    severity: 'warning',
    title: 'Torch CUDA is unavailable in the matte environment',
    hint: 'Run uv sync --extra ml in py/tools/mattehq, or run cutroom doctor --fix; matte falls back to the CPU meanwhile.',
  },
  'CR-W9121': {
    severity: 'warning',
    title: 'Systemd user scopes are unavailable',
    hint: 'Nothing to fix on hosts without systemd user scopes; memory caps fall back to prlimit.',
  },
  'CR-E9122': {
    severity: 'error',
    title: 'No memory cap mechanism works on this machine',
    hint: 'Install systemd and util-linux on Ubuntu, then run cutroom doctor again.',
  },
  'CR-E9123': {
    severity: 'error',
    title: 'Free disk space is below the doctor minimum',
    hint: 'Free disk space, for example by pruning the Cutroom cache, then run cutroom doctor again.',
  },
  'CR-W9124': {
    severity: 'warning',
    title: 'The Cutroom cache is over its size limit',
    hint: 'Run cutroom cache prune --max-size 20G --yes to prune the cache to its limit.',
  },
  'CR-E9125': {
    severity: 'error',
    title: 'A lock directory cannot be created or written',
    hint: 'Create the lock directories named in the finding and make them writable, then run cutroom doctor again.',
  },
  'CR-W9126': {
    severity: 'warning',
    title: 'OPENROUTER_API_KEY is not set',
    hint: 'Set OPENROUTER_API_KEY in the environment or in the repo .env file; local transcription engines need no key.',
  },
  'CR-E9127': {
    severity: 'error',
    title: 'HyperFrames telemetry is not switched off',
    hint: 'Check that Cutroom passes HYPERFRAMES_NO_TELEMETRY=1 and DO_NOT_TRACK=1 in every HyperFrames child environment, then run cutroom doctor again.',
  },
  // Bench data and report errors (E92xx, registered by P8.02 for
  // `cutroom bench` in core/src/bench).
  'CR-E9220': {
    severity: 'error',
    title: 'Bench fixture or report data is invalid',
    hint: 'Fix bench/fixtures.yaml or delete the invalid bench report, then run cutroom bench again.',
  },
  'CR-E9221': {
    severity: 'error',
    title: 'Bench report could not be written',
    hint: 'Check the bench folder path and its permissions, then run cutroom bench again.',
  },
  // Text and caption codes (5xxx, registered by the P2 gate).
  'CR-W5101': {
    severity: 'warning',
    title: 'Word starts late after a pause',
    hint: 'Check the alignment of the word against the voice onset after the pause.',
  },
  'CR-E5102': {
    severity: 'error',
    title: 'Align request is missing a required input',
    hint: 'Connect an asset to the missing audio or transcript input of the align node.',
  },
  'CR-E5103': {
    severity: 'error',
    title: 'Align CUDA request refused: no GPU is available',
    hint: 'Run with device auto or cpu, or allow the CPU fallback.',
  },
  'CR-W5103': {
    severity: 'warning',
    title: 'Align fell back to the CPU after a CUDA request',
    hint: 'This run will be slower; use device cpu to make the choice explicit.',
  },
  // Grade codes (E34xx, registered by the P4.05 fix round).
  'CR-E3401': {
    severity: 'error',
    title: 'Grade input colour could not be determined',
    hint: 'Set the grade input explicitly to rec709, hlg or apple-log for this footage.',
  },
  'CR-E3402': {
    severity: 'error',
    title: 'Preset LUT file does not exist',
    hint: 'Point the grade lut param at an existing .cube file, or set it to null.',
  },
  'CR-E3403': {
    severity: 'error',
    title: 'Unknown named look',
    hint: 'Use the numeric look params (saturation, sCurveGain, warmSkin) or a preset LUT, and set look to null.',
  },
  'CR-W3401': {
    severity: 'warning',
    title: 'Skin luma outside the preset range',
    hint: 'Adjust the grade exposure, or set skinRegion to the face so the measured area is skin.',
  },
  'CR-W3402': {
    severity: 'warning',
    title: 'Region luma changed by more than the check maximum',
    hint: 'Check the grade on the flagged region, or raise maxYDelta if the move is intended.',
  },
  // P3 cut-plan, Persian text and caption chunking codes (registered by root for P3 lanes).
  'CR-E3201': {
    severity: 'error',
    title: 'Cut-plan segment edge is outside the expected range',
    hint: 'Review the reported silence boundaries and adjust skip_before_s, skip_after_s, or the expect range in edit.yaml.',
  },
  // Reel cut edges (E33xx, registered by P4.03).
  'CR-E3301': {
    severity: 'error',
    title: 'Cut edge does not sit in measured silence',
    hint: 'Move the segment edge into the silence before the first word or after the last word decay, so no clipped word, breath, click or verdict word crosses the join.',
  },
  // Tighten burst check (W33xx, registered by P4.04).
  'CR-W3302': {
    severity: 'warning',
    title: 'Unclaimed burst at a tighten cut inside a word span',
    hint: 'Listen at the flagged cut: keep the burst as part of the word, or move the segment edge so the burst stays outside the kept speech.',
  },
  // Matte and head-track frame parity (E35xx, registered by P4.08).
  'CR-E3501': {
    severity: 'error',
    title: 'Matte or head track frame count does not match its source',
    hint: 'Re-run the matte or head track so the alpha holds the planned range length and head.json holds one row per input frame.',
  },
  // Reframe input and placement codes (36xx, registered by P4.09).
  'CR-E3601': {
    severity: 'error',
    title: 'Reframe input is invalid',
    hint: 'Fix the reframe input named in the message, then run the node again.',
  },
  'CR-W3601': {
    severity: 'warning',
    title: 'Reframe cannot keep the face in the safe area on the flagged frames',
    hint: 'Move the speaker toward the centre of the frame or accept the flagged frames, as named in the message.',
  },
  // Camera planning (E35xx, registered by P4.06).
  'CR-E3502': {
    severity: 'error',
    title: 'Camera plan is invalid',
    hint: 'Fix the camera geometry, shots, timeline, head track or anchor named in the message, then run again.',
  },
  // Base render (E35xx, registered by P4.07).
  'CR-E3503': {
    severity: 'error',
    title: 'Base render plan or output is invalid',
    hint: 'Fix the camera rows, timeline, alpha or base params named in the message, then run again.',
  },
  'CR-E5201': {
    severity: 'error',
    title: 'Thousands separator inside a Persian number',
    hint: 'Remove the thousands separator from the Persian number so it does not render reversed.',
  },
  'CR-E5202': {
    severity: 'error',
    title: 'Em dash or en dash in user-visible text',
    hint: 'Replace the em dash or en dash with a comma, colon, or space per constitution C8.',
  },
  'CR-W5203': {
    severity: 'warning',
    title: 'Latin run is split by a highlight',
    hint: 'Keep the highlighted span inside a single LTR run or highlight the full Latin term.',
  },
  'CR-E5301': {
    severity: 'error',
    title: 'Caption override word count does not match segment word count',
    hint: 'Make the sum of word_count entries in the segment override equal the number of words in that segment.',
  },
  // Cue codes (E61xx, registered by P5.03): variables, anchors and
  // durations from graphics, plus the cue QA checks.
  'CR-E6101': {
    severity: 'error',
    title: 'Cue variable does not match its block manifest',
    hint: 'Fix the cue variable named in the message to a variable the block manifest declares, with the declared type and value.',
  },
  // Block runtime and determinism codes (E61xx, registered by P5.02).
  'CR-E6102': {
    severity: 'error',
    title: 'Nondeterministic composition',
    hint: 'Replace Math.random, Date.now, new Date, Date(), or performance.now in the composition with a value derived from the installed Cutroom frame, or with the seeded runtime random stream (random(seed) returns a stream function).',
  },
  'CR-E6103': {
    severity: 'error',
    title: 'Invalid runtime argument',
    hint: 'Fix the argument named in the message to a finite, in-range value, then call the helper again.',
  },
  'CR-E6104': {
    severity: 'error',
    title: 'Runtime lookup failed',
    hint: 'Check the data installed with installCutroomRuntime (words, markers, camera) and fix the segment id, marker name, or frame named in the message.',
  },
  'CR-E6105': {
    severity: 'error',
    title: 'Unresolvable cue anchor',
    hint: 'Anchor the cue to a word, segment, frame, or marker that exists on the timeline, as named in the message.',
  },
  'CR-E6106': {
    severity: 'error',
    title: 'Cue duration breaks its manifest rule',
    hint: 'Anchor the cue so it stays on screen at least the manifest minimum, or fix the block duration rule.',
  },
  'CR-E6107': {
    severity: 'error',
    title: 'Cues overlap on one layer',
    hint: 'Move one cue so the layer cues no longer share frames, or allow overlap on that layer.',
  },
  'CR-E6108': {
    severity: 'error',
    title: 'Cue crop outside the safe area',
    hint: 'Move or shrink the cue crop so it fits inside the safe area.',
  },
  'CR-E6109': {
    severity: 'error',
    title: 'Cue misses its word',
    hint: 'Move the cue start to within one frame of its spoken word.',
  },
  'CR-E6110': {
    severity: 'error',
    title: 'Cue names an unknown block',
    hint: 'Use a block name from cutroom blocks list in the cue block key.',
  },
  'CR-E6111': {
    severity: 'error',
    title: 'Cue layer not allowed by its block',
    hint: 'Place the cue on a layer its block manifest allows.',
  },
  // Layer render codes (E62xx, registered by P5.09; the W6201
  // transition flash code registered by P5.10).
  'CR-E6201': {
    severity: 'error',
    title: 'Layer render failed',
    hint: 'Read the HyperFrames diagnostic named in the finding, fix the layer composition, then run again.',
  },
  'CR-E6202': {
    severity: 'error',
    title: 'Layer check failed before render',
    hint: 'Fix the problem hyperframes check named for this layer composition, then run again.',
  },
  'CR-E6203': {
    severity: 'error',
    title: 'Render spool limit exceeded',
    hint: 'Free disk space or raise the spool limit for this render, then run again.',
  },
  'CR-E6204': {
    severity: 'error',
    title: 'Invalid layer render argument',
    hint: 'Fix the argument named in the message to a valid frame range, worker count, or folder, then run again.',
  },
  'CR-W6202': {
    severity: 'warning',
    title: 'Render cache cleanup is incomplete',
    hint: 'Delete the cache folder named in the finding by hand; it is a temp cache and holds no edit files.',
  },
  'CR-W6201': {
    severity: 'warning',
    title: 'Transition flashes too fast',
    hint: 'Lengthen the transition to at least 4 frames, or spread timed transitions so at most 3 start in any second.',
  },
  // Take matching codes (E37xx, registered by P4.01).
  'CR-E3701': {
    severity: 'error',
    title: 'Take matching input is invalid',
    hint: 'Fix the script, transcript or burst input named in the message and try again.',
  },
  'CR-W3701': {
    severity: 'warning',
    title: 'A script line has no candidate take',
    hint: 'Check the transcript and audio for this line; if the line was not shot, remove it from the script.',
  },
  // Export QA codes (E7xxx, registered by the P3.09 fix round for the
  // Python export-qa tool, which emits them over the bridge).
  'CR-E7000': {
    severity: 'error',
    title: 'Export QA request is missing its video input',
    hint: 'Connect the finished video asset to the video input of the export-qa node.',
  },
  'CR-E7001': {
    severity: 'error',
    title: 'Export QA container or stream check failed',
    hint: 'Re-export the final so the container and streams match the delivery profile.',
  },
  'CR-E7002': {
    severity: 'error',
    title: 'Export QA video check failed',
    hint: 'Re-encode the final at the delivery size, frame rate and colour tags.',
  },
  'CR-E7003': {
    severity: 'error',
    title: 'Export QA head or tail check failed',
    hint: 'Fix the head or tail of the edit so no black or frozen frames remain.',
  },
  'CR-E7004': {
    severity: 'error',
    title: 'Export QA audio check failed',
    hint: 'Re-encode the final audio at the delivery codec, sample rate and channels.',
  },
  'CR-E7005': {
    severity: 'error',
    title: 'Export QA loudness check failed',
    hint: 'Re-master the audio to the preset loudness and true-peak ceiling, then re-encode.',
  },

  // Phase anchors (contract freeze, R-21). Parallel lanes register their codes inside their own
  // phase block below, between its begin and end lines, so two lanes never edit the same lines of
  // this table. Keep the blank line between blocks; prettier keeps at most one. The ranges are
  // reservations: register a code before using it, and never reuse a code (R-18).

  // >>> P4 begin: takes, cut edges, tighten, matte, head track, reframe, base video, migrate part 1.
  //   Reserved: CR-E33xx cut edges and tighten, CR-E35xx matte and head track, CR-E36xx camera rows
  //   and reframe, CR-E38xx base video and migrate part 1 (grade CR-E34xx and take matching
  //   CR-E37xx are above).
  // <<< P4 end.

  // >>> P5 begin: blocks, cues, composition generator, caption styles, series ports, layer render, transitions.
  //   Reserved: CR-E62xx transitions and flash rules, CR-E63xx composition generator, caption
  //   styles and layer render, CR-E64xx series ports and the parity suite, CR-E65xx HyperFrames-
  //   native blocks and block media (block manifests, runtime and cues CR-E61xx are above).
  // <<< P5 end.

  // >>> P6 begin: compositor, SFX, mix and loudness, final encode, stills, review pack, asset sources.
  //   Reserved: CR-E71xx compositor and finishing treatments, CR-E72xx SFX, mix and loudness,
  //   CR-E73xx final encode and export presets, CR-E74xx stills, contact sheets, cover, review pack
  //   and credits (export QA CR-E70xx and music CR-E212x are above).
  // Asset source and licence QA codes (E7006 to E7007, registered by P6.10).
  'CR-E7006': {
    severity: 'error',
    title: 'Asset has no source record',
    hint: 'Add an asset_sources entry in edit.yaml with url, author, licence and credit, or fetch the asset with cutroom sound fetch.',
  },
  'CR-E7007': {
    severity: 'error',
    title: 'Asset licence is not allowed by the preset',
    hint: 'Replace the asset with a CC0, CC BY or own-work asset, or add its licence to the allowedLicences list passed to the credits check.',
  },
  // Voice chain lock and sound quality QA codes (E7008 to E7012,
  // registered by P6.12).
  'CR-E7008': {
    severity: 'error',
    title: 'Voice chain was swapped silently',
    hint: 'Run the preset-declared voice chain unchanged, or update sound.voice.clean and nodes.voice-enhance in the preset to the chain that should run.',
  },
  'CR-E7009': {
    severity: 'error',
    title: 'Voice enhancer is enabled while the preset mandates the raw mic',
    hint: 'Remove the voice-enhance engine from nodes.voice-enhance and run the raw mic chain, or change the preset if enhancement is intended.',
  },
  'CR-E7010': {
    severity: 'error',
    title: 'Speech-gap tail energy is too high',
    hint: 'Remove reverb or room effect from the voice chain and recut the voice dry, then run again.',
  },
  'CR-E7011': {
    severity: 'error',
    title: 'Stereo voice channels are uncorrelated',
    hint: 'Fix inverted or widened voice channels so the voice keeps a correlated stereo image, then run again.',
  },
  'CR-E7012': {
    severity: 'error',
    title: 'Voice spectrogram differs from the raw microphone',
    hint: 'Run the preset-declared voice chain unchanged, or update the preset voice choice if the processing is intended.',
  },
  // Review notes and review pack codes (E74xx, registered by P6.08).
  'CR-E7401': {
    severity: 'error',
    title: 'Review notes file or frame map is corrupt',
    hint: 'Fix or delete the unreadable review notes or frame map file, then register the draft again.',
  },
  'CR-E7402': {
    severity: 'error',
    title: 'Review note or draft input is invalid',
    hint: 'Use a registered draft, a frame inside its frame map, and a timestamp format such as 12.5 or 00:12.15.',
  },
  'CR-E7403': {
    severity: 'error',
    title: 'Review pack could not be written',
    hint: 'Check the output folder path is writable and has enough free space, and that the final video, stills folder, findings and notes inputs exist.',
  },
  'CR-E7404': {
    severity: 'error',
    title: 'Review notes file operation failed',
    hint: 'Check the edit folder is writable and no other Cutroom process holds the review notes lock, then run again.',
  },
  // <<< P6 end.

  // >>> P7 begin: check, MCP, interchange, migrate part 2, cache commands, issue and feedback events.
  //   Reserved: CR-E75xx to CR-E77xx check audits, CR-E81xx MCP server and scoped tools, CR-E82xx
  //   migrate part 2, CR-E83xx interchange, CR-E84xx issue and feedback events (cache commands
  //   reuse CR-E45xx).
  // Check page audits (E75xx, registered by P7.01).
  'CR-E7501': {
    severity: 'error',
    title: 'Text overflows its box',
    hint: 'Shorten the line, widen the box, or reduce the font size so the text stays inside its box.',
  },
  'CR-E7502': {
    severity: 'error',
    title: 'Element leaves the export safe zone',
    hint: 'Move or shrink the element so its box stays inside the safe zone of every export preset.',
  },
  'CR-E7503': {
    severity: 'error',
    title: 'Caption text contrast is too low',
    hint: 'Darken the background or lighten the text until the WCAG contrast ratio meets 4.5 for body text.',
  },
  'CR-E7504': {
    severity: 'error',
    title: 'Persian caption run order is wrong',
    hint: 'Render each Latin run as an isolated bdi with dir="ltr" inside the dir="rtl" caption line.',
  },
  'CR-E7505': {
    severity: 'error',
    title: 'Caption boxes overlap',
    hint: 'Move or shorten one caption so the caption boxes no longer share pixels at this frame.',
  },
  'CR-E7506': {
    severity: 'error',
    title: 'Page font is missing or failed to load',
    hint: 'Add the font file named by the @font-face rule under assets/fonts, or use a font that exists.',
  },
  // Check media audits (E76xx, registered by P7.01).
  'CR-E7601': {
    severity: 'error',
    title: 'Render head or tail is black',
    hint: 'Trim or replace the black frames at the head or tail of the final, then render it again.',
  },
  'CR-E7602': {
    severity: 'error',
    title: 'Render head or tail is frozen',
    hint: 'Trim or replace the frozen frames at the head or tail of the final, then render it again.',
  },
  'CR-E7603': {
    severity: 'error',
    title: 'Render loudness pre-check failed',
    hint: 'Re-master the final audio to the preset loudness and true-peak ceiling, then render it again.',
  },
  'CR-E7604': {
    severity: 'error',
    title: 'Check browser session failed',
    hint: 'Run bash setup.sh so HyperFrames has a Chrome browser, then run cutroom check again.',
  },
  'CR-E7605': {
    severity: 'error',
    title: 'Render media audit could not run',
    hint: 'Check the rendered final is a complete media file and ffmpeg is installed, then run check again.',
  },
  // Reel guards, framing QA and still parity (E77xx, registered by P7.13).
  'CR-E7701': {
    severity: 'error',
    title: 'Reel line has no usable in and out frame',
    hint: 'Give the line an in frame before its out frame so layout, cues and sound can anchor to it.',
  },
  'CR-E7702': {
    severity: 'error',
    title: 'Reel line has no camera layout',
    hint: 'Set a layout such as F or S on a shot of the line.',
  },
  'CR-E7703': {
    severity: 'error',
    title: 'Reel line has no graphic block',
    hint: 'Place a graphic block cue on the line.',
  },
  'CR-E7704': {
    severity: 'error',
    title: 'Reel line has no motion',
    hint: 'Add a motion effect, such as a pop direction, to the cue on the line.',
  },
  'CR-E7705': {
    severity: 'error',
    title: 'Reel line has no sound cue',
    hint: 'Anchor a sound effect from sound.sfx to the line.',
  },
  'CR-E7706': {
    severity: 'error',
    title: 'Reel line has neither a caption nor a kinetic block',
    hint: 'Place a caption or kinetic cue on the line, or add caption overrides for it.',
  },
  'CR-E7707': {
    severity: 'error',
    title: 'Graphic block placed with no variables',
    hint: 'Give the block cue the variable values its manifest needs.',
  },
  'CR-E7708': {
    severity: 'error',
    title: 'Reel folder ships its own render.mjs renderer',
    hint: 'Delete render.mjs from the reel folder and render through the shared Cutroom pipeline with cutroom run.',
  },
  'CR-E7709': {
    severity: 'error',
    title: 'Rendered final has no review sign-off',
    hint: 'Approve the draft in review_notes.json before its render counts as final.',
  },
  'CR-E7710': {
    severity: 'error',
    title: 'Block covers the person matte',
    hint: 'Move the block clear of the person so its box covers at most 0.1 of the matte.',
  },
  'CR-E7711': {
    severity: 'error',
    title: 'Labels overlap each other',
    hint: 'Move one label so the labels no longer share pixels.',
  },
  'CR-E7712': {
    severity: 'error',
    title: 'Label overlaps a panel',
    hint: 'Move the label off the panel, or move the panel clear of the label.',
  },
  'CR-E7713': {
    severity: 'error',
    title: 'Label text is under 36px',
    hint: 'Raise the label font size to at least 36px, or shorten its text so the larger size fits.',
  },
  'CR-E7714': {
    severity: 'error',
    title: 'Panel text is under 32px',
    hint: 'Raise the panel font size to at least 32px, or shorten its text so the larger size fits.',
  },
  'CR-E7715': {
    severity: 'error',
    title: 'Graphic band fills under half its safe zone',
    hint: 'Widen or lengthen the graphic band so it fills at least half of its safe zone.',
  },
  'CR-E7716': {
    severity: 'error',
    title: 'Caption is too close under the lower lip',
    hint: 'Move the caption down so it starts at least 30px below the lower lip.',
  },
  'CR-E7717': {
    severity: 'error',
    title: 'Panel is too close above the head top',
    hint: 'Move the panel up so it ends at least 40px above the head top.',
  },
  'CR-E7718': {
    severity: 'error',
    title: 'One layout is measured at two matte scales',
    hint: 'Render every shot of the layout at the single matte scale first seen.',
  },
  'CR-E7719': {
    severity: 'error',
    title: 'Reel uses more than one background treatment',
    hint: 'Keep one background treatment for the whole reel.',
  },
  'CR-E7720': {
    severity: 'error',
    title: 'Consecutive takes splice at the same punch zoom',
    hint: 'Reframe one take wide or at a different zoom so the splice changes size.',
  },
  'CR-E7721': {
    severity: 'error',
    title: 'Frame 0 is not at full scale',
    hint: 'Start the reel at scale 1 on frame 0 so the opening matches the layout size.',
  },
  'CR-E7722': {
    severity: 'error',
    title: 'Static hold is longer than 3 seconds',
    hint: 'Move, cut, or animate the held element within 3 seconds of its start.',
  },
  'CR-E7723': {
    severity: 'error',
    title: 'Motion jerk spikes',
    hint: 'Ease the motion instead of teleporting or stopping in one frame.',
  },
  'CR-E7724': {
    severity: 'error',
    title: 'Caption number is never spoken',
    hint: 'Speak the number in the line, or remove it from the caption text.',
  },
  'CR-E7725': {
    severity: 'error',
    title: 'Cue starts inside the last 150ms before a cut',
    hint: 'Move the cue to start at least 150ms before the cut, or anchor it after the cut.',
  },
  'CR-E7726': {
    severity: 'error',
    title: 'No caption highlights a word',
    hint: 'Highlight the keyword of at least one caption line with the preset highlight swatches.',
  },
  'CR-E7727': {
    severity: 'error',
    title: 'Picture layer follows audio outside its picture window',
    hint: 'Clamp the picture layer to the picture window; let only front captions follow the audio lead or tail.',
  },
  'CR-E7728': {
    severity: 'error',
    title: 'Still differs from its video frame',
    hint: 'Re-capture the still from the rendered final at this frame, or fix the render so the video shows what the still promised.',
  },
  'CR-E7729': {
    severity: 'error',
    title: 'Check browser crashed during still capture',
    hint: 'Run bash setup.sh so HyperFrames has a working Chrome browser, then run cutroom check again; missing stills are never skipped silently.',
  },
  // Issue store errors (E47xx, registered by P7.09).
  'CR-E4701': {
    severity: 'error',
    title: 'Issue store is corrupt',
    hint: 'Open the issues file at the reported line, fix or remove the unreadable line, then run the command again.',
  },
  'CR-E4702': {
    severity: 'error',
    title: 'Issue store operation failed',
    hint: 'Check the .cutroom folder in the workspace is writable and has enough free space, then run again.',
  },
  'CR-E4703': {
    severity: 'error',
    title: 'Invalid issue event',
    hint: 'Fix the named field so the event matches the issue event schema, then run the command again.',
  },
  // Feedback store errors (E47xx, registered by P7.10).
  'CR-E4704': {
    severity: 'error',
    title: 'Feedback store is corrupt',
    hint: 'Open the feedback file at the reported line, fix or remove the unreadable line, then run the command again.',
  },
  'CR-E4705': {
    severity: 'error',
    title: 'Feedback store operation failed',
    hint: 'Check the .cutroom folder in the workspace is writable and has enough free space, then run again.',
  },
  'CR-E4706': {
    severity: 'error',
    title: 'Invalid feedback event',
    hint: 'Fix the named field so the event matches the feedback event schema, then run the command again.',
  },
  // Migrate part 2 (E82xx errors and W82xx warning, registered by P7.06).
  'CR-E8202': {
    severity: 'error',
    title: 'Old timeline input is invalid',
    hint: 'Fix timeline.json so it is valid JSON with segment ids and frame ranges, or remove it.',
  },
  'CR-W8201': {
    severity: 'warning',
    title: 'Legacy placement has no series block mapping',
    hint: 'Add cues for the legacy placement in the edit, or keep the old stage render for it.',
  },
  // MCP server and scoped tools (E81xx, registered by P7.04).
  'CR-E8101': {
    severity: 'error',
    title: 'Path is outside the scoped edit',
    hint: 'Pass a path inside the edit folder given to cutroom mcp --edit, or start the server without --edit.',
  },
  'CR-E8102': {
    severity: 'error',
    title: 'Write is outside the station files',
    hint: 'A station may change only edit.yaml, script.yaml, edit/choices.json, edit/segments.yaml and caption overrides.',
  },
  'CR-E8103': {
    severity: 'error',
    title: 'Mutating tool needs confirm',
    hint: 'Call the tool again with confirm: true after checking what it writes.',
  },
  'CR-E8104': {
    severity: 'error',
    title: 'The command behind the tool failed',
    hint: 'Read the finding in the envelope, fix the edit, then call the tool again.',
  },
  // Interchange writers (E83xx, registered by P7.05).
  'CR-E8301': {
    severity: 'error',
    title: 'Timeline cannot be written in the requested interchange format',
    hint: 'Export another format, or split the cut so it fits the format limit named in the message, then try again.',
  },
  // Cut-only export warnings (W83xx, registered by P7.05).
  'CR-W8301': {
    severity: 'warning',
    title: 'Effects are not in the cut-only export',
    hint: 'Re-apply the effects in your editor after importing, or keep that work in Cutroom.',
  },
  'CR-W8302': {
    severity: 'warning',
    title: 'Retiming is not in the cut-only export',
    hint: 'Re-apply the speed change in your editor after importing, or keep that work in Cutroom.',
  },
  'CR-W8303': {
    severity: 'warning',
    title: 'Adjustment segments are not in the cut-only export',
    hint: 'Re-apply the adjustment in your editor after importing, or keep that work in Cutroom.',
  },
  'CR-W8304': {
    severity: 'warning',
    title: 'Generators are not in the cut-only export',
    hint: 'Import the cut and re-add the graphic in your editor, or export the finished render from Cutroom.',
  },
  // <<< P7 end.

  // >>> P8 begin: engines, bench, CPU runtimes, render profiles, chunked render.
  //   Reserved: CR-E92xx engine registry, bench and CPU runtimes, CR-E66xx render profiles and
  //   chunked render.
  'CR-E6601': {
    severity: 'error',
    title: 'Invalid render profile settings',
    hint: 'Pass the profile target width and height together, or pass neither and let the profile derive the size.',
  },
  'CR-E6602': {
    severity: 'error',
    title: 'Render profile output does not match the plan',
    hint: 'Re-run the render so it is encoded again at the profile size with the exact planned frame count.',
  },
  // Host GPU queue codes (E923x, registered by P8.14 for
  // `cutroom gpu submit|status|drain` in media/src/gpu-queue.ts).
  'CR-E9230': {
    severity: 'error',
    title: 'GPU queue job is invalid or unsafe',
    hint: 'Submit only an allowlisted GPU job kind (matte, transcribe, depth or segment) with typed params and workspace-relative paths; never put a shell command in a GPU job.',
  },
  'CR-E9231': {
    severity: 'error',
    title: 'GPU queue file could not be read or written',
    hint: 'Check the queue file path at .cutroom/gpu-queue.jsonl and its permissions, then run the command again.',
  },
  'CR-E9232': {
    severity: 'error',
    title: 'GPU queue job failed to run',
    hint: 'Read the job failure finding in cutroom gpu status, fix the tool or its inputs, then submit the job again.',
  },
  // <<< P8 end.

  // >>> P9 begin: database, server API, accounts, scheduler, workers, media store, stations.
  //   Reserved: CR-E94xx database and migrations, CR-E95xx server API, accounts, roles and events,
  //   CR-E96xx scheduler, workers, uploads, media store, intake and stations. Route handlers that
  //   are not built yet raise CR-E0001 (NOT_IMPLEMENTED_CODE), not CR-E9001, which is the doctor's
  //   missing-tool code.
  'CR-E9501': {
    severity: 'error',
    title: 'Sign-in required',
    hint: 'Sign in at POST /api/auth/login, then send the session cookie with the request.',
  },
  'CR-E9502': {
    severity: 'error',
    title: 'Role too low for this route',
    hint: 'Ask a project owner or admin to raise your role, or use a route your role allows.',
  },
  'CR-E9503': {
    severity: 'error',
    title: 'Sign-in failed.',
    hint: 'Check the account name and password, then sign in again.',
  },
  'CR-E9504': {
    severity: 'error',
    title: 'Too many failed sign-in attempts',
    hint: 'Wait for the lockout window to pass, then sign in again.',
  },
  'CR-E9505': {
    severity: 'error',
    title: 'Invalid request',
    hint: 'Fix the request field named in the message and send the request again.',
  },
  'CR-E9506': {
    severity: 'error',
    title: 'CSRF token missing or wrong',
    hint: 'Send the csrfToken from sign-in in the x-csrf-token header with mutating requests.',
  },
  'CR-E9507': {
    severity: 'error',
    title: 'User not found',
    hint: 'Run cutroom user list to see the account names that exist.',
  },
  'CR-E9508': {
    severity: 'error',
    title: 'User already exists',
    hint: 'Pick another name, or change the password with cutroom user password <name>.',
  },
  'CR-E9509': {
    severity: 'error',
    title: 'Route not found',
    hint: 'Check the path against GET /api/openapi.json.',
  },
  'CR-E9510': {
    severity: 'error',
    title: 'Accounts file is unreadable or corrupt',
    hint: 'Fix the accounts file named in the message or remove it, then recreate accounts with cutroom user add.',
  },
  'CR-E9511': {
    severity: 'error',
    title: 'Accounts file lock timed out',
    hint: 'Stop the process holding the accounts lock named in the message, or remove that lock file if the process is gone, then run again.',
  },
  'CR-E9512': {
    severity: 'error',
    title: 'Invalid Last-Event-ID',
    hint: 'Send the numeric id of the last event received in the Last-Event-ID header, or omit the header to start live.',
  },
  'CR-E9513': {
    severity: 'error',
    title: 'Sync server did not accept the data',
    hint: 'Check the server address and CUTROOM_TOKEN, then run the sync again; unacknowledged events stay unsent.',
  },
  'CR-E9514': {
    severity: 'error',
    title: 'Sync file is unreadable or corrupt',
    hint: 'Fix the line named in the message in the sync file, or remove that line, then run the sync again.',
  },
  'CR-E9515': {
    severity: 'error',
    title: 'Sync event id already belongs to another author',
    hint: 'Push the event with the account that first sent it, or fix the event id in the sync file and push again.',
  },
  'CR-E9601': {
    severity: 'error',
    title: 'Job failed after 3 attempts',
    hint: 'Open the issue event named in the finding, fix the cause, then requeue the job from the Queue page if it is still needed.',
  },
  'CR-E9602': {
    severity: 'error',
    title: 'Scheduler configuration is invalid',
    hint: 'Fix the named scheduler setting (pool slots, pressure thresholds or bench estimate), then restart cutroom serve.',
  },
  'CR-E9603': {
    severity: 'error',
    title: 'Worker job or configuration is invalid',
    hint: 'Fix the named job payload field or worker setting (pool, slots, edit id, or the database URL environment variable), then requeue the job.',
  },
  'CR-E9604': {
    severity: 'error',
    title: 'Worker could not mirror run state',
    hint: 'Check the database connection and retry the mirror from the run record; the job outcome itself was still recorded.',
  },
  // P9.06 media store and uploads.
  'CR-E9610': {
    severity: 'error',
    title: 'Media object not found',
    hint: 'Check the SHA-256 against the completed upload that stored the object, then read the media again.',
  },
  'CR-E9611': {
    severity: 'error',
    title: 'Range not satisfiable',
    hint: 'Ask for a byte range inside the object, for example bytes=0-999 for a 1000 byte object.',
  },
  'CR-E9612': {
    severity: 'error',
    title: 'Invalid media request',
    hint: 'Send one bytes range such as bytes=100-199 and a 64 character lowercase SHA-256.',
  },
  'CR-E9613': {
    severity: 'error',
    title: 'Not enough free disk above the reserve',
    hint: 'Free disk space or lower disk_reserve_gb in factory.yaml, then declare the upload or job again.',
  },
  'CR-E9614': {
    severity: 'error',
    title: 'Upload session not found',
    hint: 'Declare the upload again with POST /api/uploads and use the tusId it returns.',
  },
  'CR-E9615': {
    severity: 'error',
    title: 'Upload offset mismatch',
    hint: 'Send HEAD to the tus URL to learn the confirmed offset, then resume the chunk at that offset.',
  },
  'CR-E9616': {
    severity: 'error',
    title: 'Chunk checksum mismatch',
    hint: 'Resend the chunk unchanged with its sha1 or sha256 Upload-Checksum header; a bad chunk is never written.',
  },
  'CR-E9617': {
    severity: 'error',
    title: 'Upload size does not match the declared length',
    hint: 'Declare the exact byte length with POST /api/uploads and send no more bytes than that length.',
  },
  'CR-E9618': {
    severity: 'error',
    title: 'Media storage failed',
    hint: 'Check the media disk named in the message for space and permission errors, then retry.',
  },
  'CR-E9619': {
    severity: 'error',
    title: 'Upload is not receiving chunks',
    hint: 'Head the tus URL to see its offset, or declare a new upload if this one finished or was cancelled.',
  },
  // P9.09 stations, holds, notes and invalidation.
  'CR-E9620': {
    severity: 'error',
    title: 'Station not found',
    hint: 'Run cutroom station status <edit> --server <url> to list the station ids of the edit, then retry.',
  },
  'CR-E9621': {
    severity: 'error',
    title: 'Station state does not allow this change',
    hint: 'Read the station state named in the message, then send only the change that state allows (for example approve only a station awaiting approval).',
  },
  'CR-E9622': {
    severity: 'error',
    title: 'Another person holds this station',
    hint: 'Wait for the holder named in the message to release the station, or take the hold over from the app once it expires after 10 idle minutes.',
  },
  'CR-E9623': {
    severity: 'error',
    title: 'Direct change conflicts with an earlier change',
    hint: 'Read the earlier change named in the message, then send the change again with confirm set to true to keep yours.',
  },
  'CR-E9624': {
    severity: 'error',
    title: 'Edit not found',
    hint: 'Check the edit id against the edit list, then retry with a known edit id.',
  },
  'CR-E9625': {
    severity: 'error',
    title: 'Invalid station request',
    hint: 'Fix the field named in the message (a note scope field, a direct-change target, or the station line) and send the request again.',
  },
  // P9.13 versions, formats, export and pull/push.
  'CR-E9630': {
    severity: 'error',
    title: 'Version not found',
    hint: 'List the versions of the edit or format, then retry with a known version id.',
  },
  'CR-E9631': {
    severity: 'error',
    title: 'Push base version is stale',
    hint: 'Pull the edit again, reapply your changes, then push the new base version.',
  },
  'CR-E9632': {
    severity: 'error',
    title: 'Invalid version request',
    hint: 'Fix the named field: pass a non-empty reason and a valid author, and undo a version that has a parent.',
  },
  'CR-E9633': {
    severity: 'error',
    title: 'Format not found',
    hint: 'List formats with GET /api/formats, then retry with a known format id.',
  },
  'CR-E9634': {
    severity: 'error',
    title: 'Export or import folder could not be read or written',
    hint: 'Check the folder path and its permissions, fix any invalid exported file, then run the command again.',
  },
  'CR-E9635': {
    severity: 'error',
    title: 'Git mirror export failed',
    hint: 'Point export.git_mirror at a writable git working tree and check its origin remote, or leave it null to skip the mirror.',
  },
  'CR-E9636': {
    severity: 'error',
    title: 'Pulled edit folder not found or ambiguous',
    hint: 'Pull one edit with cutroom pull <edit-id> <dir>, then push that edit folder or workspace folder.',
  },
  'CR-E9637': {
    severity: 'error',
    title: 'Format import file is invalid',
    hint: 'Fix the named format file (preset, golden set or folder name) so it matches the layout in spec section 1.1, then run the import again.',
  },
  'CR-E9638': {
    severity: 'error',
    title: 'Playbook shape is invalid',
    hint: 'Group the playbook rules under one heading per station on the format station line, cite (source: ...) on every rule, and give every station a rubric section, then run the import again.',
  },
  // P9.11 projects, members, inbox and daily limits.
  'CR-E9640': {
    severity: 'error',
    title: 'Project not found',
    hint: 'Run cutroom project list --server <url> to see the project ids you belong to, then retry.',
  },
  'CR-E9641': {
    severity: 'error',
    title: 'Invalid project request',
    hint: 'Fix the field named in the message (project name, daily slot limit, member or assignee) and send the request again.',
  },
  'CR-E9642': {
    severity: 'error',
    title: 'Project role too low',
    hint: 'Ask a project owner to add or raise the membership named in the message, then retry.',
  },
  'CR-E9643': {
    severity: 'error',
    title: 'Edit not found in any project',
    hint: 'Check the edit id against the edit list, then retry with a known edit id.',
  },
  // <<< P9 end.

  // >>> P10 begin: the factory web app.
  //   Reserved: CR-E97xx app-side checks the server reports (the app itself shows server findings).
  'CR-E9701': {
    severity: 'error',
    title: 'The app could not complete the request',
    hint: 'Check the connection, then try again.',
  },
  // <<< P10 end.

  // >>> P12 begin: agents on the server.
  //   Reserved: CR-E93xx agent runner, adapters, sandbox, ladder and budgets.
  'CR-E9301': {
    severity: 'error',
    title: 'Agent changed a file outside its station',
    hint: "Change only the station's allowed files (edit.yaml, script.yaml, edit/choices.json, edit/segments.yaml, caption overrides).",
  },
  // Action registry codes (E93xx, registered by P12.08).
  'CR-E9350': {
    severity: 'error',
    title: 'Unknown action',
    hint: 'Run cutroom action with no name to list the registry action names.',
  },
  'CR-E9351': {
    severity: 'error',
    title: 'Invalid action input',
    hint: 'Fix the input named in the finding to match the action schema from GET /api/actions.',
  },
  'CR-E9352': {
    severity: 'error',
    title: 'Action role is too low',
    hint: 'Ask a member of the project with the minimum role the action names.',
  },
  'CR-E9353': {
    severity: 'error',
    title: 'Action is not allowed for an agent',
    hint: 'Let a person approve a station, request changes or decide a proposal.',
  },
  'CR-E9354': {
    severity: 'error',
    title: "Action needs a person's confirmation",
    hint: 'Ask a person to confirm the action before it runs.',
  },
  'CR-E9355': {
    severity: 'error',
    title: 'Action confirmation is not valid',
    hint: 'Confirm a proposed destructive or publish action that is still waiting.',
  },
  'CR-E9356': {
    severity: 'error',
    title: 'Action could not run',
    hint: 'Read the message in the finding, fix the action plan or its target, then try again.',
  },
  // <<< P12 end.

  // >>> P13 begin: feedback, judge, issues audit, learning pass, proposals, metrics.
  //   Reserved: CR-E98xx feedback events on the server, judge, issues audit, learning pass, replay
  //   and proposals.
  'CR-E9801': {
    severity: 'error',
    title: 'Judge output is invalid',
    hint: 'Return one JSON object with score from 0 to 10 and problems naming startFrame, endFrame and the rule each breaks.',
  },
  'CR-E9802': {
    severity: 'error',
    title: 'The judge found a problem in the draft',
    hint: 'Fix what breaks the playbook rule named in the finding, then draft the station again.',
  },
  'CR-E9803': {
    severity: 'error',
    title: 'The replay test request is invalid',
    hint: 'Replay a preset, playbook, skill or judge-rubric proposal that names its format and affected station, with a positive whole edit limit.',
  },
  'CR-E9804': {
    severity: 'error',
    title: 'The proposal has no replay evaluations',
    hint: 'Run the replay test for this proposal and review its numbers before approving it.',
  },
  // Triage output validation (CR-E9805, registered by P13.04).
  'CR-E9805': {
    severity: 'error',
    title: 'Triage agent output is invalid',
    hint: 'Reply with one JSON object matching the triage bundle contract: group every issue once, give canonical merge suggestions, and draft one task with a failing edit for each fix candidate.',
  },
  'CR-E9806': {
    severity: 'error',
    title: 'The replay test failed',
    hint: 'Check the station runner, judge port and approved edit inputs, then run the replay test again.',
  },
  // Issues audit and verdicts (CR-E9807 to CR-E9810, registered by P13.03).
  'CR-E9807': {
    severity: 'error',
    title: 'Issue not found',
    hint: 'Run cutroom issues audit or cutroom issues list to see the existing issue ids, then pass a matching id.',
  },
  'CR-E9808': {
    severity: 'error',
    title: 'Issue request is invalid',
    hint: 'Fix the named field: a wontfix verdict needs a reason, a duplicate needs a different primary issue, and fixed needs a commit and a regression test path.',
  },
  'CR-E9809': {
    severity: 'error',
    title: 'Idea issue needs the owner verdict',
    hint: 'Ask a project owner to decide this idea; agents never apply ideas alone.',
  },
  'CR-E9810': {
    severity: 'error',
    title: 'Issue audit request failed',
    hint: 'Pass --server with the factory server URL, set CUTROOM_TOKEN for a signed-in account with viewer access, and check the server is reachable.',
  },
  // <<< P13 end.

  // >>> P14 begin: YouTube kind, self-hosting, extensions, genericity check, clip finder.
  //   Reserved: CR-E99xx extensions, genericity check, self-host and soak; YouTube and clips reuse
  //   their node ranges.
  'CR-E9901': {
    severity: 'error',
    title: 'Extension configuration or module is invalid',
    hint: 'Fix the extensions entry in factory.yaml to name a package that exports an extension with a name, declared points and a register function.',
  },
  'CR-E9902': {
    severity: 'error',
    title: 'Extension registration was refused',
    hint: 'Register only the extension points the extension declared, once per point, at an API version this Cutroom supports.',
  },
  'CR-E9903': {
    severity: 'error',
    title: 'Storage backend operation failed',
    hint: 'Check the storage endpoint, bucket and credentials named in the finding, then retry.',
  },
  'CR-E9904': {
    severity: 'error',
    title: 'Theme is invalid',
    hint: 'Fix the theme token, font or language named in the finding; color tokens need hex values with enough contrast.',
  },
  // <<< P14 end.
};
