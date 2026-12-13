#!/usr/bin/env node
/**
 * Coverage check for the P10.00 design spec and clickable mock.
 *
 * Pins the Done-when of P10.00: the spec (`../studio-design.md`) and the
 * static mock (`index.html`, `tokens.css`, `styles.css`, `app.js`) cover
 * every page phase P10 builds (P10.01 to P10.14 plus the dashboard,
 * proposals and issues pages that `factory.md` section 2 puts in the
 * app), in both languages and themes, with the performance budgets and
 * breakpoint rules the spec promises. Exit code 1 lists every gap.
 *
 * Run: `node plan/design/mock/check-mock.mjs`
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const mockDir = dirname(fileURLToPath(import.meta.url));
const designDir = join(mockDir, "..");

/** Every page this phase builds, by mock page id (see the spec page table). */
const REQUIRED_PAGES = [
  "sign-in",
  "inbox",
  "projects",
  "project",
  "edit",
  "upload",
  "script",
  "takes",
  "rough-cut",
  "look",
  "captions",
  "graphics-sound",
  "final",
  "queue",
  "creators",
  "formats",
  "dashboard",
  "proposals",
  "issues",
];

const failures = [];
function check(condition, message) {
  if (!condition) failures.push(message);
}
function readIfPresent(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

// The spec file.
const specPath = join(designDir, "studio-design.md");
const spec = readIfPresent(specPath);
check(spec.length > 0, "plan/design/studio-design.md is missing");
for (const pageId of REQUIRED_PAGES) {
  check(
    spec.includes("`" + pageId + "`"),
    "spec page table does not mention mock page `" + pageId + "`",
  );
}
for (const needed of [
  "1.5 s",
  "150 ms",
  "prefers-reduced-motion",
  "Claude Code browser pane",
  "phone",
  "command box",
  "progress",
]) {
  check(spec.includes(needed), "spec does not mention: " + needed);
}
check(!/[—–]/.test(spec), "spec contains an em dash or en dash");

// The mock files.
const html = readIfPresent(join(mockDir, "index.html"));
const tokensCss = readIfPresent(join(mockDir, "tokens.css"));
const stylesCss = readIfPresent(join(mockDir, "styles.css"));
const appJs = readIfPresent(join(mockDir, "app.js"));
check(html.length > 0, "mock/index.html is missing");
check(tokensCss.length > 0, "mock/tokens.css is missing");
check(stylesCss.length > 0, "mock/styles.css is missing");
check(appJs.length > 0, "mock/app.js is missing");

for (const pageId of REQUIRED_PAGES) {
  check(
    html.includes('data-page="' + pageId + '"'),
    "mock has no section for page: " + pageId,
  );
  check(
    html.includes('href="#/' + pageId + '"'),
    "mock nav does not link to page: " + pageId,
  );
}
check(
  html.includes('href="tokens.css"') && html.includes('href="styles.css"'),
  "mock does not load tokens.css and styles.css",
);
check(html.includes('src="app.js"'), "mock does not load app.js");
check(html.includes('name="viewport"'), "mock has no viewport meta tag");
check(html.includes("skip to content"), "mock has no skip link");
/* The skip link targets #main, which is not a route: main must be
 * focusable and the router must guard non-route hashes (below the
 * catalogue checks the app.js guard itself is pinned). */
check(
  html.includes('id="main" tabindex="-1"'),
  "main is not focusable for the skip link",
);
check(
  appJs.includes('startsWith("#/")') &&
    appJs.includes('getElementById("main")'),
  "router does not guard hashes that are not routes (skip link would change page)",
);
/* A fresh load at a non-route hash (#main from a skip-link history
 * entry, or the empty fragment #) has no visible page yet: .page is
 * display:none until showPage adds is-visible, and routeFromHash()
 * is the only startup route. The non-route branch must therefore
 * fall back to inbox when no .page.is-visible exists, or the mock
 * renders an empty main area until a nav link is clicked. */
const routeFromHashStart = appJs.indexOf("function routeFromHash()");
const routeFromHashEnd = appJs.indexOf(
  "window.addEventListener",
  routeFromHashStart,
);
const routeFromHashBlock =
  routeFromHashStart >= 0 && routeFromHashEnd > routeFromHashStart
    ? appJs.slice(routeFromHashStart, routeFromHashEnd)
    : "";
check(
  routeFromHashBlock.includes('querySelector(".page.is-visible")') &&
    routeFromHashBlock.includes('showPage("inbox")'),
  "router does not fall back to inbox when a non-route hash loads with no page visible (#main or # would render an empty main area)",
);
/* Frame-exact example: at 24 fps, 4.0 to 8.0 s is frames 96 to 192
 * (216/24 = 9 s). P10.04 copies this example, so the wrong end frame
 * must never come back in the spec or any mock occurrence. */
check(
  !spec.includes("96 to 216") && !html.includes("96 to 216"),
  "spec or mock still shows frames 96 to 216 for 4.0 to 8.0 s at 24 fps",
);
check(
  spec.includes("frames 96 to 192") && html.includes("frames 96 to 192"),
  "spec or mock lacks the correct frame range 96 to 192 for 4.0 to 8.0 s",
);
check(html.includes('role="progressbar"'), "mock has no progressbar example");
check(
  html.includes('id="command-box"'),
  "mock has no command box on the shell",
);
check(
  html.includes('aria-live="polite"'),
  "mock has no polite live region for event updates",
);
check(!/[—–]/.test(html), "mock user-visible text contains an em/en dash");
check(
  !/(^|\s)(ml-|mr-|pl-|pr-|text-left|text-right|left:|right:)/.test(stylesCss),
  "styles.css uses physical direction utilities instead of logical ones",
);

// Every UI string key used in the HTML exists in both language catalogues.
const usedKeys = [...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]);
check(usedKeys.length >= 40, "mock marks too few strings for translation");
const enStart = appJs.indexOf("en: {");
const faStart = appJs.indexOf("fa: {");
check(enStart >= 0 && faStart > enStart, "app.js lacks en/fa catalogues");
if (enStart >= 0 && faStart > enStart) {
  const enBlock = appJs.slice(enStart, faStart);
  const faBlock = appJs.slice(faStart);
  const keyPattern = /"([a-z0-9-]+)":/g;
  const enKeys = new Set([...enBlock.matchAll(keyPattern)].map((m) => m[1]));
  const faKeys = new Set([...faBlock.matchAll(keyPattern)].map((m) => m[1]));
  for (const key of new Set(usedKeys)) {
    check(enKeys.has(key), "en catalogue missing key: " + key);
    check(faKeys.has(key), "fa catalogue missing key: " + key);
  }
  for (const key of enKeys) {
    check(faKeys.has(key), "fa catalogue missing en key: " + key);
  }
}
check(
  appJs.includes("document.documentElement.dir"),
  "app.js does not switch document direction for fa",
);

/* Station strip and priority chips are UI labels, not data: a label
 * with no data-i18n never switches language, and the catalogue loop
 * above cannot see a key that was never used. Fail on presence. */
for (const match of html.matchAll(
  /<a class="station-step[^"]*"[^>]*>([\s\S]*?)<\/a>/g,
)) {
  check(
    /data-i18n="[^"]+"/.test(match[1]),
    "station-step label has no data-i18n: " + match[1].trim(),
  );
}
for (const match of html.matchAll(
  /<span class="chip[^"]*"([^>]*)>([^<]*)<\/span>/g,
)) {
  if (match[2].trim()) {
    check(
      match[1].includes("data-i18n="),
      "chip label has no data-i18n: " + match[2].trim(),
    );
  }
}

// Tokens: light and dark, type, spacing, motion, breakpoints.
for (const token of [
  "--color-bg:",
  "--color-surface:",
  "--color-text:",
  "--color-accent:",
  "--color-danger:",
  "--color-focus:",
  "--color-player-overlay:",
  "--color-player-overlay-soft:",
  "--color-player-overlay-strong:",
  "--color-scrim:",
  "--text-base:",
  "--text-lg:",
  "--space-4:",
  "--radius-md:",
  "--shadow-md:",
  "--motion-fast:",
]) {
  check(tokensCss.includes(token), "tokens.css lacks token: " + token);
}
check(
  tokensCss.includes('[data-theme="dark"]'),
  "tokens.css has no dark theme override block",
);
check(
  tokensCss.includes("@media (prefers-reduced-motion: reduce)"),
  "tokens.css does not honour prefers-reduced-motion",
);
for (const breakpoint of ["719px", "1099px"]) {
  check(
    stylesCss.includes(breakpoint),
    "styles.css lacks breakpoint boundary: " + breakpoint,
  );
}

/* Token-only contract (spec section 2): component styles must not
 * carry raw colours. Comments may name a token value, so strip them
 * before scanning for rgb() or hex values. */
const stylesWithoutComments = stylesCss.replace(/\/\*[\s\S]*?\*\//g, "");
check(
  !/rgb\(/.test(stylesWithoutComments) &&
    !/#[0-9a-fA-F]{3,8}\b/.test(stylesWithoutComments),
  "styles.css uses raw colours outside tokens.css (rgb() or hex value)",
);
for (const token of [
  "--color-player-overlay",
  "--color-player-overlay-soft",
  "--color-player-overlay-strong",
  "--color-scrim",
]) {
  check(spec.includes(token), "spec token table lacks token: " + token);
}

/* Pane band (720px to 1099px): labels must stay in the accessibility
 * tree. display:none on the brand text, nav labels or the sidebar
 * foot would blank the rail and hide the sign-in link, so forbid it
 * in the pane block and require the glyphs and visual hiding. */
const paneStart = stylesCss.indexOf("@media (max-width: 1099px)");
const paneEnd = stylesCss.indexOf("@media (max-width: 719px)", paneStart);
const paneBlock =
  paneStart >= 0 && paneEnd > paneStart
    ? stylesCss.slice(paneStart, paneEnd)
    : "";
check(paneBlock.length > 0, "styles.css has no pane (max-width: 1099px) block");
check(
  !/(brand-text|nav-label|sidebar-foot)[^}]*display:\s*none/.test(paneBlock),
  "pane block display:none hides brand, nav labels or sidebar foot",
);
check(
  paneBlock.includes("clip-path: inset(50%)"),
  "pane block does not visually hide labels with the visually-hidden technique",
);
check(
  paneBlock.includes(".nav-glyph"),
  "pane block does not show a visible glyph per nav destination",
);
check(
  (html.match(/class="nav-glyph"/g) || []).length >= 9,
  "mock nav lacks a short visible glyph per destination (including sign-in)",
);

// The issues empty state offers its next action (spec section 7).
const issuesSection = html.slice(html.indexOf('data-page="issues"'));
const issuesBlock = issuesSection.slice(0, issuesSection.indexOf("</section>"));
/* The element bearing the clear-filter key must itself be the
 * action: any button elsewhere in the section (the verdict buttons)
 * must not satisfy this pin if clear-filter becomes a span. */
const clearFilterTag = issuesBlock.match(
  /<([a-z][a-z0-9-]*)\b[^>]*data-i18n="clear-filter"/i,
);
check(
  clearFilterTag !== null &&
    (clearFilterTag[1] === "button" || clearFilterTag[1] === "a"),
  "issues empty state clear-filter element is not a button or link",
);

// The neutral default ships two Persian weights only (spec section 16.4).
const fontFiles = [...tokensCss.matchAll(/Vazirmatn-([A-Za-z]+)\.ttf/g)].map(
  (m) => m[1],
);
check(
  fontFiles.length === 2 &&
    fontFiles.includes("Regular") &&
    fontFiles.includes("SemiBold"),
  "tokens.css must reference exactly Vazirmatn Regular and SemiBold, got: " +
    fontFiles.join(", "),
);

// Text and control boundaries meet WCAG AA in both themes (spec section 2.1).
function themeTokens(selector) {
  const start = tokensCss.indexOf(selector);
  if (start < 0) return {};
  const open = tokensCss.indexOf("{", start);
  const close = tokensCss.indexOf("\n}", open);
  const values = {};
  for (const match of tokensCss
    .slice(open + 1, close)
    .matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-f]{6});/g)) {
    values[match[1]] = match[2];
  }
  return values;
}
function luminance(hex) {
  const channels = [1, 3, 5].map((offset) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928
      ? value / 12.92
      : Math.pow((value + 0.055) / 1.055, 2.4);
  });
  return (
    0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
  );
}
function contrast(foreground, background) {
  const first = luminance(foreground);
  const second = luminance(background);
  return (
    (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
  );
}
const lightTokens = themeTokens(":root {");
const darkTokens = { ...lightTokens, ...themeTokens('[data-theme="dark"]') };
const contrastPairs = [
  ["--color-text", "--color-surface", 4.5],
  ["--color-text-muted", "--color-surface", 4.5],
  ["--color-accent", "--color-surface", 4.5],
  ["--color-accent", "--color-accent-soft", 4.5],
  ["--color-on-accent", "--color-accent", 4.5],
  ["--color-on-accent", "--color-accent-hover", 4.5],
  ["--color-danger", "--color-surface", 4.5],
  ["--color-success", "--color-surface", 4.5],
  ["--color-warning", "--color-surface", 4.5],
  ["--color-focus", "--color-surface", 3],
  ["--color-border-strong", "--color-surface", 3],
  ["--color-border-strong", "--color-surface-sunken", 3],
  ["--color-text-faint", "--color-surface", 4.5],
  ["--color-success", "--color-success-soft", 4.5],
  ["--color-warning", "--color-warning-soft", 4.5],
  ["--color-danger", "--color-danger-soft", 4.5],
  ["--color-info", "--color-info-soft", 4.5],
];
for (const [themeName, themeValues] of [
  ["light", lightTokens],
  ["dark", darkTokens],
]) {
  for (const [foreground, background, minimum] of contrastPairs) {
    const ratio = contrast(themeValues[foreground], themeValues[background]);
    check(
      ratio >= minimum,
      themeName +
        " " +
        foreground +
        " on " +
        background +
        " is " +
        ratio.toFixed(2) +
        ":1, below " +
        minimum +
        ":1",
    );
  }
}

if (failures.length > 0) {
  console.error("FAIL plan/design mock coverage (" + failures.length + "):");
  for (const failure of failures) console.error("  - " + failure);
  process.exit(1);
}
console.log(
  "PASS plan/design mock coverage: " +
    REQUIRED_PAGES.length +
    " pages, " +
    new Set(usedKeys).size +
    " i18n keys in en and fa, light and dark tokens",
);
