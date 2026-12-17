import type { FindingRegistryEntry } from './types.js';

/** One slice of the finding-code registry, split by code range. */
export const FINDINGS_PART_2: Record<string, FindingRegistryEntry> = {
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
    hint: 'Replace Math.random, Date.now, new Date, Date(), or performance.now in the composition with a value derived from the installed Cutwright frame, or with the seeded runtime random stream (random(seed) returns a stream function).',
  },
  'CR-E6103': {
    severity: 'error',
    title: 'Invalid runtime argument',
    hint: 'Fix the argument named in the message to a finite, in-range value, then call the helper again.',
  },
  'CR-E6104': {
    severity: 'error',
    title: 'Runtime lookup failed',
    hint: 'Check the data installed with installCutwrightRuntime (words, markers, camera) and fix the segment id, marker name, or frame named in the message.',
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
    hint: 'Use a block name from cutwright blocks list in the cue block key.',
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
    hint: 'Add an asset_sources entry in edit.yaml with url, author, licence and credit, or fetch the asset with cutwright sound fetch.',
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
    hint: 'Check the edit folder is writable and no other Cutwright process holds the review notes lock, then run again.',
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
    hint: 'Run bash setup.sh so HyperFrames has a Chrome browser, then run cutwright check again.',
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
    hint: 'Delete render.mjs from the reel folder and render through the shared Cutwright pipeline with cutwright run.',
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
    hint: 'Run bash setup.sh so HyperFrames has a working Chrome browser, then run cutwright check again; missing stills are never skipped silently.',
  },
};
