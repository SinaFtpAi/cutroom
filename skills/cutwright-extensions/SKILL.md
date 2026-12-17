---
name: cutwright-extensions
description: Use when writing, testing, configuring or loading a Cutwright extension package: storage, auth, agent, importer, theme or block-pack points through @cutwright/extension-api, isolation and contract rules, samples and config.
cutwright-version: '>=0.1.0'
---

# Cutwright extensions

Use this skill when an instance needs behaviour Cutwright does not build in, or when you write or test an extension package. Come back to the `cutwright` skill for core terms when the extension is loaded or the job moves to another skill. Read `../cutwright-self-host/SKILL.md` before wiring an extension into a server's `factory.yaml`.

Cutwright grows through typed extension points in `packages/core/src/extensions/`, published as `@cutwright/extension-api`. An instance ships its own packages; company code stays outside Cutwright (C17). The loader validates every config entry at startup, and each point has a contract a package must satisfy for its type, not for a particular folder layout.

## What to read

| Read                                                             | Use it for                                                                           |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [references/extension-points.md](references/extension-points.md) | Every point's interface, built-in default, contract and reserved status.             |
| `docs/extensions.md`                                             | The public contract, config example, isolation rules and how to test an extension.   |
| `extensions/samples/<point>-*/`                                  | One sample package per implemented point, importing only `@cutwright/extension-api`. |
| `packages/extension-api/src/index.ts`                            | Exported interfaces, finding codes, `EXTENSION_API_VERSION` and helpers.             |
| `../cutwright-self-host/SKILL.md`                                | How `factory.yaml` and the server load the configured packages.                      |
| `../cutwright-debug/SKILL.md`                                    | `CR-E99xx` extension and config codes plus machine hints.                            |

## Live commands

These commands read schemas and change no files. Run them from the checkout root or a folder inside the workspace.

```bash
cutwright schema workspace
cutwright skills list
```

## Steps

1. Pick the point and check what is already built in.
   - Name the missing behaviour and choose exactly one point: `storage`, `auth`, `agent`, `importer`, `theme` or `blocks`. `publish` and `render-backend` are reserved interfaces with no samples; do not implement them for production use.
   - Prefer configuring a built-in default or an existing official package when it already covers the need. Extension code belongs to the instance package, not the Cutwright checkout.
   - Confirm the point's interface and contract in `packages/extension-api` and the table in [references/extension-points.md](references/extension-points.md).
   - Done when you can name the point, its interface, the built-in default and why an extension is needed.

2. Create one package that exports an extension.
   - Make an npm package (or a local path package) whose entry point exports `extension` (or a default export, or the object itself) with `name`, `points` listing only the points it implements, and `register(api)`.
   - Import only `@cutwright/extension-api` plus your own permissively licensed dependencies; keep Apache-2.0 notices and never add GPL, AGPL, LGPL-linked native or non-commercial code. Match the host's API major from `EXTENSION_API_VERSION`; a breaking interface change moves the major and the loader refuses a mismatch.
   - Register only declared points, once per point, inside `register`; throw `CutwrightError` with a registered finding code from the API at the extension boundary. Read secrets by env name through `api.context.env` and never log a value or put one in config.
   - Done when the package entry exports a valid `CutwrightExtension`, imports only the published API, declares its points and registers each one once.

3. Implement the point's contract.
   - Storage: `put`, `get`, `has`, `list`, `delete`; content-addressed by SHA-256; verify promised size and digest during `put` and leave no object behind on a partial upload. `get` supports the range the interface asks for.
   - Auth: verify credentials, list users and map roles; a disabled user is refused and never falls back to another account.
   - Agent: implement the adapter contract from architecture section 14: availability, usage windows when known, abort-aware run in the sandbox, structured result and report events; never print credentials or write outside the sandbox.
   - Importer: `scan` and `plan` are a dry run equal to the write; the write goes through the action registry writer and a second identical write is a no-op.
   - Theme: return a `Theme` with `name`, `mode` (`light` or `dark`), `tokens`, `fonts` (each entry with `family`, a non-empty `files` list of paths relative to the package, and `licence`), optional `logo` and a valid BCP 47 `defaultLanguage`; put direction in the `layout.direction` token, not a top-level `layout` or `language` field. `validateTheme(theme)` returns `Finding[]` (empty when valid) and checks required tokens `color.surface`, `color.text`, `color.accent`, contrast 4.5 for text and 3 for accent on surface, WCAG AA, valid BCP 47 language and `layout.direction: rtl` for right-to-left default languages.
   - Blocks: a `BlockPack` is a folder of `block.yaml` entries plus compositions; each block passes Cutwright block lint and its golden still contract.
   - Done when every required method or field is present, the contract checks pass for valid inputs and refuse an invalid or partial input with a registered finding.

4. Write the contract test and typecheck.
   - Copy the contract shape from `extensions/samples/<point>-*/`: collect registrations through a fake `ExtensionApi`, exercise the contract points and refusal cases, and prove the package loads from its own entry through the loader when the server suite supports it.
   - Typecheck a sample's own package with `pnpm exec tsc --noEmit -p extensions/samples/<name>/tsconfig.json`; a published extension installs the real `@cutwright/extension-api` package.
   - Keep tests focused on the contract results, not on internal helper structure; never weaken a contract test or skip a refusal case.
   - Done when the package typechecks, its contract test passes, and every required refusal case is covered.

5. Wire it through the loader contract and verify loading.
   - Give a host the `extensions` list in the `factory.yaml` shape: each entry names `package` (a package name or local path) and carries only that extension's own `config` block; unknown entry keys are refused. Name secret env vars there (`*_env` keys) and keep values in the host env file.
   - The loader (`loadExtensions` in `@cutwright/extension-api`) refuses a malformed entry, a module with no extension shape, an unknown point, a duplicate registration or an API major mismatch before any work starts, with finding `CR-E9901` or `CR-E9902` naming the entry. Fix the config or package rather than catching around the loader.
   - Current wiring gap on this branch: `cutwright.workspace.yaml` has no `extensions` key (`WorkspaceSchema` is strict) and `cutwright serve` does not call `loadExtensions` yet. Do not add `extensions` to workspace config; prove the package through `loadExtensions` in its contract test until server and standalone wiring lands.
   - Done when the entry loads through `loadExtensions`, the chosen point is active in the registry (for example media mirrors through the storage backend or the theme renders) and a bad entry fails fast with its named finding.

6. Hand over and keep ownership clear.
   - Document the package name, point, config keys, secret env names and contract test path in the instance repo. Keep generic capabilities in Cutwright through an issue or task; never copy instance code into the Cutwright tree.
   - Record a wrong, missing, conflicting or slow step with `cutwright report <kind> "<text>"`; never include a secret value or private path.
   - Done when the instance owner knows how to configure, test and upgrade the extension, and the contract test runs in the instance's own checks.

## Reference

- **Config shape.** The loader takes an `extensions` list in the `factory.yaml` shape; each entry names `package` and carries only its own `config` block, and unknown keys are refused. Secrets are named as `*_env` keys and resolved by the host from the server env file; an extension reads them through `api.context.env(name)` and never receives the database or another extension.
- **Current wiring gap.** `WorkspaceSchema` for `cutwright.workspace.yaml` is a strict object with no `extensions` key, and `cutwright serve` does not call `loadExtensions` on this branch. Hosts and tests call `loadExtensions` directly; do not add `extensions` to workspace config until the server tasks wire it.
- **Built-in defaults.** Local disk storage (`@cutwright/storage-local`) and S3-compatible storage (`@cutwright/storage-s3`); local accounts (`@cutwright/auth-local`); agent adapters `opencode`, `codex`, `claude`, `agy` and deterministic `fake`; files importer; default light and dark themes; the built-in generic blocks.
- **Publish and render backend.** `PublishTarget` and `RenderBackend` are reserved interfaces with no built-in implementation; do not treat them as implemented points.
- **Finding codes.** `CR-E99xx` covers extension config, loading and contract refusals; local server and pipeline codes reuse their registered ranges. Read `docs/findings/<code>.md` or use `cutwright-debug`.

## Next

- Read `../cutwright-self-host/SKILL.md` to configure and run the server that loads the extension.
- Read `../cutwright-develop/SKILL.md` when a needed capability belongs in Cutwright itself rather than an extension.

## Related

- `../cutwright/SKILL.md` for core terms and the command map.
- `../cutwright-presets/SKILL.md` when a block pack or theme ships format data, and `../cutwright-graphics/SKILL.md` for block composition rules.
- `../cutwright-debug/SKILL.md` for finding codes and failed commands.
