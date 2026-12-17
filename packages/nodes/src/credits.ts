import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import { runBridgeNode } from '@cutwright/bridge';
import { CutwrightError, finding } from '@cutwright/core';
import type { Asset, Finding, NodeContext, NodeKind } from '@cutwright/core';
import { z } from 'zod';

import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * Asset sources and credits (task P6.10, feature F-59).
 *
 * Every non-footage asset an edit uses (music, SFX, b-roll, images,
 * fonts, registry items) must carry a source record: the page it came
 * from, its author, its licence and the credit line to publish. This
 * module is the QA gate and the credits writer for those records:
 * {@link checkAssetSources} fails an asset with no record, an
 * incomplete record, or a licence outside the allowed list it is run
 * with (default allowed: CC0, CC BY and own work), each time with the
 * exact fix in the hint, and {@link buildCreditsText} writes the surviving records
 * as the `credits.txt` lines of the final. The `credits` node kind
 * runs that check at the end of a pipeline and stamps the file as a
 * `report` asset; a failed check refuses before any file is written,
 * so no half-written credits file survives.
 *
 * `cutwright sound search` and `cutwright sound fetch` (in the CLI
 * package) talk to the Python `openverse` tool through
 * {@link runOpenverseBridge}: the CLI package declares no bridge
 * dependency of its own, and this package already wires every bridge
 * tool, so the runner is re-exported here instead of widening the
 * CLI's dependency list for one command pair.
 */

/**
 * Memory cap for one credits run, in megabytes: the check and the
 * credits text are small strings over the edit's asset list, so the
 * node is a light text step with no decode at all.
 */
export const CREDITS_MEMORY_MB = 128;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const CREDITS_NODE_VERSION = '1' as const;

/**
 * Licence codes allowed by default (task P6.10): CC0 (no conditions),
 * CC BY (credit required, supplied by the record) and own work. A
 * caller may allow more (for example `pdm` or a specific `by-sa`
 * asset) through the `allowedLicences` param, but nothing else
 * passes unless that list says so.
 */
export const DEFAULT_ALLOWED_LICENCES: readonly string[] = ['cc0', 'by', 'own'];

/**
 * Asset kinds an edit can use, spelled as in the edit schema:
 * `asset_sources` records and used-asset lists share this one list.
 */
export const ASSET_KINDS = [
  'music',
  'sfx',
  'b-roll',
  'image',
  'font',
  'registry',
  'other',
] as const;

/**
 * Inferred asset-kind type.
 */
export type AssetKind = (typeof ASSET_KINDS)[number];

/**
 * One asset the edit uses, as the compiler lists it from the bed path,
 * the SFX cues, the block assets and the preset fonts: a path (or
 * library name) and its kind. The checker matches it against the
 * source records by path, then by file name, then by stem, because an
 * SFX cue names a library stem (`click-soft`) while its record names
 * the file (`sound/sfx/click-soft.mp3`).
 */
export const UsedAssetParamsSchema = z.strictObject({
  path: z.string().trim().min(1),
  kind: z.enum(ASSET_KINDS),
});

/**
 * Parsed used-asset params.
 */
export type UsedAssetParams = z.infer<typeof UsedAssetParamsSchema>;

/**
 * One source record as the compiler passes it from `asset_sources`:
 * the fields are optional at this boundary because an incomplete
 * record must reach the checker so it can fail with the missing field
 * named, not as a params error. `kind` is optional because a record
 * found by path already says which asset it credits.
 */
export const AssetSourceParamsSchema = z.strictObject({
  path: z.string().trim().min(1),
  kind: z.enum(ASSET_KINDS).optional(),
  url: z.string().trim().min(1).optional(),
  author: z.string().trim().min(1).optional(),
  licence: z.string().trim().min(1).optional(),
  credit: z.string().trim().min(1).optional(),
  licenceUrl: z.string().trim().min(1).optional(),
});

/**
 * Parsed source-record params.
 */
export type AssetSourceParams = z.infer<typeof AssetSourceParamsSchema>;

/**
 * Params of the `credits` node kind: the assets the edit used, the
 * source records from `asset_sources`, and the licences the check
 * allows (the CC0, CC BY and own default when none are passed).
 */
export const CreditsParamsSchema = z.strictObject({
  assets: z.array(UsedAssetParamsSchema).default([]),
  sources: z.array(AssetSourceParamsSchema).default([]),
  allowedLicences: z.array(z.string().trim().min(1)).default([...DEFAULT_ALLOWED_LICENCES]),
});

/**
 * Parsed params of the `credits` node kind.
 */
export type CreditsParams = z.infer<typeof CreditsParamsSchema>;

/**
 * The bridge runner the Openverse sound tool is called through: the
 * real runner by default, or a fake in CLI tests so `sound search` and
 * `sound fetch` run without touching the network.
 */
export type OpenverseBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/**
 * The real Openverse bridge runner, re-exported for the sound CLI
 * (see the module note: the CLI package wires bridge tools only
 * through this package).
 */
export const runOpenverseBridge: OpenverseBridgeRunner = runBridgeNode;

/**
 * The generic bridge runner the reference and broll CLI commands call
 * (task P7.12): the same {@link runBridgeNode} under a tool-neutral
 * name, because those commands name their own tool folder per call.
 */
export const runToolBridge: OpenverseBridgeRunner = runBridgeNode;

/**
 * Normalizes one licence as written in a record or a preset onto the
 * short code the checks compare: lower case, version numbers and the
 * words `licence`/`license` dropped, `CC` prefixes removed, and the
 * attribution family rebuilt in the canonical `by-nc-sa` token order,
 * so `CC BY 4.0`, `cc-by` and `BY` all read as `by`. Own-work
 * spellings read as `own`; `cc0` in any spelling reads as `cc0`; the
 * public domain mark reads as `pdm`. Unknown text is returned folded
 * (spaces to dashes) so it can never accidentally equal an allowed
 * code. An empty licence reads as the empty string.
 *
 * @param licence - Licence as written, such as `CC BY 4.0`.
 * @returns The normalized licence code, or an empty string.
 */
export function normalizeLicence(licence: string): string {
  const trimmed = licence.trim().toLowerCase();
  if (trimmed === '') {
    return '';
  }
  if (
    trimmed === 'own' ||
    trimmed === 'own work' ||
    trimmed === 'original' ||
    trimmed === 'original work' ||
    trimmed === 'made locally' ||
    trimmed === 'locally made'
  ) {
    return 'own';
  }
  if (trimmed === 'pdm' || trimmed === 'public domain mark' || trimmed === 'public domain') {
    return 'pdm';
  }
  if (trimmed.startsWith('cc0') || trimmed === 'public domain dedication') {
    return 'cc0';
  }
  // Drop the licence word and any trailing version (`4.0`, `-3`), then
  // fold whitespace so token checks see one spelling.
  let code = trimmed.replace(/_/g, '-').replace(/\b(licence|license)\b/g, ' ');
  code = code.replace(/[-\s]*\d+(\.\d+)*$/, '').trim();
  code = code.replace(/\s+/g, '-');
  if (code.startsWith('creative-commons-')) {
    code = code.slice('creative-commons-'.length);
  }
  if (code.startsWith('cc-')) {
    code = code.slice('cc-'.length);
  }
  if (code === 'cc0') {
    return 'cc0';
  }
  const tokens = code.split('-').filter((token) => token !== '' && token !== 'cc');
  const hasAttribution = tokens.includes('by') || tokens.includes('attribution');
  if (hasAttribution) {
    // Canonical order matches the Openverse codes (`by-nc-sa`), so a
    // preset naming `by-sa` and a record spelling `CC BY-SA 4.0`
    // compare equal.
    const suffixes = (['nc', 'nd', 'sa'] as const).filter((token) => tokens.includes(token));
    return ['by', ...suffixes].join('-');
  }
  if (tokens.includes('sharealike')) {
    return 'by-sa';
  }
  return tokens.join('-');
}

/**
 * Tests whether one licence is allowed, comparing normalized codes on
 * both sides so a preset may spell `CC BY` while a record spells
 * `by 4.0`.
 *
 * @param licence - Licence as written in the record.
 * @param allowedLicences - Licences the check allows, as written.
 * @returns True when the normalized licence is in the normalized set.
 */
export function isLicenceAllowed(
  licence: string,
  allowedLicences: readonly string[] = DEFAULT_ALLOWED_LICENCES,
): boolean {
  const normalized = normalizeLicence(licence);
  if (normalized === '') {
    return false;
  }
  return allowedLicences.some((allowed) => normalizeLicence(allowed) === normalized);
}

/**
 * Normalizes an asset path for matching: trims surrounding space,
 * folds Windows separators to `/`, and drops a leading `./`, because
 * records are written from several tools that spell the same library
 * file differently.
 *
 * @param path - Path as written in an asset or a record.
 * @returns The normalized path.
 */
function normalizedAssetPath(path: string): string {
  let normalized = path.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

/**
 * The file name part of a normalized asset path.
 *
 * @param path - Normalized asset path.
 * @returns The part after the last `/`.
 */
function assetFileName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? path : path.slice(slash + 1);
}

/**
 * The stem of a normalized asset path: its file name without the last
 * extension. SFX cues name sounds by stem, so stem matching is how a
 * cue finds the record of its library file.
 *
 * @param path - Normalized asset path.
 * @returns The file name without its extension.
 */
function assetStem(path: string): string {
  const fileName = assetFileName(path);
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/**
 * The outcome of matching one used asset against the source records.
 */
interface ResolveAssetSourceResult {
  /** The one matching record, when exactly one matches. */
  record?: AssetSourceParams;
  /** True when more than one record matches and none may be chosen. */
  ambiguous: boolean;
}

/**
 * The directory part of a normalized asset path: everything before
 * the last `/`, or empty when the path names a bare file or stem.
 *
 * @param path - Normalized asset path.
 * @returns Its folder, such as `sound/sfx`, or an empty string.
 */
function assetDirectory(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

/**
 * Tests whether one record may stand for one used asset at the
 * file-name and stem levels: the record kind must equal the asset
 * kind whenever the record carries one (records from the schema and
 * from `sound fetch` always do), and neither side may name a folder
 * the other side contradicts. A bare stem on either side carries no
 * folder, so it still matches a library file; a same-named record
 * from another folder never does, because crediting its author
 * would publish the wrong credit.
 *
 * @param asset - Used asset to match.
 * @param source - Source record candidate.
 * @returns True when the record is kind and folder compatible.
 */
function sourceMayMatchAsset(asset: UsedAssetParams, source: AssetSourceParams): boolean {
  if (source.kind !== undefined && source.kind !== asset.kind) {
    return false;
  }
  const assetDir = assetDirectory(normalizedAssetPath(asset.path));
  const sourceDir = assetDirectory(normalizedAssetPath(source.path));
  return assetDir === '' || sourceDir === '' || assetDir === sourceDir;
}

/**
 * Finds the source record of one used asset. An exact normalized-path
 * match wins; failing that, a file-name match; failing that, a stem
 * match. Only kind- and folder-compatible records count (see
 * {@link sourceMayMatchAsset}). A level with more than one matching
 * record is ambiguous: choosing one silently could credit the wrong
 * author, so the caller fails the asset instead.
 *
 * @param asset - Used asset to match.
 * @param sources - Source records to match against.
 * @returns The matching record, an ambiguity flag, or neither.
 */
function resolveAssetSource(
  asset: UsedAssetParams,
  sources: readonly AssetSourceParams[],
): ResolveAssetSourceResult {
  const assetPath = normalizedAssetPath(asset.path);
  const keys: ((candidate: string) => string)[] = [
    (candidate) => candidate,
    (candidate) => assetFileName(candidate),
    (candidate) => assetStem(candidate),
  ];
  const wanted = [assetPath, assetFileName(assetPath), assetStem(assetPath)];
  for (let level = 0; level < keys.length; level += 1) {
    const keyOf = keys[level];
    const wantedKey = wanted[level];
    if (keyOf === undefined || wantedKey === undefined) {
      continue;
    }
    const matches = sources.filter(
      (source) =>
        keyOf(normalizedAssetPath(source.path)) === wantedKey && sourceMayMatchAsset(asset, source),
    );
    const onlyMatch = matches.length === 1 ? matches[0] : undefined;
    if (onlyMatch !== undefined) {
      return { record: onlyMatch, ambiguous: false };
    }
    if (matches.length > 1) {
      return { ambiguous: true };
    }
  }
  return { ambiguous: false };
}

/**
 * Deduplicates and sorts used assets by normalized path and kind, so
 * findings and credit lines are deterministic and one asset used
 * twice in the same kind is checked and credited once. The same path
 * used under two kinds stays two assets: each kind needs its own
 * kind-compatible record, and the first kind listed must not win.
 *
 * @param assets - Used assets as listed.
 * @returns Each distinct asset once, sorted by path then kind.
 */
function distinctAssets(assets: readonly UsedAssetParams[]): UsedAssetParams[] {
  const byPathAndKind = new Map<string, UsedAssetParams>();
  for (const asset of assets) {
    const path = normalizedAssetPath(asset.path);
    const key = `${asset.kind}\0${path}`;
    if (!byPathAndKind.has(key)) {
      byPathAndKind.set(key, { path, kind: asset.kind });
    }
  }
  return [...byPathAndKind.values()].sort((left, right) => {
    if (left.path < right.path) {
      return -1;
    }
    if (left.path > right.path) {
      return 1;
    }
    return left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0;
  });
}

/**
 * Checks every used asset against the source records and returns one
 * error finding per failing asset, sorted by asset path (so QA
 * reports all problems at once, in file order). An asset fails with
 * `CR-E7006` when it has no record, more than one matching record, or
 * a record missing the fields its licence needs (a licence always; a
 * source url, author and credit for everything but own work). A
 * complete record whose licence is outside the allowed list fails
 * with `CR-E7007`. Every hint names the exact fix.
 *
 * @param assets - Assets the edit uses.
 * @param sources - Source records from `asset_sources`.
 * @param allowedLicences - Licences the check allows.
 * @returns One error finding per failing asset; empty when all pass.
 */
export function checkAssetSources(
  assets: readonly UsedAssetParams[],
  sources: readonly AssetSourceParams[],
  allowedLicences: readonly string[] = DEFAULT_ALLOWED_LICENCES,
): Finding[] {
  const allowedNormalized = allowedLicences.map((licence) => normalizeLicence(licence));
  const findings: Finding[] = [];
  for (const asset of distinctAssets(assets)) {
    const resolved = resolveAssetSource(asset, sources);
    if (resolved.ambiguous) {
      findings.push(
        finding('CR-E7006', {
          message: `Asset "${asset.path}" (${asset.kind}) matches more than one source record.`,
          hint: `Keep one asset_sources entry per asset path in edit.yaml, and remove the duplicate record for "${asset.path}".`,
          data: { path: asset.path, kind: asset.kind, reason: 'ambiguous-source-record' },
        }),
      );
      continue;
    }
    const record = resolved.record;
    if (record === undefined) {
      findings.push(
        finding('CR-E7006', {
          message: `Asset "${asset.path}" (${asset.kind}) has no source record.`,
          hint: `Add an asset_sources entry for "${asset.path}" in edit.yaml with url, author, licence and credit, or fetch it with cutwright sound fetch <id>.`,
          data: { path: asset.path, kind: asset.kind, reason: 'no-source-record' },
        }),
      );
      continue;
    }
    const licence = normalizeLicence(record.licence ?? '');
    const missing: string[] = [];
    if (licence === '') {
      missing.push('licence');
    } else if (licence !== 'own') {
      // External assets owe the reader a page to verify and a credit
      // to publish; own work needs neither, only its licence word.
      if ((record.url ?? '').trim() === '') {
        missing.push('url');
      }
      if ((record.author ?? '').trim() === '') {
        missing.push('author');
      }
      if ((record.credit ?? '').trim() === '') {
        missing.push('credit');
      }
    }
    if (missing.length > 0) {
      findings.push(
        finding('CR-E7006', {
          message: `Asset "${asset.path}" (${asset.kind}) source record is missing ${missing.join(', ')}.`,
          hint: `Add ${missing.join(', ')} to the asset_sources entry for "${asset.path}" in edit.yaml, copied from the source page.`,
          data: {
            path: asset.path,
            kind: asset.kind,
            licence,
            missing,
            reason: 'incomplete-record',
          },
        }),
      );
      continue;
    }
    if (!allowedNormalized.includes(licence)) {
      findings.push(
        finding('CR-E7007', {
          message: `Asset "${asset.path}" (${asset.kind}) licence "${licence}" is not allowed here; allowed licences are ${allowedNormalized.join(', ')}.`,
          hint: `Replace the asset with one under ${allowedNormalized.join(', ')}, or add ${licence} to the allowedLicences list passed to the credits check.`,
          data: {
            path: asset.path,
            kind: asset.kind,
            licence,
            allowedLicences: allowedNormalized,
            reason: 'licence-not-allowed',
          },
        }),
      );
    }
  }
  return findings;
}

/**
 * Builds the `credits.txt` text for the used assets that have a
 * source record: one sorted line per asset in the library format
 * `<path> | <credit> | source: <url>` (the source segment only when
 * the record carries a url), so the sfx library lookup and a human
 * reader both find the credit. Own work without a credit line reads
 * `own work`. Assets with no unambiguous record are omitted: the QA
 * check fails them separately, and a credits file must never invent a
 * credit.
 *
 * @param assets - Assets the edit uses.
 * @param sources - Source records from `asset_sources`.
 * @returns The credits text with a trailing newline, or empty.
 */
export function buildCreditsText(
  assets: readonly UsedAssetParams[],
  sources: readonly AssetSourceParams[],
): string {
  const lines: string[] = [];
  for (const asset of distinctAssets(assets)) {
    const resolved = resolveAssetSource(asset, sources);
    const record = resolved.record;
    if (record === undefined) {
      continue;
    }
    const licence = normalizeLicence(record.licence ?? '');
    let creditText = (record.credit ?? '').trim();
    if (creditText === '') {
      creditText =
        licence === 'own'
          ? 'own work'
          : (record.author ?? '').trim() === ''
            ? licence || 'unknown licence'
            : (record.author ?? '').trim();
    }
    const parts = [asset.path, creditText];
    const url = (record.url ?? '').trim();
    if (url !== '') {
      parts.push(`source: ${url}`);
    }
    lines.push(parts.join(' | '));
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/**
 * Creates the `credits` node kind.
 *
 * @returns The `credits` node kind.
 */
export function createCreditsNode(): NodeKind<CreditsParams, { credits: 'report' }> {
  return {
    kind: 'credits',
    version: CREDITS_NODE_VERSION,
    params: CreditsParamsSchema,
    inputs: {},
    outputs: { credits: 'report' },
    resources: { memoryMb: CREDITS_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<CreditsParams>): Promise<Record<'credits', Asset>> {
      // The whole asset list is checked before anything is written, so
      // a failed QA gate never leaves a partial credits file behind
      // and the findings reach the run all at once (C4).
      const checkFindings = checkAssetSources(
        ctx.params.assets,
        ctx.params.sources,
        ctx.params.allowedLicences,
      );
      for (const item of checkFindings) {
        ctx.findings.add(item);
      }
      const firstError = checkFindings.find((item) => item.severity === 'error');
      if (firstError !== undefined) {
        throw new CutwrightError(firstError);
      }
      const creditsText = buildCreditsText(ctx.params.assets, ctx.params.sources);
      const outputPath = join(ctx.tmpDir, 'credits.txt');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await writeFile(tempPath, creditsText, 'utf8');
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the credits file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, reason: 'credits-unwritable' },
          }),
          { cause: error },
        );
      }
      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
      } catch (error) {
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not read the finished credits file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, reason: 'credits-unreadable' },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Wrote credits for ${String(ctx.params.assets.length)} assets to ${outputPath}.`,
      );
      return {
        credits: {
          key: sha256,
          type: 'report',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'credits',
            kind: 'credits',
            kindVersion: CREDITS_NODE_VERSION,
            inputs: [],
          },
        },
      };
    },
  };
}

/**
 * The `credits` node kind: the shared instance planners and executors
 * register it once the reel compiler wires the final QA gate.
 */
export const creditsNode: NodeKind<CreditsParams, { credits: 'report' }> = createCreditsNode();
