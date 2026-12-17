# Parity suite runtime vendors

These files are pinned, test-only copies of the three animation libraries
used by the P5.12 runtime parity fixtures. They are not runtime
dependencies of Cutwright packages; the tests copy them from here into
each temp workspace block's `assets/vendor/` folder so the renders stay
offline. GSAP comes from the pinned HyperFrames package's own vendor
folder; the files here cover the runtimes HyperFrames does not bundle.

The scripts keep a `.txt` suffix in git so Prettier and ESLint never
reformat or lint minified third-party code; `copyVendoredRuntime` in
`support.ts` copies them to their `.js` names inside the temp workspace.

| File                      | Upstream package | Version | Licence                        | Upstream URL                                                                      | SHA-256                                                            |
| ------------------------- | ---------------- | ------- | ------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `lottie_light.min.js.txt` | `lottie-web`     | 5.12.2  | MIT (`LICENSE-lottie-web.txt`) | `https://cdn.jsdelivr.net/npm/lottie-web@5.12.2/build/player/lottie_light.min.js` | `23cd2c01be3d4da8bb664645d03afaff40879c62dc5f8dfe075ab3aa35c108f3` |
| `anime.iife.min.js.txt`   | `animejs`        | 4.0.2   | MIT (`LICENSE-animejs.txt`)    | `https://cdn.jsdelivr.net/npm/animejs@4.0.2/lib/anime.iife.min.js`                | `39e1e0b33dddbf1b1b3c58f241329cb8c5dad4c8b244e3aa1a7fd71dd8a3fa8c` |
| `three.module.min.js.txt` | `three`          | 0.180.0 | MIT (`LICENSE-three.txt`)      | `https://cdn.jsdelivr.net/npm/three@0.180.0/build/three.module.min.js`            | `e2b5ee6bccd38fd6d8a2428546b83c5f2426d84b152ef82be8055556e3b40eb6` |
| `three.core.min.js.txt`   | `three`          | 0.180.0 | MIT (`LICENSE-three.txt`)      | `https://cdn.jsdelivr.net/npm/three@0.180.0/build/three.core.min.js`              | `61ba0df005b05991361d040d8ff670e1aadfd0ce7aeebd1fdb0725957a8957de` |

The HyperFrames runtime loads these libraries from the block page at
render time and seeks them through its Lottie, Anime.js and Three.js
adapters; the fixtures render real library output rather than DOM or
WebGL stubs.
