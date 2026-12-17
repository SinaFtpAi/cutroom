# Demo sources and licences

All footage in the demo workspace is synthetic. No frame comes from a real
creator or a real production. The clips are generated locally by
`cutwright init --demo` with `ffmpeg` test patterns and a sine tone, so the
demo needs no download and no network.

| Set                  | Used by                                 | Source                                                    | Licence            | Size limit           |
| -------------------- | --------------------------------------- | --------------------------------------------------------- | ------------------ | -------------------- |
| `demo-en` host clips | `demo-en` reel, story and youtube edits | Synthetic `testsrc2` video and sine tone made with ffmpeg | CC0 1.0 (own work) | Under 50 MB per clip |
| `demo-fa` host clips | `demo-fa` reel, story and youtube edits | Synthetic `testsrc2` video and sine tone made with ffmpeg | CC0 1.0 (own work) | Under 50 MB per clip |

The generated files stay inside each edit's gitignored `footage/` folder and
are never committed. The scripts, presets and playbooks under `demo/` are
plain data files of this repository.
