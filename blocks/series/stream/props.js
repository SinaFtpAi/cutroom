// Series props library (task P5.07): the shared drawing kit of the
// Studio Production Ready stage (`stage/props.js`), ported onto the
// P5.06 series engine library (`blocks/series/_lib/engine.js`, loaded
// first as `window.SeriesLib`). Every prop is drawn at a centre
// (cx, cy) and a scale s from the frame alone: pure functions of the
// frame number, no wall clock, no unseeded randomness, no network
// (constitution C3). Colours come from the engine palette: panels,
// thin lines, one state colour per object (red bad, green ok, blue
// for the old stack, ember for the brand). The last five helpers
// (`barTrack`, `chipBox`, `magnifier`, `pageGlyph`, `sparks`) are the
// reel 15 scene-local helpers from `scenes.js`, lifted here so every
// reel 15 scene is expressible as cues over this kit plus the paper
// library; `barTrack` takes its music kicks as an option because the
// engine kick lookup needs the kick list the Studio globals carried.
(function (global) {
  'use strict';
  const H = global.SeriesLib;
  const C = H.C;
  const TAU = Math.PI * 2;

  function panel(
    ctx,
    x,
    y,
    w,
    h,
    r,
    { fill = C.panel, stroke = C.line, lw = 2, shadow = true } = {},
  ) {
    ctx.save();
    if (shadow) {
      ctx.shadowColor = 'rgba(0,0,0,0.55)';
      ctx.shadowBlur = 30;
      ctx.shadowOffsetY = 12;
    }
    H.rrect(ctx, x, y, w, h, r);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.restore();
    if (stroke) {
      H.rrect(ctx, x, y, w, h, r);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.stroke();
    }
  }

  // a server: rounded box, three drive rows with LEDs, a label under it. state: ok | bad | idle | boot (0..1)
  function server(
    ctx,
    cx,
    cy,
    s,
    { f = 0, state = 'ok', label = '', accent = null, boot = 1, alpha = 1, seed = 0 } = {},
  ) {
    const w = 210,
      h = 160;
    const col = accent || (state === 'bad' ? C.red : state === 'ok' ? C.green : C.dim);
    H.withScale(ctx, s, cx, cy, alpha, () => {
      const x = cx - w / 2,
        y = cy - h / 2;
      if (state === 'bad' || accent) {
        H.glow(ctx, H.rgba(col, 0.55), 40, () =>
          panel(ctx, x, y, w, h, 22, { fill: C.panel, stroke: col, lw: 3, shadow: false }),
        );
      }
      panel(ctx, x, y, w, h, 22, {
        fill: C.panel,
        stroke: accent || (state === 'bad' ? C.red : C.line2),
        lw: 3,
      });
      for (let r = 0; r < 3; r++) {
        const ry = y + 26 + r * 40;
        H.rrect(ctx, x + 22, ry, w - 44, 26, 8);
        ctx.fillStyle = C.panel2;
        ctx.fill();
        for (let k = 0; k < 2; k++) {
          const on =
            state === 'idle'
              ? false
              : state === 'boot'
                ? boot * 6 > r * 2 + k
                : H.noise(Math.floor((f + k * 7 + r * 13 + seed * 31) / 5), r * 3 + k + seed) >
                  -0.6;
          ctx.fillStyle = on ? col : '#2A2A33';
          ctx.beginPath();
          ctx.arc(x + w - 46 + k * 18, ry + 13, 5.5, 0, TAU);
          ctx.fill();
        }
        ctx.fillStyle = C.line2;
        ctx.fillRect(x + 38, ry + 11, 64, 4);
      }
      if (label)
        H.text(ctx, label, cx, cy + h / 2 + 50, {
          size: 34,
          weight: 700,
          family: 'Geist Mono',
          color: accent || C.text,
          align: 'center',
        });
    });
  }

  // a browser window. body(ctx, x, y, w, h) draws the page
  function browser(
    ctx,
    x,
    y,
    w,
    h,
    { url = '', body = null, alpha = 1, s = 1, stroke = C.line2 } = {},
  ) {
    const cx = x + w / 2,
      cy = y + h / 2;
    H.withScale(ctx, s, cx, cy, alpha, () => {
      panel(ctx, x, y, w, h, 24, { fill: C.panel, stroke, lw: 3 });
      C.traffic.forEach((c, i) => {
        ctx.fillStyle = c;
        ctx.beginPath();
        ctx.arc(x + 34 + i * 26, y + 32, 8, 0, TAU);
        ctx.fill();
      });
      H.rrect(ctx, x + 120, y + 16, w - 150, 32, 16);
      ctx.fillStyle = C.panel2;
      ctx.fill();
      if (url)
        H.text(ctx, url, x + 140, y + 41, {
          size: 22,
          weight: 600,
          family: 'Geist Mono',
          color: C.dim,
        });
      ctx.fillStyle = C.line;
      ctx.fillRect(x, y + 64, w, 2);
      if (body) {
        ctx.save();
        H.rrect(ctx, x, y + 66, w, h - 66, [0, 0, 24, 24]);
        ctx.clip();
        body(ctx, x, y + 66, w, h - 66);
        ctx.restore();
      }
    });
  }

  // a phone seen from the front; buzz 0..1 shakes it and draws ring arcs
  function phone(
    ctx,
    cx,
    cy,
    s,
    { f = 0, buzz = 0, alpha = 1, tilt = -0.12, screen = C.red } = {},
  ) {
    const w = 120,
      h = 220;
    const jx = buzz * 7 * H.noise(f, 41),
      jr = buzz * 0.07 * H.noise(f, 43);
    H.withScale(ctx, s, cx, cy, alpha, () => {
      ctx.save();
      ctx.translate(cx + jx, cy);
      ctx.rotate(tilt + jr);
      ctx.translate(-cx, -cy);
      if (buzz > 0.05) {
        ctx.strokeStyle = H.rgba(screen, 0.75 * buzz);
        ctx.lineWidth = 5;
        ctx.lineCap = 'round';
        for (const side of [-1, 1])
          for (let k = 0; k < 2; k++) {
            const r = 150 + k * 34 + 8 * ((f % 10) / 10);
            ctx.beginPath();
            ctx.arc(cx, cy, r, side < 0 ? Math.PI - 0.38 : -0.38, side < 0 ? Math.PI + 0.38 : 0.38);
            ctx.stroke();
          }
      }
      panel(ctx, cx - w / 2, cy - h / 2, w, h, 26, { fill: '#0A0A0D', stroke: C.line2, lw: 3 });
      const g = ctx.createLinearGradient(0, cy - h / 2, 0, cy + h / 2);
      g.addColorStop(0, H.rgba(screen, 0.9));
      g.addColorStop(1, H.rgba(screen, 0.35));
      H.rrect(ctx, cx - w / 2 + 9, cy - h / 2 + 9, w - 18, h - 18, 19);
      ctx.fillStyle = g;
      ctx.fill();
      // caller avatar and the two buttons
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.beginPath();
      ctx.arc(cx, cy - 40, 20, 0, TAU);
      ctx.fill();
      ctx.fillStyle = C.red;
      ctx.beginPath();
      ctx.arc(cx - 28, cy + 62, 14, 0, TAU);
      ctx.fill();
      ctx.fillStyle = C.green;
      ctx.beginPath();
      ctx.arc(cx + 28, cy + 62, 14, 0, TAU);
      ctx.fill();
      ctx.restore();
    });
  }

  // a digital clock "HH:MM", colon blinking once a second
  function clock(
    ctx,
    x,
    y,
    hhmm,
    { f = 0, size = 190, color = C.text, align = 'left', alpha = 1, s = 1, glowCol = null } = {},
  ) {
    const [hh, mm] = hhmm.split(':');
    const colonOn = Math.floor(f / 15) % 2 === 0;
    const w = H.measure(ctx, '00:00', size, 800, 'Barlow Condensed') + size * 0.09;
    const x0 = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
    H.withScale(ctx, s, x0 + w / 2, y - size * 0.36, alpha, () => {
      const draw = () => {
        const a = H.numeral(ctx, hh, x0, y, { size, color });
        const cw = H.measure(ctx, ':', size, 800, 'Barlow Condensed');
        H.text(ctx, ':', x0 + a + size * 0.03, y - size * 0.04, {
          size,
          weight: 800,
          family: 'Barlow Condensed',
          color,
          alpha: colonOn ? 1 : 0.3,
        });
        H.numeral(ctx, mm, x0 + a + cw + size * 0.06, y, { size, color });
      };
      if (glowCol) H.glow(ctx, glowCol, 40, draw);
      else draw();
    });
    return w;
  }

  // a sealed package (box with a tape band); seal 0..1 draws the tape across
  function pkg(ctx, cx, cy, s, { seal = 1, color = C.ember, alpha = 1, rot = 0 } = {}) {
    const w = 110,
      h = 92;
    H.withScale(ctx, s, cx, cy, alpha, () => {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(rot);
      ctx.translate(-cx, -cy);
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.5)';
      ctx.shadowBlur = 20;
      ctx.shadowOffsetY = 8;
      H.rrect(ctx, cx - w / 2, cy - h / 2, w, h, 12);
      ctx.fillStyle = '#C9935B';
      ctx.fill();
      ctx.restore();
      ctx.fillStyle = '#B07D47';
      ctx.fillRect(cx - w / 2, cy - h / 2, w, 22);
      ctx.fillStyle = color;
      ctx.fillRect(cx - 12, cy - h / 2, 24, h * H.clamp(seal * 1.4));
      if (seal > 0.6) {
        ctx.fillRect(cx - w / 2, cy - 8, w * H.clamp((seal - 0.6) / 0.4), 16);
      }
      ctx.restore();
    });
  }

  function gear(ctx, cx, cy, r, ang, { color = C.text, alpha = 1, teeth = 8 } = {}) {
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.translate(cx, cy);
    ctx.rotate(ang);
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let i = 0; i < teeth * 2; i++) {
      const a0 = (i / (teeth * 2)) * TAU,
        a1 = ((i + 1) / (teeth * 2)) * TAU;
      const rr = i % 2 ? r * 0.78 : r;
      ctx.arc(0, 0, rr, a0, a1);
    }
    ctx.closePath();
    ctx.fill();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.34, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  // a database cylinder; fill 0..1 is how full it is, color its contents
  function db(
    ctx,
    cx,
    cy,
    s,
    { fill = 1, color = C.blue, alpha = 1, f = 0, label = '', rowsGlow = 0 } = {},
  ) {
    const w = 150,
      h = 150,
      e = 22;
    H.withScale(ctx, s, cx, cy, alpha, () => {
      const x = cx - w / 2,
        top = cy - h / 2,
        bot = cy + h / 2;
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.5)';
      ctx.shadowBlur = 24;
      ctx.shadowOffsetY = 10;
      ctx.beginPath();
      ctx.ellipse(cx, top, w / 2, e, 0, Math.PI, 0);
      ctx.lineTo(x + w, bot);
      ctx.ellipse(cx, bot, w / 2, e, 0, 0, Math.PI);
      ctx.closePath();
      ctx.fillStyle = C.panel;
      ctx.fill();
      ctx.restore();
      if (fill > 0) {
        const fy = bot - h * H.clamp(fill);
        ctx.save();
        ctx.beginPath();
        ctx.ellipse(cx, top, w / 2, e, 0, Math.PI, 0);
        ctx.lineTo(x + w, bot);
        ctx.ellipse(cx, bot, w / 2, e, 0, 0, Math.PI);
        ctx.closePath();
        ctx.clip();
        ctx.fillStyle = H.rgba(color, 0.55);
        ctx.fillRect(x, fy, w, bot - fy + e);
        for (let r = 0; r < 4; r++) {
          const ry = bot - 22 - r * 30;
          if (ry < fy) continue;
          ctx.fillStyle = H.rgba(
            '#FFFFFF',
            0.18 + 0.5 * rowsGlow * (0.5 + 0.5 * Math.sin(f / 4 + r)),
          );
          ctx.fillRect(x + 26, ry, w - 52, 6);
        }
        ctx.restore();
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse(cx, top, w / 2, e, 0, 0, TAU);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bot);
      ctx.moveTo(x + w, top);
      ctx.lineTo(x + w, bot);
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(cx, bot, w / 2, e, 0, 0, Math.PI);
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(cx, top + 50, w / 2, e, 0, 0, Math.PI);
      ctx.globalAlpha *= 0.4;
      ctx.stroke();
      ctx.globalAlpha /= 0.4;
      if (label)
        H.text(ctx, label, cx, bot + 62, {
          size: 30,
          weight: 700,
          family: 'Geist Mono',
          color,
          align: 'center',
        });
    });
  }

  function check(ctx, cx, cy, r, { p = 1, color = C.green, alpha = 1, s = 1 } = {}) {
    H.withScale(ctx, s, cx, cy, alpha, () => {
      H.glow(ctx, H.rgba(color, 0.6), 24, () => {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, TAU);
        ctx.fill();
      });
      ctx.strokeStyle = C.band;
      ctx.lineWidth = r * 0.22;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      const pts = [
        [-0.42, 0.02],
        [-0.12, 0.32],
        [0.45, -0.3],
      ];
      ctx.beginPath();
      ctx.moveTo(cx + pts[0][0] * r, cy + pts[0][1] * r);
      const t = H.clamp(p) * 2;
      if (t > 0)
        ctx.lineTo(
          cx + H.lerp(pts[0][0], pts[1][0], Math.min(1, t)) * r,
          cy + H.lerp(pts[0][1], pts[1][1], Math.min(1, t)) * r,
        );
      if (t > 1)
        ctx.lineTo(
          cx + H.lerp(pts[1][0], pts[2][0], t - 1) * r,
          cy + H.lerp(pts[1][1], pts[2][1], t - 1) * r,
        );
      ctx.stroke();
    });
  }
  function cross(ctx, cx, cy, r, { color = C.red, alpha = 1, s = 1, lw = 18 } = {}) {
    H.withScale(ctx, s, cx, cy, alpha, () => {
      H.glow(ctx, H.rgba(color, 0.7), 30, () => {
        ctx.strokeStyle = color;
        ctx.lineWidth = lw;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(cx - r, cy - r);
        ctx.lineTo(cx + r, cy + r);
        ctx.moveTo(cx + r, cy - r);
        ctx.lineTo(cx - r, cy + r);
        ctx.stroke();
      });
    });
  }

  // a person glyph: head and shoulders
  function user(ctx, cx, cy, r, { color = C.text, alpha = 1 } = {}) {
    if (alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(cx, cy - r * 0.55, r * 0.5, 0, TAU);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(cx, cy + r * 0.62, r * 0.88, r * 0.62, 0, Math.PI, 0);
    ctx.fill();
    ctx.restore();
  }

  function lock(ctx, cx, cy, s, { closed = 1, color = C.green, alpha = 1 } = {}) {
    H.withScale(ctx, s, cx, cy, alpha, () => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 12;
      ctx.lineCap = 'round';
      const lift = (1 - H.clamp(closed)) * 22;
      ctx.beginPath();
      ctx.arc(cx, cy - 24 - lift, 28, Math.PI, 0);
      ctx.lineTo(cx + 28, cy - 4 - lift * 0.4);
      ctx.moveTo(cx - 28, cy - 24 - lift);
      ctx.lineTo(cx - 28, cy - 4);
      ctx.stroke();
      H.glow(ctx, H.rgba(color, 0.5), 24, () => {
        H.rrect(ctx, cx - 46, cy - 12, 92, 76, 14);
        ctx.fillStyle = color;
        ctx.fill();
      });
      ctx.fillStyle = C.band;
      ctx.beginPath();
      ctx.arc(cx, cy + 20, 9, 0, TAU);
      ctx.fill();
      ctx.fillRect(cx - 4, cy + 22, 8, 20);
    });
  }

  function key(ctx, cx, cy, s, { color = C.amber, alpha = 1, rot = 0 } = {}) {
    H.withScale(ctx, s, cx, cy, alpha, () => {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(rot);
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 10;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(-34, 0, 20, 0, TAU);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-14, 0);
      ctx.lineTo(40, 0);
      ctx.moveTo(26, 0);
      ctx.lineTo(26, 16);
      ctx.moveTo(38, 0);
      ctx.lineTo(38, 12);
      ctx.stroke();
      ctx.restore();
    });
  }

  // a brick wall segment (the firewall) from (x, y0) to (x, y1), `w` wide, grown 0..1 from the middle
  function wall(ctx, x, y0, y1, w, { grow = 1, color = C.ember, alpha = 1 } = {}) {
    if (grow <= 0) return;
    const mid = (y0 + y1) / 2,
      half = ((y1 - y0) / 2) * H.clamp(grow);
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.beginPath();
    ctx.rect(x - w / 2, mid - half, w, half * 2);
    ctx.clip();
    const bh = 30;
    for (let r = 0, y = y0; y < y1; r++, y += bh) {
      const off = r % 2 ? w / 4 : 0;
      for (let bx = x - w / 2 - w / 2 + off; bx < x + w / 2; bx += w / 2) {
        H.rrect(ctx, bx + 3, y + 3, w / 2 - 6, bh - 6, 5);
        ctx.fillStyle = H.mix(C.emberDeep, color, 0.55 + 0.25 * H.noise(r * 7 + Math.round(bx), 3));
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // a dashed line with dots travelling along it; t0 = launch frame
  function flow(
    ctx,
    pts,
    f,
    {
      color = C.text,
      period = 8,
      travel = 30,
      start = 0,
      end = Infinity,
      r = 7,
      dash = true,
      alpha = 1,
      lineAlpha = 0.35,
    } = {},
  ) {
    ctx.save();
    ctx.globalAlpha *= alpha;
    if (dash) {
      ctx.setLineDash([10, 12]);
      ctx.lineDashOffset = -f * 2;
      ctx.strokeStyle = H.rgba(color.startsWith('#') ? color : '#FFFFFF', lineAlpha);
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (const p of pts.slice(1)) ctx.lineTo(p[0], p[1]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    const lens = [];
    let L = 0;
    for (let i = 1; i < pts.length; i++) {
      const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      lens.push(d);
      L += d;
    }
    for (const p of H.stream(f, start, period, travel, end)) {
      let d = p.t * L,
        i = 0;
      while (i < lens.length - 1 && d > lens[i]) {
        d -= lens[i];
        i++;
      }
      const u = d / lens[i];
      const x = H.lerp(pts[i][0], pts[i + 1][0], u),
        y = H.lerp(pts[i][1], pts[i + 1][1], u);
      H.glow(ctx, H.rgba(color, 0.8), 14, () => {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, TAU);
        ctx.fill();
      });
    }
    ctx.restore();
  }

  function arrow(ctx, x0, y0, x1, y1, { color = C.text, lw = 8, head = 26, alpha = 1 } = {}) {
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = lw;
    ctx.lineCap = 'round';
    const a = Math.atan2(y1 - y0, x1 - x0);
    const xs = x1 - Math.cos(a) * head * 0.8,
      ys = y1 - Math.sin(a) * head * 0.8;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(xs, ys);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x1 - Math.cos(a - 0.45) * head, y1 - Math.sin(a - 0.45) * head);
    ctx.lineTo(x1 - Math.cos(a + 0.45) * head, y1 - Math.sin(a + 0.45) * head);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // a pill tag with mono text
  function tag(
    ctx,
    cx,
    cy,
    s,
    label,
    { color = C.text, bg = C.panel2, size = 34, alpha = 1, scale = 1 } = {},
  ) {
    const w = H.measure(ctx, label, size, 700, 'Geist Mono') + size * 1.2,
      h = size * 1.7;
    H.withScale(ctx, scale * s, cx, cy, alpha, () => {
      panel(ctx, cx - w / 2, cy - h / 2, w, h, h / 2, { fill: bg, stroke: color, lw: 3 });
      H.text(ctx, label, cx, cy + size * 0.36, {
        size,
        weight: 700,
        family: 'Geist Mono',
        color,
        align: 'center',
      });
    });
    return w;
  }

  // a big push button; press 0..1 sinks it
  function button(ctx, cx, cy, s, { press = 0, label = '', color = C.blue, alpha = 1 } = {}) {
    const w = 330,
      h = 110,
      depth = 16 * (1 - H.clamp(press));
    H.withScale(ctx, s, cx, cy, alpha, () => {
      H.rrect(ctx, cx - w / 2, cy - h / 2 + 16, w, h, 26);
      ctx.fillStyle = H.mix(color, '#000000', 0.55);
      ctx.fill();
      H.glow(ctx, H.rgba(color, 0.4 + 0.5 * press), 30 + 30 * press, () => {
        H.rrect(ctx, cx - w / 2, cy - h / 2 + 16 - depth, w, h, 26);
        ctx.fillStyle = color;
        ctx.fill();
      });
      if (label)
        H.text(ctx, label, cx, cy + 30 - depth, {
          size: 44,
          weight: 700,
          family: 'Geist Mono',
          color: '#FFFFFF',
          align: 'center',
        });
    });
  }

  // ---- reel 15 scene helpers (scenes.js locals, lifted into the kit) ----

  // Animated progress track across x 96..984 (888 px full width), with a
  // light scan sweeping the filled part; kickValue is the music kick
  // strength at this frame (0 when the caller passes no kicks).
  const TX = 96,
    TW = 888;
  function barTrack(
    ctx,
    y,
    h,
    fillW,
    color,
    { f = 0, alpha = 1, pulse = true, kicks = [], kickValue } = {},
  ) {
    if (alpha <= 0.001) return 0;
    const kickStrength = kickValue === undefined ? H.kick(f, kicks) : H.clamp(kickValue);
    ctx.save();
    ctx.globalAlpha *= alpha;
    panel(ctx, TX, y, TW, h, 14, { fill: C.panel, stroke: C.line2, lw: 3, shadow: false });
    if (fillW > 0.5) {
      ctx.save();
      H.rrect(ctx, TX + 3, y + 3, TW - 6, h - 6, 11);
      ctx.clip();
      const w = Math.max(8, Math.min(TW, fillW));
      ctx.fillStyle = color;
      ctx.fillRect(TX, y, w, h);
      if (pulse && w > 24) {
        const scanX = TX + ((f * 10) % (w + 90)) - 90;
        const g = ctx.createLinearGradient(scanX, 0, scanX + 90, 0);
        g.addColorStop(0, H.rgba(C.text, 0));
        g.addColorStop(0.5, H.rgba(C.text, 0.22 + 0.18 * kickStrength));
        g.addColorStop(1, H.rgba(C.text, 0));
        ctx.fillStyle = g;
        ctx.fillRect(TX, y, w, h);
      }
      ctx.restore();
    }
    ctx.restore();
    return Math.max(0, Math.min(TW, fillW));
  }

  // A labelled program chip (Next.js, Django, Postgres, Rust, template).
  function chipBox(
    ctx,
    cx,
    cy,
    w,
    h,
    textStr,
    { stroke = C.line2, fill = C.panel, color = C.text, alpha = 1, scale = 1, size = 46 } = {},
  ) {
    if (alpha <= 0.001) return;
    H.withScale(ctx, scale, cx, cy, alpha, () => {
      panel(ctx, cx - w / 2, cy - h / 2, w, h, 24, { fill, stroke, lw: 3, shadow: false });
      H.text(ctx, textStr, cx, cy + size * 0.35, {
        size,
        weight: 700,
        family: 'Geist',
        color,
        align: 'center',
      });
    });
  }

  // A magnifier ring with a handle, used to scan speed and tests.
  function magnifier(ctx, cx, cy, r, color, { ang = 0.78, alpha = 1 } = {}) {
    if (alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.fillStyle = H.rgba(color, 0.14);
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.9, 0, TAU);
    ctx.fill();
    H.glow(ctx, H.rgba(color, 0.5), 14, () => {
      ctx.strokeStyle = color;
      ctx.lineWidth = r * 0.18;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, TAU);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(ang) * r * 1.05, cy + Math.sin(ang) * r * 1.05);
      ctx.lineTo(cx + Math.cos(ang) * r * 1.9, cy + Math.sin(ang) * r * 1.9);
      ctx.lineWidth = r * 0.24;
      ctx.stroke();
    });
    ctx.restore();
  }

  // A folded-corner page glyph with three text lines.
  function pageGlyph(ctx, x, y, w, h, strokeColor, { alpha = 1, fill = C.panel } = {}) {
    if (alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + w * 0.72, y);
    ctx.lineTo(x + w, y + w * 0.28);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 3.5;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.fillStyle = strokeColor;
    for (const [yy, ww] of [
      [0.44, 0.62],
      [0.6, 0.48],
      [0.76, 0.62],
    ]) {
      ctx.fillRect(x + w * 0.18, y + h * yy, w * ww, 4);
    }
    ctx.restore();
  }

  // Seeded sparks rising (dir -1) or falling from a centre column.
  function sparks(ctx, f, at, cx, y0, y1, color, count = 10, dir = -1) {
    if (f < at) return;
    const elapsed = f - at;
    ctx.save();
    for (let i = 0; i < count; i++) {
      const period = 24;
      const phase = (((elapsed - i * 3) % period) + period) % period;
      if (elapsed < i * 2) continue;
      const t = phase / period;
      const sx = cx + H.noise(i, 19) * 160;
      const sy = dir < 0 ? H.lerp(y0, y1, H.easeOutCubic(t)) : H.lerp(y1, y0, H.easeOutCubic(t));
      ctx.globalAlpha = Math.sin(t * Math.PI) * 0.85;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(sx, sy, 4 + 3 * (1 - t), 0, TAU);
      ctx.fill();
    }
    ctx.restore();
  }

  const P = {
    panel,
    server,
    browser,
    phone,
    clock,
    pkg,
    gear,
    db,
    check,
    cross,
    user,
    lock,
    key,
    wall,
    flow,
    arrow,
    tag,
    button,
    barTrack,
    chipBox,
    magnifier,
    pageGlyph,
    sparks,
  };
  H.P = P;
  global.SeriesProps = P;
  if (typeof module !== 'undefined' && module.exports) module.exports = P;
})(typeof window !== 'undefined' ? window : globalThis);
