# Setup

One command prepares a fresh checkout on Ubuntu, and a check-only mode
reports every system dependency without changing anything. After setup, run
`cutwright serve --local` in the workspace for single-operator local mode (the
fresh-install default of `cutwright serve`, with no login and no PostgreSQL), or
`cutwright serve --config factory.yaml` for server mode; see
[the server runbook](runbook-server.md) for both modes.

```bash
bash setup.sh                        # check, offer installs, then install deps
bash setup.sh --check-only           # report only, install nothing
bash setup.sh --check-only --json    # machine-readable report on stdout
bash setup.sh --yes                  # skip the [y/N] prompt before installs
```

`--check-only --json` prints exactly one JSON object on stdout (all logs go
to stderr), so stdout is a single parseable JSON object that scripts can
consume directly. It exits 0 when every required tool meets its minimum, 1
otherwise. By contrast, a full install run (without `--check-only`) streams
`pnpm install` and `uv sync` progress on stdout, so its stdout is not a
single JSON object even with `--json`; only the final summary is JSON, after
that progress output. Parse stdout as JSON only in `--check-only --json`
mode:

```json
{
  "ok": true,
  "tools": {
    "node": {
      "ok": true,
      "version": "22.22.3",
      "minimum": "22.22.3",
      "installHint": "...",
      "required": true
    },
    "nvidia-smi": {
      "ok": true,
      "version": "616.56",
      "minimum": "616.56",
      "installHint": "...",
      "required": false
    }
  }
}
```

Every tool entry carries `ok`, `version` (null when absent), `minimum`,
`installHint` and `required`. Tools are listed in this order: `node`,
`pnpm`, `uv`, `python3.12`, `ffmpeg`, `libx264`, `libvpx-vp9`, `aac`,
`prores_ks`, `nvidia-smi`, `cuda`.

## Minimums

Minimums and install hints live in `scripts/versions.json`. They are the
versions recorded on the reference GPU PC on 2026-12-10 (Ubuntu 26.04 LTS
under WSL2, NVIDIA GeForce RTX 4070 Ti SUPER), used as the floor a machine
must meet. Relaxing a floor is a one-line change in that file.

| Tool                 | Minimum | Recorded on the GPU PC                                                       | Required | Install command (Ubuntu)                                                                               |
| -------------------- | ------- | ---------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `node`               | 22.22.3 | 22.22.3                                                                      | yes      | `curl -fsSL https://deb.nodesource.com/setup_22.x \| sudo -E bash - && sudo apt-get install -y nodejs` |
| `pnpm`               | 12.28.0 | 12.28.0                                                                      | yes      | `corepack enable && corepack prepare pnpm@12.28.0 --activate`                                          |
| `uv`                 | 0.13.5  | 0.13.5                                                                       | yes      | `curl -LsSf https://astral.sh/uv/install.sh \| sh`                                                     |
| `python3.12`         | 3.12.15 | 3.12.15                                                                      | yes      | `sudo apt install -y python3.12 python3.12-venv`                                                       |
| `ffmpeg`             | 8.0     | snapshot `N-127222-g151814650f-20261006` on PATH; `/usr/bin/ffmpeg` is 8.0.1 | yes      | `sudo apt install -y ffmpeg`                                                                           |
| `libx264` encoder    | 8.0     | present in the ffmpeg above                                                  | yes      | `sudo apt install -y ffmpeg`                                                                           |
| `libvpx-vp9` encoder | 8.0     | present in the ffmpeg above                                                  | yes      | `sudo apt install -y ffmpeg`                                                                           |
| `aac` encoder        | 8.0     | present in the ffmpeg above                                                  | yes      | `sudo apt install -y ffmpeg`                                                                           |
| `prores_ks` encoder  | 8.0     | present in the ffmpeg above                                                  | yes      | `sudo apt install -y ffmpeg`                                                                           |
| `nvidia-smi`         | 616.56  | 616.56                                                                       | no       | `sudo ubuntu-drivers autoinstall`                                                                      |
| `cuda`               | 13.4    | 13.4 (CUDA UMD from nvidia-smi; no nvcc)                                     | no       | `sudo ubuntu-drivers autoinstall`                                                                      |

Notes on the awkward cases:

- **ffmpeg minimum.** The plan sets the ffmpeg minimum to the major.minor
  found on the GPU PC, never below 6.1. The `ffmpeg` first on PATH there is
  a git snapshot, which has no numeric major.minor; the system ffmpeg is
  8.0.1. The recorded minimum is therefore 8.0. `setup.sh` trusts a numeric
  build only when it meets the minimum, and trusts a snapshot build only
  when the four required encoders are present in `ffmpeg -encoders`.
- **Encoders** have no version of their own, so their entry reports the
  ffmpeg version and their minimum tracks the ffmpeg minimum. `libx264`
  must match exactly: a build that only offers `libx264rgb` does not count.
- **GPU tools are optional** (constitution C9). A machine without
  `nvidia-smi` or CUDA still passes the check and runs on the CPU fallback;
  the checker only prints the driver install command as information.

## What a full run does

1. Checks every tool in the table above.
2. For each missing required tool, prints the exact install command and
   asks `[y/N]` before running it (`--yes` skips the prompt). Nothing is
   installed silently, and a closed stdin answers No. The four ffmpeg
   encoders share one ffmpeg install. Optional GPU tools are reported,
   never auto-installed (driver installs can need a reboot).
3. Runs `pnpm install --frozen-lockfile`.
4. Runs `(cd py && uv sync --all-packages)` when `py/pyproject.toml`
   exists (it lands with task P0.06); otherwise skips that step.
5. Fetches the fonts listed in `scripts/fonts.json` into `assets/fonts/`
   with SHA-256 verification (below).
6. Re-checks and prints the final report, or the JSON summary with
   `--json`.

Installing the HyperFrames browser is deliberately not part of this script
yet: the HyperFrames version is pinned by task P0.05, and its browser
install step lands with that pin.

## Fonts

`scripts/fonts.json` pins Vazirmatn v33.003 (SIL Open Font License 1.1,
weights 400, 500, 600, 700, 800 and 900, plus `OFL.txt`) by URL and
SHA-256. A full run downloads each file to a temporary name in
`assets/fonts/`, verifies the hash, and only then moves it into place, so
a failed or corrupt download never leaves a half file under a final name.
A file already present with a matching hash is skipped: a second run of
`setup.sh` downloads nothing and changes nothing.

Downloaded `.ttf` files and `OFL.txt` are fetched artifacts, not source: they
are gitignored (`assets/fonts/` keeps only `.gitkeep` in git), and the
fetcher downloads and SHA-256 verifies `OFL.txt` just like the `.ttf` files.
Regenerate them any time by deleting the `.ttf` files and running
`bash setup.sh`.

## Implementation notes

- `setup.sh` runs under `set -euo pipefail` and resolves its own directory,
  so it works from any working directory.
- `scripts/versions.json` and `scripts/fonts.json` are read with `python3`
  when available and `node` otherwise. Stock Ubuntu has no `jq`, and this
  script must not depend on one.
- `--check-only` writes nothing: no installs, no downloads, no files in
  HOME. Its JSON output is byte-identical across repeated runs on the
  same machine.

## Troubleshooting

- **A tool reports "MISSING or below minimum" but is installed.** The
  recorded minimums are exact reference versions; an older patch release
  (for example node 22.20.0 against a 22.22.3 minimum) fails by design.
  Either upgrade the tool or relax that one minimum in
  `scripts/versions.json`.
- **The install prompt never appears in `--json` mode.** Prompts are
  written to stderr so stdout stays clean JSON; pass `--yes` in scripts
  and automation.
- **Font download fails.** Check network access to
  `raw.githubusercontent.com`, then re-run; verified files are kept and
  only the missing ones are fetched again.
