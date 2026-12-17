// Series engine library (task P5.06): the deterministic helpers of the
// Studio Production Ready stage engine, ported as a block library module
// for series blocks. Pure functions of the frame number: no wall clock,
// no unseeded randomness, no network (constitution C3). Data the Studio
// engine read from globals (timeline, words, camera, reel effects, music
// kicks) is passed in here, so a block supplies its own frame data and
// the library never reaches back into a page. Caption bidi and highlight
// HTML are not ported: they live in @cutwright/text (captionLinesToHtml),
// which the caption blocks mount. Page assembly (the old window.seek
// dispatch over layers) belongs to the Cutwright composition generator.
(function (global) {
  'use strict';

  const FPS = 30;
  const BAND_H = 760;

  // The series palette, exact hex values from the Studio engine. The
  // caption swatches capBad/capSafe/capBlue/capBrand are the colours the
  // band caption block carries in its stylesheet; a test pins the two
  // copies together so canvas props and DOM captions never drift apart.
  const C = {
    band: '#0E0E11',
    band2: '#14141A',
    panel: '#1B1B22',
    panel2: '#23232C',
    line: '#2C2C36',
    line2: '#3A3A46',
    text: '#F2F2F4',
    dim: '#8C8C98',
    faint: '#55555F',
    red: '#FF4D4D',
    redHi: '#FF7A7A',
    redDeep: '#3A1418',
    green: '#2BD67B',
    greenHi: '#6BF0A6',
    greenDeep: '#0E3322',
    blue: '#4C9BFF',
    blueHi: '#86BCFF',
    blueDeep: '#0F2747',
    ember: '#FF5A1F',
    emberHi: '#FF8A4C',
    emberDeep: '#3A1A0E',
    amber: '#FFB020',
    white: '#FFFFFF',
    traffic: ['#FF5F57', '#FEBC2E', '#28C840'],
    capBad: '#FF6B6B',
    capSafe: '#34D399',
    capBlue: '#5BA8FF',
    capBrand: '#FF8A4C',
  };
  const ZONE = { x0: 60, y0: 190, x1: 1020, y1: 680 };
  const CENTER = [540, 420];
  const PUSH_MAX = 0.04;
  const PUSH_STEP = 0.01; // per second
  const SCENE_SCALE = 1.12; // scenes are drawn on a 960 px wide zone, then scaled up about CENTER for phone size

  // ---- timing and easing (f = reel frame) ----
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeOutCubic = (t) => 1 - Math.pow(1 - clamp(t), 3);
  const easeInCubic = (t) => Math.pow(clamp(t), 3);
  const easeInOutCubic = (t) => {
    const u = clamp(t);
    return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
  };
  const easeOutQuart = (t) => 1 - Math.pow(1 - clamp(t), 4);
  // critically damped 0 to 1 that settles in `dur` frames, no overshoot
  function damp(f, start, dur = 12) {
    if (f <= start) return 0;
    const w = 6.5 / dur,
      t = f - start;
    if (t >= dur) return 1;
    return clamp((1 - (1 + w * t) * Math.exp(-w * t)) / (1 - 7.5 * Math.exp(-6.5)));
  }
  // appear: opacity 0 to 1 and scale 0.9 to 1 over dur f. {a, s}
  function appear(f, start, dur = 7) {
    if (f < start) return { a: 0, s: 0.9 };
    const t = easeOutCubic((f - start) / dur);
    return { a: t, s: lerp(0.9, 1, t) };
  }
  // leave: 1 until start, then down to 0 over dur f
  const leave = (f, start, dur = 8) => (f < start ? 1 : 1 - easeInOutCubic((f - start) / dur));
  // slam: a hit landing. Opacity in 2 f, scale `from` to 1 in dur f, no overshoot. {a, s}
  function slam(f, start, dur = 5, from = 1.35) {
    if (f < start) return { a: 0, s: from };
    const t = clamp((f - start) / dur);
    return { a: clamp((f - start + 1) / 2), s: 1 + (from - 1) * Math.pow(1 - t, 3) };
  }
  function pulseAt(f, start, dur = 6, amp = 0.12) {
    const t = (f - start) / dur;
    return t < 0 || t >= 1 ? 1 : 1 + amp * (1 - t) * (1 - t);
  }
  // Music kick strength at frame f from measured [frame, strength] kicks
  // in frame order: each kick decays exponentially over about 12 frames.
  function kick(f, kicks) {
    let v = 0;
    for (const [k, s] of kicks || []) {
      if (k > f) break;
      if (f - k < 12) v = Math.max(v, s * Math.exp(-(f - k) / 3.5));
    }
    return clamp(v);
  }
  // particles launched every `period` f from `start` (launch < end), each living `travel` f -> [{k, t}]
  function stream(f, start, period, travel, end = Infinity) {
    const out = [];
    if (f < start) return out;
    for (let k = Math.floor((f - start) / period); k >= 0; k--) {
      const l = start + k * period;
      if (l >= end) continue;
      if (f - l >= travel) break;
      out.push({ k, t: (f - l) / travel });
    }
    return out;
  }
  function noise(n, seed = 0) {
    const x = Math.sin(n * 12.9898 + seed * 78.233) * 43758.5453;
    return (x - Math.floor(x)) * 2 - 1;
  }
  function mix(hexA, hexB, t) {
    const a = parseInt(hexA.slice(1), 16),
      b = parseInt(hexB.slice(1), 16);
    const ch = (n, s) => (n >> s) & 255;
    const rgb = [16, 8, 0].map((s) => Math.round(lerp(ch(a, s), ch(b, s), clamp(t))));
    return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
  }
  function rgba(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  // ---- drawing helpers ----
  function rrect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
  }
  function text(
    ctx,
    s,
    x,
    y,
    {
      size = 32,
      weight = 600,
      family = 'Geist',
      color = C.text,
      align = 'left',
      alpha = 1,
      spacing = 0,
      baseline = 'alphabetic',
    } = {},
  ) {
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.font = `${weight} ${size}px "${family}"`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    if (spacing) ctx.letterSpacing = `${spacing}px`;
    ctx.fillText(s, x, y);
    const w = ctx.measureText(s).width;
    ctx.restore();
    return w;
  }
  function measure(ctx, s, size, weight = 600, family = 'Geist', spacing = 0) {
    ctx.save();
    ctx.font = `${weight} ${size}px "${family}"`;
    if (spacing) ctx.letterSpacing = `${spacing}px`;
    const w = ctx.measureText(s).width;
    ctx.restore();
    return w;
  }
  // fixed-slot digits so counters never jitter
  function numeral(
    ctx,
    s,
    x,
    y,
    {
      size = 66,
      weight = 800,
      family = 'Barlow Condensed',
      color = C.text,
      align = 'left',
      alpha = 1,
    } = {},
  ) {
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.font = `${weight} ${size}px "${family}"`;
    ctx.fillStyle = color;
    ctx.textBaseline = 'alphabetic';
    // Latin digits sit in fixed left-to-right slots; on an RTL host page the
    // canvas default 'start' alignment would right-align each digit instead.
    ctx.direction = 'ltr';
    ctx.textAlign = 'left';
    const slot = Math.max(...[...'0123456789'].map((d) => ctx.measureText(d).width));
    const ws = [...s].map((ch) => (/[0-9]/.test(ch) ? slot : ctx.measureText(ch).width));
    const total = ws.reduce((a, b) => a + b, 0);
    let cx = align === 'right' ? x - total : align === 'center' ? x - total / 2 : x;
    [...s].forEach((ch, i) => {
      ctx.fillText(ch, cx + (ws[i] - ctx.measureText(ch).width) / 2, y);
      cx += ws[i];
    });
    ctx.restore();
    return total;
  }
  function withAppear(ctx, ap, cx, cy, fn) {
    if (ap.a <= 0.001) return;
    ctx.save();
    ctx.globalAlpha *= ap.a;
    ctx.translate(cx, cy);
    ctx.scale(ap.s, ap.s);
    ctx.translate(-cx, -cy);
    fn();
    ctx.restore();
  }
  function withScale(ctx, s, cx, cy, alpha, fn) {
    if (alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.translate(cx, cy);
    ctx.scale(s, s);
    ctx.translate(-cx, -cy);
    fn();
    ctx.restore();
  }
  function glow(ctx, color, blur, fn) {
    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = blur;
    fn();
    ctx.restore();
  }

  // ---- grain (seeded linear congruential stream, same tiles as Studio) ----
  function makeGrain(w, h) {
    const tiles = [];
    let seed = 12345;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let k = 0; k < 8; k++) {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d');
      const img = g.createImageData(w, h);
      for (let i = 0; i < w * h; i++) {
        const v = rnd() < 0.5 ? 0 : 255;
        img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
        img.data[i * 4 + 3] = Math.round(rnd() * 255 * 0.07);
      }
      g.putImageData(img, 0, 0);
      tiles.push(c);
    }
    return tiles;
  }
  function grain(ctx, f, tiles, amount = 1) {
    ctx.save();
    ctx.globalAlpha *= amount;
    ctx.drawImage(tiles[Math.floor(f / 2) % tiles.length], 0, 0);
    ctx.restore();
  }

  // ---- coded lookup failures (CR-E6104) ----
  // Quality §3 item 5: every error path raises a registered finding
  // code with a message and a hint. This plain-JavaScript library has
  // no imports (it runs alone in a block page), so it carries the
  // finding shape itself, exactly like the @cutwright/graphics runtime
  // bundle: an Error with `code` and a `finding` record (severity,
  // message, hint, docs page) a host can render without this file.
  function lookupFailedError(message, hint) {
    const error = new Error(message);
    error.name = 'CutwrightRuntimeError';
    error.code = 'CR-E6104';
    error.finding = {
      code: 'CR-E6104',
      severity: 'error',
      message,
      hint,
      docs: 'docs/findings/CR-E6104.md',
    };
    return error;
  }

  // ---- lookups over timeline data passed in by the caller ----
  // The shapes are the generator/runtime ones a mounted block actually
  // receives (LayerDataDocument in packages/graphics/src/generate.ts,
  // CutwrightWord/CutwrightSegment in the runtime): segments carry
  // {id, startFrame, endFrame} in frames and words carry
  // {segmentId, text, startFrame, endFrame} in frames, never the old
  // Studio {f0, f1, line} / {seg, start, end} seconds shapes.
  const segAt = (segments, f) =>
    segments.find((s) => f >= s.startFrame && f < s.endFrame) || segments[segments.length - 1];
  // Fractional frames floor to the frame they fall in, like the
  // runtime cameraAtFrame; rounding picked the next frame early.
  const camAt = (camera, f) => camera[clamp(Math.floor(f), 0, camera.length - 1)];
  const segById = (segments, id) => segments.find((s) => s.id === id);
  // Frame of the n-th word `w` in segment `seg` (startFrame, or
  // endFrame with end=true); throws a coded CR-E6104 lookup failure
  // when the segment holds no such occurrence. Words already carry
  // frames, so no fps conversion happens here; a trailing fps argument
  // from an old Studio call site is ignored by JavaScript.
  function W(words, seg, w, n = 0, end = false) {
    const hits = words.filter((x) => x.segmentId === seg && x.text === w);
    if (!hits[n]) {
      throw lookupFailedError(
        `Word '${w}' occurrence ${n} was not found in segment '${seg}' (${hits.length} matching word(s) there).`,
        `Check the segment id and word text against the words in the installed layer data; segment '${seg}' holds ${hits.length} matching word(s).`,
      );
    }
    return end ? hits[n].endFrame : hits[n].startFrame;
  }

  // ---- effects over caller-supplied reel cue lists ----
  // flash [f, colour, peak, dur]: strongest live flash wins; colour may be
  // a palette key or a raw hex value.
  function flashAt(f, flashes, palette = C) {
    let best = null;
    for (const [fr, col, peak, dur] of flashes || []) {
      if (f < fr || f >= fr + dur) continue;
      const a = peak * Math.pow(1 - (f - fr) / dur, 2);
      if (!best || a > best.a) best = { color: palette[col] || col, a };
    }
    return best;
  }
  // shake [f, amp, dur]: decaying deterministic jitter from the frame seed.
  function shakeAt(f, shakes) {
    let sx = 0,
      sy = 0;
    for (const [fr, amp, dur] of shakes || []) {
      if (f < fr || f >= fr + dur) continue;
      const d = amp * Math.pow(1 - (f - fr) / dur, 1.5);
      sx += d * noise(f, 1);
      sy += d * noise(f, 2);
    }
    return { sx, sy };
  }
  // dark [[f0, f1, alpha]]: first live darkening wins.
  function darkAt(f, darks) {
    for (const [a, b, al] of darks || []) if (f >= a && f < b) return al;
    return 0;
  }
  // tint [[f0, f1, colour, alpha, fadeIn, fadeOut]]: mood washes with edge
  // fades, returned as [colour, alpha] pairs in cue order.
  function tintAt(f, tints, palette = C) {
    const out = [];
    for (const [a, b, col, al, fi = 6, fo = 6] of tints || []) {
      if (f < a || f >= b + fo) continue;
      const k = Math.min(clamp((f - a) / fi), f < b ? 1 : 1 - clamp((f - b) / fo));
      out.push([palette[col] || col, al * k]);
    }
    return out;
  }

  // ---- band pieces ----
  function dotGrid(ctx, f, kickValue) {
    const k = kickValue || 0;
    ctx.save();
    ctx.fillStyle = '#FFFFFF';
    for (let y = 34; y < BAND_H - 40; y += 36) {
      for (let x = 18; x < 1080; x += 36) {
        const d = Math.hypot(x - 540, y - 400) / 700;
        ctx.globalAlpha = 0.045 + 0.075 * k * (1 - clamp(d));
        ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
      }
    }
    ctx.restore();
  }
  function badge(ctx, f, reel, kickValue) {
    const R = reel || {};
    if (R.badge === false) return; // a reel outside the series (badge = false) shows no series badge
    const x = 64,
      y = 150,
      k = kickValue || 0;
    glow(ctx, C.green, 10 + 14 * k, () => {
      ctx.fillStyle = C.green;
      ctx.beginPath();
      ctx.arc(x + 8, y - 10, 7, 0, Math.PI * 2);
      ctx.fill();
    });
    const w = text(ctx, 'PRODUCTION READY', x + 28, y, {
      size: 26,
      weight: 700,
      family: 'Geist Mono',
      color: C.dim,
      spacing: 2,
    });
    text(ctx, `· ${R.ep}`, x + 40 + w, y, {
      size: 26,
      weight: 700,
      family: 'Geist Mono',
      color: C.ember,
      spacing: 2,
    });
  }
  // the pipeline strip: one node per step, lit on its frame; current = ember, done = green
  const STRIP = { y: 736, x0: 150, x1: 930, r: 12 };
  function strip(ctx, f, reel, kickValue) {
    const R = reel || {};
    const steps = R.steps || [];
    if (!steps.length || f < R.stripFrom) return;
    const a = easeOutCubic((f - R.stripFrom) / 10);
    const n = steps.length;
    const xs = steps.map((_, i) => lerp(STRIP.x0, STRIP.x1, n === 1 ? 0.5 : i / (n - 1)));
    let lit = -1;
    steps.forEach((s, i) => {
      if (f >= s.f) lit = i;
    });
    ctx.save();
    ctx.globalAlpha *= a;
    ctx.lineCap = 'round';
    ctx.strokeStyle = C.line2;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(xs[0], STRIP.y);
    ctx.lineTo(xs[n - 1], STRIP.y);
    ctx.stroke();
    if (lit >= 0) {
      // the fill runs to the current node with a short damped travel
      const prev = lit > 0 ? xs[lit - 1] : xs[0];
      const xFill = lerp(prev, xs[lit], damp(f, steps[lit].f, 12));
      const g = ctx.createLinearGradient(xs[0], 0, xs[n - 1], 0);
      g.addColorStop(0, C.green);
      g.addColorStop(1, C.greenHi);
      ctx.strokeStyle = g;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(xs[0], STRIP.y);
      ctx.lineTo(xFill, STRIP.y);
      ctx.stroke();
    }
    const allDone = R.stripDone !== undefined && f >= R.stripDone;
    steps.forEach((s, i) => {
      const x = xs[i];
      const on = i <= lit;
      const current = i === lit && !allDone;
      const sc = on ? pulseAt(f, s.f, 8, 0.45) : 1;
      ctx.save();
      ctx.translate(x, STRIP.y);
      ctx.scale(sc, sc);
      if (current) {
        const k = kickValue || 0;
        glow(ctx, C.ember, 16 + 18 * k, () => {
          ctx.fillStyle = C.ember;
          ctx.beginPath();
          ctx.arc(0, 0, STRIP.r, 0, Math.PI * 2);
          ctx.fill();
        });
        ctx.strokeStyle = rgba(C.ember, 0.35 + 0.3 * k);
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(0, 0, STRIP.r + 8, 0, Math.PI * 2);
        ctx.stroke();
      } else if (on) {
        ctx.fillStyle = C.green;
        ctx.beginPath();
        ctx.arc(0, 0, STRIP.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = C.band;
        ctx.lineWidth = 3.5;
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(-5.5, 0.5);
        ctx.lineTo(-1.5, 4.5);
        ctx.lineTo(6, -4);
        ctx.stroke();
      } else {
        ctx.fillStyle = C.band;
        ctx.strokeStyle = C.line2;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(0, 0, STRIP.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    });
    ctx.restore();
  }

  // Line identity for the push run: the runtime segment shape groups
  // jump-cut pieces of one spoken line under one lineId. Generator
  // LayerDataDocument segments carry no lineId, so there each segment
  // is its own line and the push restarts at its startFrame unless a
  // caller augments the segments with lineId.
  const lineIdentity = (segment) => segment.lineId ?? segment.id;
  // the band push runs per line: from the first frame of the run of back to back segments of the same line, so a
  // punch on the face or a jump cut inside a line does not snap the band back (reel 08 v2)
  function lineStart(segments, f) {
    let i = segments.indexOf(segAt(segments, f));
    while (
      i > 0 &&
      lineIdentity(segments[i - 1]) === lineIdentity(segments[i]) &&
      segments[i - 1].endFrame === segments[i].startFrame
    )
      i--;
    return segments[i].startFrame;
  }
  function pushAt(segments, f, fps = FPS) {
    return 1 + Math.min(PUSH_MAX, (PUSH_STEP * (f - lineStart(segments, f))) / fps);
  }

  // source pixels (the 2160x3840 camera frame) to this frame's output pixels, for drawing things fixed to the room
  function srcTransform(ctx, cam) {
    ctx.setTransform(cam.scale, 0, 0, cam.scale, -cam.x0 * cam.scale, -cam.y0 * cam.scale);
  }

  const SeriesLib = {
    C,
    ZONE,
    CENTER,
    FPS,
    BAND_H,
    STRIP,
    PUSH_MAX,
    PUSH_STEP,
    SCENE_SCALE,
    srcTransform,
    makeGrain,
    grain,
    camAt,
    segAt,
    segById,
    lineStart,
    pushAt,
    clamp,
    lerp,
    easeOutCubic,
    easeInCubic,
    easeInOutCubic,
    easeOutQuart,
    damp,
    appear,
    leave,
    slam,
    pulseAt,
    kick,
    stream,
    noise,
    mix,
    rgba,
    rrect,
    text,
    measure,
    numeral,
    withAppear,
    withScale,
    glow,
    W,
    wordFrame: W,
    flashAt,
    shakeAt,
    darkAt,
    tintAt,
    dotGrid,
    badge,
    strip,
  };
  global.SeriesLib = SeriesLib;
  if (typeof module !== 'undefined' && module.exports) module.exports = SeriesLib;
})(typeof window !== 'undefined' ? window : globalThis);
