# Extensions

Cutwright grows through extensions: typed interfaces in
`packages/core/src/extensions/`, published as `@cutwright/extension-api`.
An instance (for example a company instance) ships its own packages; company code
never enters Cutwright (D-43, constitution C17). This page is the
contract an extension author writes against.

## The points

| Point                     | Interface                                                 | Built in                                                                         | Contract                                                 |
| ------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------- |
| storage                   | `StorageBackend`: put, get, has, list, delete             | local disk (`@cutwright/storage-local`), S3-compatible (`@cutwright/storage-s3`) | round trip, missing object, partial upload refused       |
| auth                      | `AuthProvider`: verify, list users, roles mapping         | local accounts (`@cutwright/auth-local`)                                         | sign in, disabled user, role mapping                     |
| agent                     | `AgentAdapter` (architecture section 14)                  | opencode, codex, claude, agy, fake                                               | section 14 contract                                      |
| importer                  | `Importer`: scan, plan, write through the action registry | files in the export layout                                                       | dry run equals the write; second write is a no-op        |
| theme                     | `Theme`: tokens, fonts, logo, default language            | default light and dark                                                           | `validateTheme`: required tokens, contrast, licence, RTL |
| blocks                    | `BlockPack`: a folder of `block.yaml` entries             | the built-in generic blocks                                                      | block lint and a golden still per block                  |
| publish (reserved)        | `PublishTarget`                                           | none                                                                             | reserved (D-26)                                          |
| render backend (reserved) | `RenderBackend`                                           | local                                                                            | reserved                                                 |

## Configuration

A host lists extensions in `factory.yaml` (or the workspace config in
standalone mode). Each entry names a package and carries only that
extension's own config block:

```yaml
extensions:
  - package: '@cutwright/storage-s3'
    config:
      bucket_env: CUTWRIGHT_S3_BUCKET
      endpoint: 'https://s3.example.com'
      access_key_env: CUTWRIGHT_S3_ACCESS_KEY_ID
      secret_key_env: CUTWRIGHT_S3_SECRET_ACCESS_KEY
  - package: './extensions/my-theme'
```

Secrets are named in config (`*_env` keys) and resolved by the host
from the server env file; an extension reads them through
`api.context.env(name)` and never receives the database or another
extension. The loader (`loadExtensions` in `@cutwright/core`) validates
every entry at startup: a malformed entry, a module with no extension
shape, an unknown point, or an API major the host does not support
fails before any work starts, with a finding that names the entry.

## Writing one

An extension is an npm package (or a local path) whose entry point
exports an `extension` object (or a default export, or the object
itself) with a `name`, the `points` it implements, and
`register(api)`. Types and runtime helpers come from the one published
package:

```ts
import { createHash } from 'node:crypto';
import { CutwrightError, STORAGE_OPERATION_CODE, finding } from '@cutwright/extension-api';
import type { CutwrightExtension, StorageBackend } from '@cutwright/extension-api';

export const extension: CutwrightExtension = {
  name: '@example/storage-mine',
  points: ['storage'],
  register(api) {
    const backend: StorageBackend = {
      name: 'mine',
      put: async (sha256, source, options) => {
        // Verify size and digest before storing; a partial upload
        // must leave no object behind (the contract test checks).
        throw new CutwrightError(finding(STORAGE_OPERATION_CODE, { data: { sha256 } }));
      },
      // get, has, list, delete ...
    };
    api.register('storage', backend);
  },
};
```

Isolation rules, enforced by the loader at `register` time:

1. Register only the points declared in `points`, once per point.
2. Read secrets by env name through `api.context.env`; never log a
   value and never put one in config.
3. Throw `CutwrightError` with a registered finding code (from
   `@cutwright/extension-api`) at your boundary; the server renders it
   without a stack trace unless `--debug` is passed.
4. Import only `@cutwright/extension-api` (plus your own dependencies
   with permissive licences, constitution C6). The API version is
   `EXTENSION_API_VERSION`; a breaking interface change moves its
   major, and the loader refuses a mismatched major.

## Storage backends

Objects are content-addressed: the SHA-256 hex digest is the only
name, so storing the same bytes twice is one object. Both built-in
backends verify the promised size and digest during `put` and are
atomic (temp file plus rename on disk; one signed PUT on S3). The
S3 backend speaks path-style addressing with SigV4 signing and no SDK
dependency; it works against AWS S3, MinIO, Garage and hosted
equivalents. Wire it as the media store's mirror and every original
is mirrored as it is accepted:

```ts
import { LocalDiskMediaStore, S3StorageBackend, storageMirror } from '@cutwright/server';

const backend = new S3StorageBackend({
  endpoint: 'https://s3.example.com',
  bucket: process.env.CUTWRIGHT_S3_BUCKET ?? '',
  accessKeyId: process.env.CUTWRIGHT_S3_ACCESS_KEY_ID ?? '',
  secretAccessKey: process.env.CUTWRIGHT_S3_SECRET_ACCESS_KEY ?? '',
});
const store = new LocalDiskMediaStore('/srv/cutwright/media', {
  mirrors: [storageMirror(backend)],
});
```

## Themes

A theme ships tokens, fonts with licences, and a default language.
`validateTheme(theme)` from `@cutwright/extension-api` is the contract
check: the tokens `color.surface`, `color.text` and `color.accent`
must exist as hex colors, text on surface needs contrast 4.5 or more
and the accent 3 or more (WCAG AA), every font names a licence and a
file, the language must be a valid BCP 47 tag, and a right-to-left
default language (ar, ckb, dv, fa, he, ps, sd, ug, ur, yi) must carry
`layout.direction: rtl`.

## Samples

One sample per implemented point lives in `extensions/samples/`, each
its own package importing only `@cutwright/extension-api`:

| Package                            | Point    | Shows                                                        |
| ---------------------------------- | -------- | ------------------------------------------------------------ |
| `@cutwright/sample-storage-memory` | storage  | verified put, range get, list, delete in memory              |
| `@cutwright/sample-auth-static`    | auth     | users from config, secrets by env name, disabled and roles   |
| `@cutwright/sample-agent-fake`     | agent    | scripted fake adapter: availability, usage, abort-aware run  |
| `@cutwright/sample-importer-files` | importer | scan folder, plan create/unchanged, write through the writer |
| `@cutwright/sample-theme`          | theme    | required tokens at passing contrast, RTL direction flip      |
| `@cutwright/sample-blocks`         | blocks   | a pack folder with two minimal blocks                        |

Publish and render-backend are reserved, so they have interfaces but
no samples.

Recorded ruling (blocks golden stills, P14.09 fix round): the section
19 blocks contract is block lint plus a golden still per block. For
the built-in blocks the golden stills are hash-pinned in
`packages/graphics` (P5.11). For extension packs, rendering a still
needs the HyperFrames render pipeline, so this sample's contract is a
clean `lintBlock` for every discovered block through the graphics
registry loader; a golden still for sample-pack blocks is deferred
until the render pipeline exposes a still capture an extension-pack
test can call. The server suite asserts the lint half.

## Testing an extension

Copy the contract shape from the samples: collect a registration
through a fake `ExtensionApi`, then exercise the contract points
(round trip and partial upload for storage; sign-in, disabled and
roles for auth; scripted result and abort refusal for the agent fake;
dry run equals write and idempotency for importers;
`validateTheme` clean for themes; `listBlockPackManifests` plus block
lint for packs). The server suite
(`packages/server/test/extensions.test.ts`) runs every sample through
the real loader from its own package, so a sample that stops loading
fails CI.

A sample's own typecheck in this repo uses its `tsconfig.json`, which
maps `@cutwright/extension-api` to the published source:
`pnpm exec tsc --noEmit -p extensions/samples/<name>/tsconfig.json`.
A published extension installs the real package instead.
