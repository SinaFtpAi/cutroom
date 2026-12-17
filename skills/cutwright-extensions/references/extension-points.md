# Extension points reference

Reference for `cutwright-extensions`, from `plan/architecture.md` section 19,
`docs/extensions.md`, `packages/extension-api` and the sample packages under
`extensions/samples/`.

## Points

| Point                       | Interface                                                 | Built in                                                                         | Contract                                                                                |
| --------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `storage`                   | `StorageBackend`: put, get, has, list, delete             | local disk (`@cutwright/storage-local`), S3-compatible (`@cutwright/storage-s3`) | content-addressed SHA-256 round trip, missing object, partial upload refused, range get |
| `auth`                      | `AuthProvider`: verify, list users, roles mapping         | local accounts (`@cutwright/auth-local`)                                         | sign in, disabled user refused, role mapping                                            |
| `agent`                     | `AgentAdapter` (architecture section 14)                  | opencode, codex, claude, agy, fake                                               | availability, abort-aware sandboxed run, structured result and report events            |
| `importer`                  | `Importer`: scan, plan, write through the action registry | files in the export layout                                                       | dry run equals write; second write is a no-op                                           |
| `theme`                     | `Theme`: tokens, fonts, logo, default language            | default light and dark                                                           | `validateTheme`: required tokens, contrast, licence, RTL                                |
| `blocks`                    | `BlockPack`: a folder of `block.yaml` entries             | built-in generic blocks                                                          | block lint and a golden still per block                                                 |
| `publish` (reserved)        | `PublishTarget`                                           | none                                                                             | reserved, no production implementation                                                  |
| `render-backend` (reserved) | `RenderBackend`                                           | local                                                                            | reserved                                                                                |

## Package shape

- Export `extension` (named or default export, or the object itself) with
  `name`, `points` and `register(api)`.
- Import types and runtime helpers only from `@cutwright/extension-api` plus your
  own permissively licensed dependencies.
- In `register(api)`, register only points declared in `points`, once per point.
  Use `api.register(point, implementation)` and `api.context.env(name)` for
  secrets; never put a secret value in config or logs.
- Throw `CutwrightError` with a registered finding code from
  `@cutwright/extension-api` at the boundary; the server renders it without a
  stack trace unless `--debug` is passed.
- `EXTENSION_API_VERSION` is the published API version; a breaking change moves
  its major and the loader refuses a mismatched major before work starts.

## Theme rules

- A `Theme` has `name`, `mode` (`light` or `dark`), `tokens`, `fonts`, an
  optional `logo` and a BCP 47 `defaultLanguage`; `layout` and `language` are
  not top-level Theme fields.
- Required tokens: `color.surface`, `color.text`, `color.accent` as `#rrggbb`
  hex colors.
- Contrast on surface: at least 4.5 for text, at least 3 for accent (WCAG AA).
- Every font entry has `family`, a non-empty `files` list of paths relative to
  the package and a `licence`; use `files`, not a single `file` key.
- Default language is a valid BCP 47 tag; right-to-left default languages (ar,
  ckb, dv, fa, he, ps, sd, ug, ur, yi) carry the token
  `layout.direction: rtl`.
- `validateTheme(theme)` returns `Finding[]`; an empty array means the theme
  passes.

## Config and loading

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

- A host gives `loadExtensions(entries, options)` a list in this `factory.yaml`
  shape; each entry carries only that extension's own config block and unknown
  keys are refused.
- Secrets are named as `*_env` keys and resolved by the host from the server env
  file; an extension reads them through `api.context.env(name)` and never
  receives the database or another extension.
- The loader validates entries before any work starts: a malformed entry, a
  module with no extension shape, an unknown point, a duplicate point
  registration or a major mismatch fails with finding `CR-E9901` or `CR-E9902`
  naming the entry.
- Current wiring gap on this branch: `WorkspaceSchema` for
  `cutwright.workspace.yaml` is a strict object with no `extensions` key, and
  `cutwright serve` does not call `loadExtensions`. Call `loadExtensions` from
  tests or an owning server task; do not add `extensions` to workspace config.

## Samples and tests

- Each sample lives in its own package under `extensions/samples/`: storage
  memory, static auth, fake agent, files importer, theme sample and blocks
  sample.
- Collect a registration through a fake `ExtensionApi`, exercise the contract
  points (round trip and partial upload for storage; sign-in, disabled user and
  roles for auth; scripted result and abort refusal for the agent fake; dry run
  equals write and idempotency for importers; `validateTheme` clean for themes;
  `listBlockPackManifests` plus block lint for packs).
- A sample typechecks with its own `tsconfig.json`, which maps
  `@cutwright/extension-api` to the published source; a published extension
  installs the real package instead.
