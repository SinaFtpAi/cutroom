// Series paper library (task P5.07): the paper-sheet drawing kit of
// the Studio stage (`stage/paper.js`, 2026-11-27, reels 14 and 15 v3),
// ported onto the P5.06 series engine library. Layout P: a full-frame
// flat sheet; face shots stay clean, and on a number the sheet wipes
// in from the right in 6 frames and lands on the word. Motion
// language is the Studio one: arrivals ease out, collapses ease in,
// slams 1.3 to 1 in 6 frames with no bounce, grows 9 frames, a landed
// number holds dead still while the sheet pushes in 1.2 percent a
// second. Flat 2D only. What is NOT ported is reel-global state: the
// source-seconds map `T`, the camera layout-P run table, `install`
// page stacking and the shake list belong to a reel spec and its
// cues, so this kit is pure drawing functions of (ctx, frame), loaded
// after `engine.js` and attached as `SeriesLib.paper`.
(function (global) {
  'use strict';
  const H = global.SeriesLib;
  const PAPER = '#EFEBE3',
    INK = '#17161B',
    MUTE = '#8C877D',
    RULE = '#D6CFC2',
    RED = '#D23A2A',
    GREEN = '#0F8F58';
  const BIG = 'Barlow Condensed';
  const WIPE = 6; // frames for the sheet to wipe in from the right

  // Horizontal wipe offset: full frame right at `start`, landed by start+WIPE.
  const wipeX = (f, start) =>
    start <= 0 ? 0 : 1080 * (1 - H.easeOutCubic((f - start + 1) / WIPE));
  // The sheet push: 1.2 percent a second from its landing run, capped at 4.
  const pushFrom = (f, start) => 1 + Math.min(0.04, (0.012 * Math.max(0, f - start)) / 30);

  // ---- type ----
  function stat(
    ctx,
    num,
    unit,
    cx,
    y,
    size,
    color,
    { unitColor = MUTE, alpha = 1, scale = 1 } = {},
  ) {
    if (alpha <= 0.001) return 0;
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.font = `800 ${size}px "${BIG}"`;
    const slot = Math.max(...[...'0123456789'].map((d) => ctx.measureText(d).width));
    const ws = [...num].map((ch) => (/[0-9]/.test(ch) ? slot : ctx.measureText(ch).width));
    const nw = ws.reduce((a, b) => a + b, 0);
    const us = Math.round(size * 0.36);
    ctx.font = `700 ${us}px "${BIG}"`;
    const uw = unit ? ctx.measureText(unit).width + size * 0.06 : 0;
    const total = nw + uw;
    const pivotY = y - size * 0.35;
    ctx.translate(cx, pivotY);
    ctx.scale(scale, scale);
    ctx.translate(-cx, -pivotY);
    let x = cx - total / 2;
    ctx.font = `800 ${size}px "${BIG}"`;
    ctx.fillStyle = color;
    ctx.textBaseline = 'alphabetic';
    // Latin digits and units sit in left-to-right slots; on an RTL host page
    // the canvas default 'start' alignment would right-align them instead.
    ctx.direction = 'ltr';
    ctx.textAlign = 'left';
    [...num].forEach((ch, i) => {
      ctx.fillText(ch, x + (ws[i] - ctx.measureText(ch).width) / 2, y);
      x += ws[i];
    });
    if (unit) {
      ctx.font = `700 ${us}px "${BIG}"`;
      ctx.fillStyle = unitColor;
      ctx.fillText(unit, x + size * 0.06, y);
    }
    ctx.restore();
    return total;
  }
  function statW(ctx, num, unit, size) {
    ctx.save();
    ctx.font = `800 ${size}px "${BIG}"`;
    const slot = Math.max(...[...'0123456789'].map((d) => ctx.measureText(d).width));
    const nw = [...num].reduce(
      (a, ch) => a + (/[0-9]/.test(ch) ? slot : ctx.measureText(ch).width),
      0,
    );
    ctx.font = `700 ${Math.round(size * 0.36)}px "${BIG}"`;
    const uw = unit ? ctx.measureText(unit).width + size * 0.06 : 0;
    ctx.restore();
    return nw + uw;
  }
  function label(
    ctx,
    s,
    x,
    y,
    { size = 50, color = INK, alpha = 1, family = 'Geist', weight = 700, align = 'center' } = {},
  ) {
    H.text(ctx, s, x, y, { size, weight, family, color, align, alpha });
  }
  function faLabel(ctx, s, x, y, { size = 56, color = MUTE, alpha = 1 } = {}) {
    ctx.save();
    ctx.direction = 'rtl';
    H.text(ctx, s, x, y, { size, weight: 800, family: 'Vazirmatn', color, align: 'center', alpha });
    ctx.restore();
  }

  // ---- motion ----
  const slamIn = (f, at) => H.slam(f, at, 6, 1.3);
  const grow = (f, at, dur = 9) => (f < at ? 0 : H.easeOutQuart((f - at + 1) / dur));
  const fall = (f, at, dur = 7) => (f < at ? 1 : 1 - H.easeInCubic((f - at + 1) / dur));
  const fadeIn = (f, at, dur = 6) => (f < at ? 0 : H.easeOutCubic((f - at + 1) / dur));
  function rise(ctx, f, at, fn) {
    if (f < at) return;
    const k = H.easeOutQuart((f - at + 1) / 6);
    ctx.save();
    ctx.globalAlpha *= k;
    ctx.translate(0, 24 * (1 - k));
    fn();
    ctx.restore();
  }
  function strike(ctx, f, at, x0, x1, y, dur = 5) {
    if (f < at) return;
    const k = H.easeOutCubic((f - at + 1) / dur);
    ctx.save();
    ctx.strokeStyle = RED;
    ctx.lineWidth = 10;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(H.lerp(x0, x1, k), y);
    ctx.stroke();
    ctx.restore();
  }

  // ---- shapes ----
  // a horizontal bar on the 912 px wide grid (x 84 to 996): length in px, filled
  function bar(ctx, x, y, w, h, color, alpha = 1) {
    if (w <= 0.5 || alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha *= alpha;
    H.rrect(ctx, x, y, w, h, Math.min(h / 2, 14, w / 2));
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
  }
  function chip(
    ctx,
    s,
    cx,
    cy,
    { w = 400, h = 160, filled = false, alpha = 1, scale = 1, size = 70 } = {},
  ) {
    if (alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.translate(cx, cy);
    ctx.scale(scale, scale);
    ctx.translate(-cx, -cy);
    H.rrect(ctx, cx - w / 2, cy - h / 2, w, h, 32);
    if (filled) {
      ctx.fillStyle = INK;
      ctx.fill();
    } else {
      ctx.fillStyle = PAPER;
      ctx.fill();
      ctx.strokeStyle = INK;
      ctx.lineWidth = 6;
      ctx.stroke();
    }
    if (s)
      H.text(ctx, s, cx, cy + size * 0.36, {
        size,
        weight: 700,
        color: filled ? PAPER : INK,
        align: 'center',
      });
    ctx.restore();
  }
  // a plain page glyph, 110 x 140 at scale 1, folded corner, three text lines
  function page(ctx, x, y, alpha = 1, scale = 1.5, color = INK) {
    if (alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.translate(x, y);
    ctx.scale(scale, scale);
    ctx.translate(-x, -y);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + 78, y);
    ctx.lineTo(x + 110, y + 32);
    ctx.lineTo(x + 110, y + 140);
    ctx.lineTo(x, y + 140);
    ctx.closePath();
    ctx.fillStyle = PAPER;
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 5;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.fillStyle = color;
    for (const [yy, ww] of [
      [60, 70],
      [82, 56],
      [104, 70],
    ])
      ctx.fillRect(x + 20, y + yy, ww, 6);
    ctx.restore();
  }
  // the server, used by both reels on «یه هسته و ۲ گیگ»; atCore null = only «۲ گیگ» is said
  function sheetServer(ctx, f, atCore, atGb) {
    if (atCore === null) {
      const a = slamIn(f, atGb);
      stat(ctx, '2', 'GB', 540, 900, 340, INK, { alpha: a.a, scale: a.s });
      faLabel(ctx, 'رم', 540, 1010, { alpha: a.a });
      return;
    }
    ctx.fillStyle = RULE;
    ctx.fillRect(538, 560, 4, 470);
    const a1 = slamIn(f, atCore);
    stat(ctx, '1', '', 790, 900, 340, INK, { alpha: a1.a, scale: a1.s });
    faLabel(ctx, 'هسته', 790, 1010, { alpha: a1.a });
    const a2 = slamIn(f, atGb);
    stat(ctx, '2', 'GB', 290, 900, 340, INK, { alpha: a2.a, scale: a2.s });
    faLabel(ctx, 'رم', 290, 1010, { alpha: a2.a });
  }

  // ---- the sheet ground and small paper chips (pure parts) ----
  function paperGround(ctx) {
    ctx.fillStyle = PAPER;
    ctx.fillRect(0, 0, 1080, 1920);
    const v = ctx.createRadialGradient(540, 860, 380, 540, 860, 1250);
    v.addColorStop(0, 'rgba(0,0,0,0)');
    v.addColorStop(1, 'rgba(60,45,25,0.10)');
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, 1080, 1920);
  }
  // Small paper chips ride face shots (layout F, back layer, above the head).
  function chipIn(f, at) {
    if (f < at) return null;
    const k = H.easeOutQuart((f - at + 1) / 8);
    return { a: k, dy: -18 * (1 - k), s: H.lerp(0.96, 1, k) };
  }
  function paperCard(ctx, x, y, w, h) {
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.28)';
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 8;
    H.rrect(ctx, x, y, w, h, 30);
    ctx.fillStyle = PAPER;
    ctx.fill();
    ctx.restore();
  }

  const PaperLib = {
    PAPER,
    INK,
    MUTE,
    RULE,
    RED,
    GREEN,
    WIPE,
    wipeX,
    pushFrom,
    stat,
    statW,
    label,
    faLabel,
    slamIn,
    grow,
    fall,
    fadeIn,
    rise,
    strike,
    bar,
    chip,
    page,
    sheetServer,
    paperGround,
    chipIn,
    paperCard,
  };
  H.paper = PaperLib;
  global.PaperLib = PaperLib;
  if (typeof module !== 'undefined' && module.exports) module.exports = PaperLib;
})(typeof window !== 'undefined' ? window : globalThis);
