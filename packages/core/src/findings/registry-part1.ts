import type { FindingRegistryEntry } from './types.js';

/** One slice of the finding-code registry, split by code range. */
export const FINDINGS_PART_1: Record<string, FindingRegistryEntry> = {
  // Internal errors (E0xxx).
  'CR-E0001': {
    severity: 'error',
    title: 'Not implemented yet',
    hint: 'This part of Cutwright is not implemented yet; check the task that owns it.',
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
    hint: 'Pick another engine for this node, or rerun cutwright bench and fix the engine quality first.',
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
    hint: 'Run cutwright sound search again and fetch an id it printed, or save the search results and pass --from.',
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
    hint: 'Check the video file and any labels file, then run cutwright reference measure again.',
  },
  // B-roll library codes (E215x, registered by P7.12).
  'CR-E2150': {
    severity: 'error',
    title: 'B-roll index failed',
    hint: 'Run cutwright broll index with folders that exist, then run again.',
  },
  'CR-E2151': {
    severity: 'error',
    title: 'B-roll search has nothing to search',
    hint: 'Run cutwright broll index <folders> first, or pass --folder <dir> to this search.',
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
    hint: 'Delete the run state file under .cutwright/runs and run again; completed nodes rerun from the cache.',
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
    hint: 'Stop the other picks server (cutwright picks --status shows it), then run cutwright picks --open again.',
  },
  'CR-I4301': {
    severity: 'info',
    title: 'Stale lock taken over',
    hint: 'Nothing to fix; the lock belonged to a process that is no longer running.',
  },
  // Human-gate info (I43xx, registered by P3.09 for `cutwright run` exit 3).
  'CR-I4307': {
    severity: 'info',
    title: 'Run is waiting for a human',
    hint: 'Complete the gate named in the finding, then run the command again.',
  },
  // Story pass-through and camera warnings (W43xx, registered by the
  // P3.09 fix round for `cutwright run` on stories).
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
    hint: 'Use a node kind that Cutwright implements, or implement the missing kind first.',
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
    hint: 'Run cutwright cache prune to remove the corrupt entry, then run again.',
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
    hint: 'Run cutwright <command> --help for the exact arguments and flags.',
  },
  'CR-E8002': {
    severity: 'error',
    title: 'Path not found',
    hint: 'Check the path, or pass --workspace <dir> for the workspace folder.',
  },
  'CR-E8003': {
    severity: 'error',
    title: 'Workspace already exists',
    hint: 'Choose another folder, or run cutwright lint in the folder that already has a workspace.',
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
    hint: 'Run cutwright skills install for this agent and scope to update the installed Cutwright skills.',
  },
  // Machine and doctor errors (E9xxx).
  'CR-E9001': {
    severity: 'error',
    title: 'Required tool is missing or too old',
    hint: 'Install the tool with the command in the finding, then run cutwright doctor again.',
  },
  'CR-E9002': {
    severity: 'error',
    title: 'Doctor check could not run',
    hint: 'Run bash setup.sh --check-only --json yourself and fix the reported problem.',
  },
  'CR-I9001': {
    severity: 'info',
    title: 'Optional tool is not available',
    hint: 'Install it only if you need it; Cutwright has a CPU fallback without it.',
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
    hint: 'Install Node.js with the install command in the finding, then run cutwright doctor again.',
  },
  'CR-E9111': {
    severity: 'error',
    title: 'pnpm is missing or below the required minimum',
    hint: 'Install pnpm with the install command in the finding, then run cutwright doctor again.',
  },
  'CR-E9112': {
    severity: 'error',
    title: 'uv is missing or below the required minimum',
    hint: 'Install uv with the install command in the finding, then run cutwright doctor again.',
  },
  'CR-E9113': {
    severity: 'error',
    title: 'Python environments do not match uv.lock',
    hint: 'Run uv sync --all-packages in the py/ directory, or run cutwright doctor --fix.',
  },
  'CR-E9114': {
    severity: 'error',
    title: 'ffmpeg is missing or below the required minimum',
    hint: 'Install ffmpeg with the install command in the finding, then run cutwright doctor again.',
  },
  'CR-E9115': {
    severity: 'error',
    title: 'ffmpeg is missing a required encoder',
    hint: 'Install an ffmpeg build that provides libx264, libvpx-vp9, aac and prores_ks, then run cutwright doctor again.',
  },
  'CR-E9116': {
    severity: 'error',
    title: 'HyperFrames is missing or not the pinned version',
    hint: 'Run pnpm install --frozen-lockfile in the repo root, or run cutwright doctor --fix.',
  },
  'CR-E9117': {
    severity: 'error',
    title: 'The HyperFrames headless browser does not launch',
    hint: 'Run pnpm --filter @cutwright/render exec hyperframes browser ensure to download the headless browser.',
  },
  'CR-E9118': {
    severity: 'error',
    title: 'A pinned font is missing or has the wrong hash',
    hint: 'Run bash setup.sh --fonts-only to fetch the pinned fonts, or run cutwright doctor --fix.',
  },
  'CR-W9119': {
    severity: 'warning',
    title: 'No NVIDIA GPU driver is available',
    hint: 'Install NVIDIA drivers only if you need the GPU; GPU work falls back to the CPU without one.',
  },
  'CR-W9120': {
    severity: 'warning',
    title: 'Torch CUDA is unavailable in the matte environment',
    hint: 'Run uv sync --extra ml in py/tools/mattehq, or run cutwright doctor --fix; matte falls back to the CPU meanwhile.',
  },
  'CR-W9121': {
    severity: 'warning',
    title: 'Systemd user scopes are unavailable',
    hint: 'Nothing to fix on hosts without systemd user scopes; memory caps fall back to prlimit.',
  },
  'CR-E9122': {
    severity: 'error',
    title: 'No memory cap mechanism works on this machine',
    hint: 'Install systemd and util-linux on Ubuntu, then run cutwright doctor again.',
  },
  'CR-E9123': {
    severity: 'error',
    title: 'Free disk space is below the doctor minimum',
    hint: 'Free disk space, for example by pruning the Cutwright cache, then run cutwright doctor again.',
  },
  'CR-W9124': {
    severity: 'warning',
    title: 'The Cutwright cache is over its size limit',
    hint: 'Run cutwright cache prune --max-size 20G --yes to prune the cache to its limit.',
  },
  'CR-E9125': {
    severity: 'error',
    title: 'A lock directory cannot be created or written',
    hint: 'Create the lock directories named in the finding and make them writable, then run cutwright doctor again.',
  },
  'CR-W9126': {
    severity: 'warning',
    title: 'OPENROUTER_API_KEY is not set',
    hint: 'Set OPENROUTER_API_KEY in the environment or in the repo .env file; local transcription engines need no key.',
  },
  'CR-E9127': {
    severity: 'error',
    title: 'HyperFrames telemetry is not switched off',
    hint: 'Check that Cutwright passes HYPERFRAMES_NO_TELEMETRY=1 and DO_NOT_TRACK=1 in every HyperFrames child environment, then run cutwright doctor again.',
  },
  // Bench data and report errors (E92xx, registered by P8.02 for
  // `cutwright bench` in core/src/bench).
  'CR-E9220': {
    severity: 'error',
    title: 'Bench fixture or report data is invalid',
    hint: 'Fix bench/fixtures.yaml or delete the invalid bench report, then run cutwright bench again.',
  },
  'CR-E9221': {
    severity: 'error',
    title: 'Bench report could not be written',
    hint: 'Check the bench folder path and its permissions, then run cutwright bench again.',
  },
};
