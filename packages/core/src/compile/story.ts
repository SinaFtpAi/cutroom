/**
 * One entry of a declared compiler graph: a node id template and the
 * node kind registered under that name.
 *
 * An id containing the `source-A` placeholder expands once per footage
 * source of the edit (`ingest:source-A` becomes `ingest:source-<id>`),
 * so the per-source nodes of architecture section 5 are declared once
 * here instead of once per source.
 */
export interface CompileShapeEntry {
  /** Node id template; `source-A` is replaced per source id. */
  id: string;
  /** Node kind name, referenced by name until its task implements it. */
  kind: string;
}

/**
 * The declared story graph (architecture section 5), as data.
 *
 * A story skips `match-takes`, `picks`, `matte` and `head-track` unless
 * turned on (see `declaredShape` in `../compile.ts`), so this base list
 * goes straight from alignment to the cut plan and from the base to the
 * camera. `proxy` is registered as planned but belongs to no declared
 * graph in v0: it joins when a source needs a proxy (P2 and later).
 *
 * Task P3.08 fills the tail of this v0 list with the story pipeline
 * finish: `audio-chain` (per-shot highpass and fades, concat, two-pass
 * loudnorm) replaces the planned `mix` and `loudness` steps, and
 * `encode-final` (the story delivery profile, burning libass captions
 * when the preset engine asks for them) replaces the planned `encode`
 * step. The reel shape derives from this list but keeps its own
 * `mix`/`loudness`/`encode` tail (task P3.08 review, finding 8) until
 * the reel encode work (P6) splits the finishes deliberately.
 *
 * The `compose-layers`/`render-layer`/`composite` entries are the
 * HyperFrames caption path only: `declaredShape` in `../compile.ts`
 * drops them for any non-hyperframes engine, because a libass story
 * burns its ASS script at `encode-final` and must not stop at the
 * planned compose kinds first (task P3.08 review round 2, finding
 * 5). This list stays the declared base graph either way.
 *
 * `finish` (task P6.11) sits after the grade and before the base, and
 * `declaredShape` keeps it only when the preset sets a `look.finish`
 * key, so a plan without a finish look is unchanged. `overlay` sits
 * after the captions (architecture section 5), and `declaredShape`
 * keeps it only when the edit names a card in its `overlay` block
 * (task P6.09 fix round, finding 3), so a plan without a card is
 * unchanged too.
 */
export const compileStoryShape: readonly CompileShapeEntry[] = [
  { id: 'ingest:source-A', kind: 'ingest' },
  { id: 'transcribe:source-A', kind: 'transcribe' },
  { id: 'align:source-A', kind: 'align' },
  { id: 'cut-plan', kind: 'cut-plan' },
  { id: 'cut-reel', kind: 'cut-reel' },
  { id: 'punch', kind: 'punch' },
  { id: 'voice-clean', kind: 'voice-clean' },
  { id: 'voice-enhance', kind: 'voice-enhance' },
  { id: 'tighten', kind: 'tighten' },
  { id: 'grade', kind: 'grade' },
  { id: 'finish', kind: 'finish' },
  { id: 'base', kind: 'base' },
  { id: 'camera', kind: 'camera' },
  { id: 'reframe', kind: 'reframe' },
  { id: 'captions', kind: 'captions' },
  { id: 'overlay', kind: 'overlay' },
  { id: 'cues', kind: 'cues' },
  { id: 'compose-layers', kind: 'compose-layers' },
  { id: 'render-layer', kind: 'render-layer' },
  { id: 'composite', kind: 'composite' },
  { id: 'music', kind: 'music' },
  { id: 'sfx', kind: 'sfx' },
  { id: 'audio-chain', kind: 'audio-chain' },
  { id: 'encode-final', kind: 'encode-final' },
  { id: 'export-qa', kind: 'export-qa' },
  { id: 'cue-qa', kind: 'cue-qa' },
  { id: 'stills', kind: 'stills' },
  { id: 'contact-sheet', kind: 'contact-sheet' },
  { id: 'cover', kind: 'cover' },
  { id: 'review-pack', kind: 'review-pack' },
];
