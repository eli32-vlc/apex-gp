/**
 * APEX GP — broadcast HUD and timing graphics.
 *
 * A world-feed style overlay: timing tower, driver bar with a curved shift-light
 * strip, sector/fastest-lap cards, minimap, tyre and fuel widgets.
 *
 * HOW IT IS COMPOSITED
 *   Two DOM layers sit above the WebGL canvas inside the engine's container:
 *     z-index 9   `glass` layer — a pool of empty divs whose only job is
 *                 `backdrop-filter: blur()`, so panels genuinely frost the 3D
 *                 image behind them. Chamfered outlines come from `clip-path`.
 *     z-index 10  `canvas`      — every pixel of artwork, drawn with Canvas2D at
 *                 device resolution so type stays razor sharp.
 *
 * DESIGN SPACE
 *   All layout maths is written against a 1600x900 design space. `render()`
 *   installs a transform of `dpr * k` (k = viewport / design), so the same code
 *   is pixel-exact at 900p and at 4K — nothing is ever resampled.
 *
 * PUBLIC API
 *   new HUD(container, { circuit })
 *   hud.resize(width, height, dpr)
 *   hud.setVisible(bool)
 *   hud.setGlass(bool)                 // frosted backdrop on/off (perf switch)
 *   hud.dispose()
 *   hud.render(frame)
 *
 *   frame = {
 *     dt,                  // seconds since the last HUD frame (default 1/60)
 *     telemetry,           // Vehicle.telemetry
 *     race,                // RaceSession.snapshot()
 *     cars,                // RaceSession.carDots(): [{ index, s, lateral, colour }]
 *     playerIndex,
 *     banner, flag, weather
 *   }
 *
 *   Optional, consumed when present, synthesised when not:
 *     race.standings[i].{ gap, interval, compound, tyreAge, pit, drs, name, number }
 *     race.sectorTimes[3], race.fastestLap { code, time, colour }
 *     telemetry.{ tyreWear[4], fuelKg, compound, tyreAge }
 *
 *   formatLapTime(seconds) / formatGap(seconds)
 */

// ── type ────────────────────────────────────────────────────────────────────
// Two technical grotesques that ship with macOS/most desktops. DIN Condensed
// carries the numerals (tight, tabular, motorsport); DIN Alternate the labels.
const F_NUM = '"DIN Condensed", "Oswald", "Avenir Next Condensed", "Arial Narrow", "Helvetica Neue", sans-serif';
const F_UI = '"DIN Alternate", "Roboto Condensed", "Helvetica Neue", Helvetica, Arial, sans-serif';

// ── palette ─────────────────────────────────────────────────────────────────
const C = {
  text: '#f2f6fa',
  dim: 'rgba(223,233,243,0.55)',
  faint: 'rgba(223,233,243,0.28)',
  edge: 'rgba(255,255,255,0.16)',
  edgeSoft: 'rgba(255,255,255,0.07)',
  purple: '#c264ff',
  green: '#22e07c',
  yellow: '#ffd21e',
  red: '#ff3b30',
  cyan: '#33ccff',
  amber: '#ff9a17',
  ink: '#05080d',
};

const COMPOUNDS = {
  soft: { colour: '#ff2d37', letter: 'S' },
  medium: { colour: '#ffd21e', letter: 'M' },
  hard: { colour: '#eef2f6', letter: 'H' },
  inter: { colour: '#22e07c', letter: 'I' },
  wet: { colour: '#3399ff', letter: 'W' },
};
const COMPOUND_CYCLE = ['soft', 'medium', 'hard', 'medium', 'soft', 'hard'];
const CORNERS = ['FL', 'FR', 'RL', 'RR'];
const TRACE_N = 140;   // samples in the rolling pedal trace (~2.3 s at 60 Hz)

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
/** Frame-rate independent approach: fraction of the remaining distance per second. */
const approach = (cur, target, rate, dt) => lerp(cur, target, 1 - Math.exp(-rate * dt));

export class HUD {
  constructor(container, { circuit } = {}) {
    this.circuit = circuit;
    this.container = container;

    this.glassRoot = document.createElement('div');
    Object.assign(this.glassRoot.style, {
      position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '9', overflow: 'hidden',
    });
    container.appendChild(this.glassRoot);

    this.canvas = document.createElement('canvas');
    Object.assign(this.canvas.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%',
      pointerEvents: 'none', zIndex: '10',
    });
    container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');

    this.visible = true;
    this.glassOn = typeof CSS !== 'undefined' && CSS.supports?.('backdrop-filter', 'blur(4px)');
    this.w = 0; this.h = 0; this.dpr = 1; this.k = 1; this.uw = 1600; this.uh = 900;
    this.time = 0;

    // animation / event state
    this._glassPool = new Map();
    this._glassUsed = new Set();
    this._rows = new Map();          // driver index -> tower row animation
    this._prevSectors = ['', '', ''];
    this._sectorMark = 0;            // clock at the last sector boundary
    this._lapMark = 0;
    this._prevLap = 0;
    this._cards = [];                // transient event cards (sector / PB / fastest)
    this._bestSeen = Infinity;
    this._personalBest = Infinity;
    this._wear = [0, 0, 0, 0];
    this._shownSpeed = 0;
    this._shownRpm = 0;
    this._shownErs = 0;
    this._deltaSmooth = 0;
    this._drsGlow = 0;
    this._miniPath = null;

    this.resize(container.clientWidth || 1600, container.clientHeight || 900, 1);
  }

  setVisible(v) {
    this.visible = v;
    this.canvas.style.display = v ? 'block' : 'none';
    this.glassRoot.style.display = v ? 'block' : 'none';
  }

  /** Frosted backdrop panels. Cheap on desktop GPUs; switchable for low-end. */
  setGlass(on) {
    this.glassOn = !!on;
    if (!on) for (const g of this._glassPool.values()) g.style.display = 'none';
  }

  resize(width, height, dpr = Math.min(devicePixelRatio || 1, 2)) {
    this.w = width; this.h = height; this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.floor(width * dpr));
    this.canvas.height = Math.max(1, Math.floor(height * dpr));
    // Design space is 1600x900; letterbox-fit so the HUD keeps its proportions
    // and simply gains room on wider aspects.
    this.k = Math.min(width / 1600, height / 900);
    this.uw = width / this.k;
    this.uh = height / this.k;
    this._miniPath = null;
  }

  dispose() {
    this.canvas.remove();
    this.glassRoot.remove();
    this._glassPool.clear();
  }

  // ── primitives ────────────────────────────────────────────────────────────

  /** Chamfered rectangle path. `cut` = { tl, tr, br, bl } in design px. */
  _shape(x, y, w, h, cut = {}) {
    const c = this.ctx;
    const tl = cut.tl || 0, tr = cut.tr || 0, br = cut.br || 0, bl = cut.bl || 0;
    c.beginPath();
    c.moveTo(x + tl, y);
    c.lineTo(x + w - tr, y);
    if (tr) c.lineTo(x + w, y + tr);
    c.lineTo(x + w, y + h - br);
    if (br) c.lineTo(x + w - br, y + h);
    c.lineTo(x + bl, y + h);
    if (bl) c.lineTo(x, y + h - bl);
    c.lineTo(x, y + tl);
    c.closePath();
  }

  /** Parallelogram pill — the workhorse broadcast shape. */
  _slab(x, y, w, h, slant = 6) {
    const c = this.ctx;
    c.beginPath();
    c.moveTo(x + slant, y);
    c.lineTo(x + w, y);
    c.lineTo(x + w - slant, y + h);
    c.lineTo(x, y + h);
    c.closePath();
  }

  _glass(id, x, y, w, h, cut = {}, blur = 13) {
    if (!this.glassOn) return;
    let el = this._glassPool.get(id);
    if (!el) {
      el = document.createElement('div');
      el.style.position = 'absolute';
      el.style.left = '0'; el.style.top = '0';
      el.style.willChange = 'transform';
      this.glassRoot.appendChild(el);
      this._glassPool.set(id, el);
    }
    const k = this.k;
    const tl = cut.tl || 0, tr = cut.tr || 0, br = cut.br || 0, bl = cut.bl || 0;
    const px = (a, b) => `${(a / w * 100).toFixed(3)}% ${(b / h * 100).toFixed(3)}%`;
    el.style.clipPath = `polygon(${[
      px(tl, 0), px(w - tr, 0), px(w, tr), px(w, h - br), px(w - br, h), px(bl, h), px(0, h - bl), px(0, tl),
    ].join(',')})`;
    el.style.transform = `translate(${(x * k).toFixed(1)}px,${(y * k).toFixed(1)}px)`;
    el.style.width = `${(w * k).toFixed(1)}px`;
    el.style.height = `${(h * k).toFixed(1)}px`;
    const f = `blur(${(blur * k).toFixed(1)}px) saturate(1.3) brightness(0.72)`;
    el.style.backdropFilter = f;
    el.style.webkitBackdropFilter = f;
    el.style.display = 'block';
    this._glassUsed.add(id);
  }

  /**
   * A frosted panel: DOM blur behind, gradient tint + hairline edge on the
   * canvas, optional coloured accent rule along the top.
   */
  _panel(id, x, y, w, h, o = {}) {
    const c = this.ctx;
    const cut = o.cut ?? { br: 12 };
    const alpha = o.alpha ?? 1;
    this._glass(id, x, y, w, h, cut, o.blur ?? 13);
    c.save();
    c.globalAlpha = alpha;
    this._shape(x, y, w, h, cut);
    const g = c.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, o.top ?? 'rgba(17,22,31,0.60)');
    g.addColorStop(1, o.bottom ?? 'rgba(6,9,14,0.74)');
    c.fillStyle = g;
    // The cast shadow is what stops the overlay looking pasted on.
    c.shadowColor = 'rgba(0,0,0,0.55)';
    c.shadowBlur = 22;
    c.shadowOffsetY = 5;
    c.fill();
    c.shadowColor = 'transparent';
    c.shadowBlur = 0;
    c.shadowOffsetY = 0;
    // Inner top highlight: a 1px lift that reads as a bevelled edge.
    c.save();
    this._shape(x, y, w, h, cut);
    c.clip();
    c.fillStyle = 'rgba(255,255,255,0.10)';
    c.fillRect(x, y, w, 1);
    c.restore();
    if (o.accent) {
      c.save();
      c.clip();
      c.fillStyle = o.accent;
      c.fillRect(x, y, w, o.accentH ?? 2);
      c.restore();
    }
    c.strokeStyle = o.edge ?? C.edge;
    c.lineWidth = 1;
    this._shape(x + 0.5, y + 0.5, w - 1, h - 1, cut);
    c.stroke();
    c.restore();
  }

  _text(str, x, y, o = {}) {
    const c = this.ctx;
    const size = o.size ?? 13;
    c.save();
    if (o.slant) {
      c.translate(x, y);
      c.transform(1, 0, -Math.tan((o.slant * Math.PI) / 180), 1, 0, 0);
      x = 0; y = 0;
    }
    c.font = `${o.weight ?? 600} ${size}px ${o.font ?? F_UI}`;
    c.textAlign = o.align ?? 'left';
    c.textBaseline = o.baseline ?? 'middle';
    c.letterSpacing = `${o.spacing ?? 0}px`;
    if (o.shadow) {
      c.shadowColor = o.shadow;
      c.shadowBlur = o.shadowBlur ?? 6;
      c.shadowOffsetY = o.shadowY ?? 1;
    }
    if (o.glow) { c.shadowColor = o.glow; c.shadowBlur = o.glowBlur ?? 14; }
    c.fillStyle = o.colour ?? C.text;
    c.fillText(str, x, y);
    c.restore();
    c.letterSpacing = '0px';
  }

  _measure(str, o = {}) {
    const c = this.ctx;
    c.save();
    c.font = `${o.weight ?? 600} ${o.size ?? 13}px ${o.font ?? F_UI}`;
    c.letterSpacing = `${o.spacing ?? 0}px`;
    const w = c.measureText(str).width;
    c.restore();
    return w;
  }

  /** Small all-caps label with wide tracking — the HUD's connective tissue. */
  _label(str, x, y, o = {}) {
    this._text(str, x, y, {
      size: o.size ?? 9.5, weight: 700, colour: o.colour ?? C.faint,
      spacing: o.spacing ?? 1.7, align: o.align, font: F_UI, baseline: 'middle',
    });
  }

  _bar(x, y, w, h, t, colour, o = {}) {
    const c = this.ctx;
    c.fillStyle = o.track ?? 'rgba(255,255,255,0.09)';
    c.fillRect(x, y, w, h);
    const fill = Math.max(0, Math.min(1, t)) * w;
    if (fill > 0.5) {
      if (o.glow) { c.save(); c.shadowColor = colour; c.shadowBlur = 10; }
      c.fillStyle = colour;
      c.fillRect(x, y, fill, h);
      if (o.glow) c.restore();
    }
  }

  // ── timing tower ──────────────────────────────────────────────────────────

  _tower(x, y, race, playerIndex, dt) {
    const c = this.ctx;
    const w = 296;
    const rowH = 20.5;
    const standings = race.standings ?? [];
    const n = Math.min(standings.length, 20);
    const headH = 30;
    const bodyH = n * rowH + 6;
    const cut = { br: 13 };

    this._panel('tower', x, y, w, headH + bodyH, { cut, top: 'rgba(15,20,28,0.58)', bottom: 'rgba(5,8,13,0.76)' });

    // Header — lap counter lives here, exactly as a world feed does.
    c.save();
    this._shape(x, y, w, headH, { br: 0 });
    c.clip();
    const hg = c.createLinearGradient(x, 0, x + w, 0);
    hg.addColorStop(0, 'rgba(196,32,44,0.92)');
    hg.addColorStop(0.62, 'rgba(120,16,26,0.55)');
    hg.addColorStop(1, 'rgba(10,14,20,0.20)');
    c.fillStyle = hg;
    c.fillRect(x, y, w, headH);
    c.restore();
    this._text('APEX GP', x + 11, y + headH / 2 + 0.5, { size: 14, weight: 700, spacing: 2.4, colour: '#ffffff' });
    const lapStr = `${race.lap ?? 1}`;
    const totStr = `/${race.totalLaps ?? 1}`;
    this._text(totStr, x + w - 11, y + headH / 2 + 1, { size: 15, weight: 600, align: 'right', colour: 'rgba(255,255,255,0.60)', font: F_NUM });
    const totW = this._measure(totStr, { size: 15, font: F_NUM });
    this._text(lapStr, x + w - 12 - totW, y + headH / 2 + 1, { size: 20, weight: 700, align: 'right', font: F_NUM, spacing: 0.4 });
    this._label('LAP', x + w - 16 - totW - this._measure(lapStr, { size: 20, weight: 700, font: F_NUM }), y + headH / 2 + 1, { align: 'right', colour: 'rgba(255,255,255,0.55)' });

    c.save();
    this._shape(x, y + headH, w, bodyH, { br: 13 });
    c.clip();

    const top = y + headH + 3;
    const gapNums = standings.map((s) => (typeof s.gap === 'number' ? s.gap : parseGap(s.gapText)));

    // Row animation: rows chase their new slot, and flash on a place change.
    const order = [];
    for (let i = 0; i < n; i++) {
      const e = standings[i];
      let r = this._rows.get(e.index);
      if (!r) {
        r = { y: top + i * rowH, pos: i + 1, flash: 0, dir: 0 };
        this._rows.set(e.index, r);
      }
      const targetY = top + i * rowH;
      if (r.pos !== i + 1) {
        r.dir = i + 1 < r.pos ? 1 : -1;
        r.flash = 1;
        r.pos = i + 1;
      }
      r.y = approach(r.y, targetY, 13, dt);
      if (Math.abs(r.y - targetY) < 0.05) r.y = targetY;
      r.flash = Math.max(0, r.flash - dt / 2.4);
      order.push({ e, r, i, gap: gapNums[i], prev: i > 0 ? gapNums[i - 1] : 0 });
    }
    // Moving rows draw last so they pass over their neighbours cleanly.
    order.sort((a, b) => (a.r.flash > 0 ? 1 : 0) - (b.r.flash > 0 ? 1 : 0));

    for (const item of order) this._towerRow(x, item, w, rowH, playerIndex, race);
    c.restore();

    return headH + bodyH;
  }

  _towerRow(x, { e, r, i, gap, prev }, w, rowH, playerIndex, race) {
    const c = this.ctx;
    const ry = r.y;
    const isPlayer = e.index === playerIndex;
    const colour = e.colour ?? '#888';

    // Row plate.
    c.fillStyle = isPlayer ? 'rgba(255,255,255,0.13)' : i % 2 ? 'rgba(255,255,255,0.022)' : 'rgba(0,0,0,0.10)';
    c.fillRect(x + 1, ry, w - 2, rowH - 1.5);
    if (isPlayer) {
      const g = c.createLinearGradient(x, 0, x + w * 0.7, 0);
      g.addColorStop(0, hexA(colour, 0.55));
      g.addColorStop(1, hexA(colour, 0));
      c.fillStyle = g;
      c.fillRect(x + 1, ry, w - 2, rowH - 1.5);
    }
    if (r.flash > 0) {
      // A gain/loss reads as a wipe out of the left edge, not a full-row tint.
      const f = Math.pow(r.flash, 0.7);
      const g = c.createLinearGradient(x, 0, x + 90, 0);
      g.addColorStop(0, hexA(r.dir > 0 ? C.green : C.red, 0.55 * f));
      g.addColorStop(1, hexA(r.dir > 0 ? C.green : C.red, 0));
      c.fillStyle = g;
      c.fillRect(x + 1, ry, w - 2, rowH - 1.5);
    }

    // Team colour flash — dark gutter behind it so dark liveries still read.
    c.fillStyle = 'rgba(255,255,255,0.09)';
    c.fillRect(x + 1, ry, 6, rowH - 1.5);
    c.fillStyle = colour;
    c.fillRect(x + 1, ry + 1, 5, rowH - 3.5);

    const posCol = isPlayer ? '#ffffff' : C.text;
    this._text(String(e.position ?? i + 1), x + 32, ry + rowH / 2 - 0.5, {
      size: 15.5, weight: 700, align: 'right', colour: posCol, font: F_NUM,
    });

    // Movement arrow.
    if (r.flash > 0.35) {
      const a = clamp((r.flash - 0.35) * 3.2, 0, 1);
      c.save();
      c.globalAlpha = a;
      c.fillStyle = r.dir > 0 ? C.green : C.red;
      const ax = x + 40, ay = ry + rowH / 2 - 0.5;
      c.beginPath();
      if (r.dir > 0) { c.moveTo(ax, ay - 3.6); c.lineTo(ax + 4.4, ay + 2.6); c.lineTo(ax - 4.4, ay + 2.6); }
      else { c.moveTo(ax, ay + 3.6); c.lineTo(ax + 4.4, ay - 2.6); c.lineTo(ax - 4.4, ay - 2.6); }
      c.closePath(); c.fill();
      c.restore();
    }

    this._text(e.code ?? '---', x + 52, ry + rowH / 2 - 0.5, {
      size: 14.5, weight: 700, spacing: 0.9, colour: isPlayer ? '#ffffff' : C.text, font: F_UI,
    });

    // Tyre compound button.
    const comp = COMPOUNDS[e.compound ?? compoundFor(e.index)] ?? COMPOUNDS.medium;
    const cx = x + 116, cy = ry + rowH / 2 - 0.5;
    c.beginPath(); c.arc(cx, cy, 6.6, 0, Math.PI * 2);
    c.fillStyle = 'rgba(8,11,16,0.85)'; c.fill();
    c.lineWidth = 2; c.strokeStyle = comp.colour; c.stroke();
    this._text(comp.letter, cx, cy + 0.4, { size: 8.5, weight: 700, align: 'center', colour: comp.colour });

    // DRS / PIT state — only shown when it is actually happening, as on TV.
    const drsOn = e.drs ?? false;
    const inPit = e.pit ?? false;
    if (inPit || drsOn) {
      const col = inPit ? C.amber : C.green;
      c.save();
      this._slab(x + 128, ry + 4.5, 27, rowH - 10, 3.5);
      c.fillStyle = hexA(col, 0.9);
      c.shadowColor = col; c.shadowBlur = 7;
      c.fill();
      c.restore();
      this._text(inPit ? 'PIT' : 'DRS', x + 141, ry + rowH / 2 - 0.2, {
        size: 9, weight: 700, align: 'center', colour: C.ink, spacing: 0.4,
      });
    }

    // Interval to the car ahead (falls back to the leader gap when unknown).
    let gapText;
    if (i === 0) gapText = 'LEADER';
    else if (typeof e.interval === 'number') gapText = `+${e.interval.toFixed(3)}`;
    else if (isFinite(gap) && isFinite(prev)) gapText = `+${Math.max(0, gap - prev).toFixed(3)}`;
    else gapText = e.gapText ?? '--';
    this._text(gapText, x + w - 10, ry + rowH / 2 - 0.5, {
      size: 13.5, weight: i === 0 ? 700 : 600, align: 'right', font: F_NUM,
      colour: i === 0 ? C.text : isPlayer ? C.text : C.dim, spacing: 0.2,
    });
  }

  // ── driver bar ────────────────────────────────────────────────────────────

  _driverBar(tel, race, playerIndex, dt) {
    const c = this.ctx;
    const cxm = this.uw / 2;
    const barW = 700, barH = 104;
    const barX = cxm - barW / 2;
    const barY = this.uh - 24 - barH;

    const rpm = tel.rpmNorm ?? 0;
    this._shownRpm = approach(this._shownRpm, rpm, 30, dt);
    const limiter = rpm > 0.985;

    // ── curved shift-light strip, sitting on the shoulder of the bar
    const R = 1180;
    const half = Math.asin((barW - 96) / 2 / R);
    const arcCx = cxm;
    const arcCy = barY - 12 + R;
    const segs = 24;
    const gapA = 0.0011;
    const segA = (half * 2) / segs;
    const flash = limiter && Math.floor(this.time * 13) % 2 === 0;

    c.save();
    c.lineCap = 'butt';
    // Casing, so the strip reads as a physical part of the bar.
    c.beginPath();
    c.arc(arcCx, arcCy, R, -Math.PI / 2 - half - 0.006, -Math.PI / 2 + half + 0.006);
    c.strokeStyle = 'rgba(6,9,14,0.72)';
    c.lineWidth = 19;
    c.stroke();
    c.strokeStyle = 'rgba(255,255,255,0.10)';
    c.lineWidth = 1;
    for (const rr of [R - 9.5, R + 9.5]) {
      c.beginPath();
      c.arc(arcCx, arcCy, rr, -Math.PI / 2 - half - 0.006, -Math.PI / 2 + half + 0.006);
      c.stroke();
    }
    for (let i = 0; i < segs; i++) {
      const t = i / (segs - 1);
      const a0 = -Math.PI / 2 - half + i * segA + gapA;
      const a1 = a0 + segA - gapA * 2;
      const lit = this._shownRpm > 0.30 + t * 0.68;
      let col;
      if (flash) col = i % 2 === 0 ? '#ffffff' : C.cyan;
      else if (!lit) col = 'rgba(190,210,230,0.14)';
      else col = t < 0.46 ? '#25e070' : t < 0.76 ? '#ffd21e' : '#ff2d24';
      c.beginPath();
      c.arc(arcCx, arcCy, R, a0, a1);
      c.strokeStyle = col;
      c.lineWidth = 13;
      if (lit || flash) { c.shadowColor = col; c.shadowBlur = 11; } else { c.shadowBlur = 0; }
      c.stroke();
      c.shadowBlur = 0;
      // Bevel highlight along the top of each lit segment.
      if (lit || flash) {
        c.beginPath();
        c.arc(arcCx, arcCy, R + 5, a0, a1);
        c.strokeStyle = 'rgba(255,255,255,0.35)';
        c.lineWidth = 1.5;
        c.stroke();
      }
    }
    c.restore();

    // ── main plate
    this._panel('bar', barX, barY, barW, barH, {
      cut: { tl: 22, tr: 22, br: 22, bl: 22 },
      top: 'rgba(14,19,27,0.62)', bottom: 'rgba(5,7,12,0.82)',
    });

    const rule = (rx) => {
      c.fillStyle = 'rgba(255,255,255,0.10)';
      c.fillRect(rx, barY + 18, 1, barH - 36);
    };

    // Rolling pedal trace + live throttle/brake bars.
    this._pushTrace(tel.throttle ?? 0, tel.brake ?? 0);
    this._trace(barX + 24, barY + 24, 128, 56);
    const pedX = barX + 160;
    this._pedal(pedX, barY + 24, 11, 56, tel.throttle ?? 0, C.green);
    this._pedal(pedX + 16, barY + 24, 11, 56, tel.brake ?? 0, C.red);
    this._label('T', pedX + 5.5, barY + 89, { align: 'center', size: 8.5, colour: hexA(C.green, 0.8) });
    this._label('B', pedX + 21.5, barY + 89, { align: 'center', size: 8.5, colour: hexA(C.red, 0.8) });
    rule(barX + 200);

    // Speed, big and slanted.
    this._shownSpeed = approach(this._shownSpeed, tel.speedKph ?? 0, 22, dt);
    const spdX = barX + 356;
    this._text(String(Math.round(this._shownSpeed)), spdX, barY + 76, {
      size: 68, weight: 700, align: 'right', font: F_NUM, slant: 11,
      baseline: 'alphabetic', spacing: -0.5, shadow: 'rgba(0,0,0,0.6)', shadowBlur: 10,
    });
    this._label('KM/H', spdX - 2, barY + 90, { align: 'right', size: 9.5, colour: C.dim });

    // Gear, the hero numeral.
    const gearX = barX + 424;
    const gear = tel.gear ?? 0;
    const gearStr = gear <= 0 ? (gear === 0 ? 'N' : 'R') : String(gear);
    c.save();
    this._shape(gearX - 45, barY + 10, 90, barH - 20, { tl: 14, br: 14 });
    const gg = c.createLinearGradient(0, barY, 0, barY + barH);
    gg.addColorStop(0, limiter ? hexA(C.cyan, 0.28) : 'rgba(255,255,255,0.11)');
    gg.addColorStop(1, 'rgba(255,255,255,0.02)');
    c.fillStyle = gg; c.fill();
    c.strokeStyle = limiter ? hexA(C.cyan, 0.85) : 'rgba(255,255,255,0.14)';
    c.lineWidth = 1; c.stroke();
    c.restore();
    this._text(gearStr, gearX + 3, barY + 78, {
      size: 76, weight: 700, align: 'center', font: F_NUM, slant: 11,
      baseline: 'alphabetic', colour: limiter ? '#ffffff' : C.text,
      glow: limiter ? C.cyan : 'rgba(0,0,0,0.55)', glowBlur: limiter ? 22 : 10,
    });
    this._label('GEAR', gearX, barY + 90, { align: 'center', size: 8.5 });
    rule(barX + 484);

    // DRS + ERS, right column.
    const rX = barX + 504;
    const rW = barW - 504 - 24;
    const drsActive = !!tel.drs;
    const drsAvail = !!tel.drsAvailable;
    this._drsGlow = approach(this._drsGlow, drsActive ? 1 : 0, 12, dt);
    c.save();
    this._slab(rX, barY + 20, 76, 30, 8);
    if (drsActive) {
      c.fillStyle = hexA(C.green, 0.92);
      c.shadowColor = C.green; c.shadowBlur = 20 * this._drsGlow;
      c.fill(); c.shadowBlur = 0;
    } else {
      c.fillStyle = drsAvail ? hexA(C.green, 0.16) : 'rgba(255,255,255,0.04)';
      c.fill();
    }
    c.lineWidth = 1;
    c.strokeStyle = drsActive ? '#ffffff' : drsAvail ? hexA(C.green, 0.75) : 'rgba(255,255,255,0.13)';
    c.stroke();
    c.restore();
    this._text('DRS', rX + 36, barY + 36, {
      size: 17, weight: 700, align: 'center', spacing: 1.6,
      colour: drsActive ? C.ink : drsAvail ? C.green : 'rgba(230,240,250,0.28)',
    });

    // Live rev counter beside the DRS pill.
    const rpmVal = Math.round((tel.rpm ?? this._shownRpm * 12500) / 10) * 10;
    this._text(rpmVal.toLocaleString('en-US'), barX + barW - 24, barY + 40, {
      size: 21, weight: 700, align: 'right', font: F_NUM, baseline: 'alphabetic',
      colour: limiter ? C.cyan : C.text,
    });
    this._label('RPM', barX + barW - 24, barY + 20, { align: 'right', size: 8.5 });

    // ERS store + deployment state.
    const ers = clamp(tel.ers ?? 0, 0, 1);
    this._shownErs = approach(this._shownErs, ers, 10, dt);
    const harvesting = (tel.brake ?? 0) > 0.12;
    const deploying = !harvesting && (tel.throttle ?? 0) > 0.85 && ers > 0.02;
    const eX = rX, eY = barY + 58, eW = rW, eH = 14;
    const ersCol = deploying ? C.cyan : harvesting ? C.green : '#2f93dd';
    c.fillStyle = 'rgba(0,0,0,0.35)';
    c.fillRect(eX, eY, eW, eH);
    this._bar(eX + 1.5, eY + 1.5, eW - 3, eH - 3, this._shownErs, ersCol, { glow: deploying || harvesting, track: 'rgba(255,255,255,0.07)' });
    c.strokeStyle = 'rgba(255,255,255,0.20)'; c.lineWidth = 1;
    c.strokeRect(eX + 0.5, eY + 0.5, eW - 1, eH - 1);
    for (let i = 1; i < 4; i++) {
      c.fillStyle = 'rgba(5,8,13,0.85)';
      c.fillRect(Math.round(eX + (eW * i) / 4), eY + 1.5, 1, eH - 3);
    }
    this._label('ERS', eX, barY + 88, { size: 8.5 });
    this._text(`${Math.round(this._shownErs * 100)}%`, eX + eW, barY + 88, {
      size: 14, weight: 700, align: 'right', font: F_NUM, colour: ersCol,
    });
    if (deploying || harvesting) {
      this._text(deploying ? 'DEPLOY' : 'HARVEST', eX + eW / 2 + 6, barY + 88, {
        size: 9.5, weight: 700, align: 'center', spacing: 1.6, colour: ersCol,
        glow: hexA(ersCol, 0.6), glowBlur: 8,
      });
    }
    // Driver plate, hung off the left shoulder of the bar.
    const me = race.standings?.find((s) => s.index === playerIndex);
    const pos = me?.position ?? 1;
    const teamCol = me?.colour ?? '#ffffff';
    const pw = 152, ph = 76;
    const px = barX - pw - 12, py = barY + barH - ph;
    this._panel('pos', px, py, pw, ph, {
      cut: { tl: 16, br: 16 }, accent: teamCol, accentH: 3,
      top: 'rgba(16,21,30,0.64)', bottom: 'rgba(5,8,13,0.84)',
    });
    this._label('POS', px + 14, py + 18, { size: 8.5 });
    this._text(String(pos), px + 62, py + ph - 15, {
      size: 54, weight: 700, align: 'right', font: F_NUM, slant: 11, baseline: 'alphabetic',
    });
    c.fillStyle = hexA(teamCol, 0.9);
    c.fillRect(px + 72, py + 16, 3, ph - 30);
    this._text(me?.code ?? '---', px + 84, py + 38, {
      size: 21, weight: 700, spacing: 1.4, baseline: 'alphabetic',
    });
    // Car number when the session provides one, otherwise the live interval.
    const num = me?.number;
    this._text(num != null ? `#${num}` : (me?.gapText ?? ''), px + 84, py + 57, {
      size: 15, weight: 600, font: F_NUM, baseline: 'alphabetic', colour: C.dim,
    });
  }

  _pushTrace(throttle, brake) {
    const buf = this._trace_buf ?? (this._trace_buf = { t: new Float32Array(TRACE_N), b: new Float32Array(TRACE_N), i: 0 });
    buf.t[buf.i] = clamp(throttle, 0, 1);
    buf.b[buf.i] = clamp(brake, 0, 1);
    buf.i = (buf.i + 1) % TRACE_N;
  }

  /** Rolling throttle/brake trace — the world-feed telemetry inset. */
  _trace(x, y, w, h) {
    const c = this.ctx;
    const buf = this._trace_buf;
    c.save();
    c.fillStyle = 'rgba(0,0,0,0.30)';
    c.fillRect(x, y, w, h);
    c.strokeStyle = 'rgba(255,255,255,0.13)';
    c.lineWidth = 1;
    c.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    c.fillStyle = 'rgba(255,255,255,0.07)';
    c.fillRect(x + 1, y + h / 2, w - 2, 1);

    c.beginPath();
    c.rect(x + 1, y + 1, w - 2, h - 2);
    c.clip();
    const dx = (w - 2) / (TRACE_N - 1);
    for (const [arr, colour, fill] of [[buf.b, C.red, 'rgba(255,59,48,0.24)'], [buf.t, C.green, 'rgba(34,224,124,0.22)']]) {
      c.beginPath();
      c.moveTo(x + 1, y + h - 1);
      for (let i = 0; i < TRACE_N; i++) {
        const v = arr[(buf.i + i) % TRACE_N];
        c.lineTo(x + 1 + i * dx, y + h - 2 - v * (h - 4));
      }
      c.lineTo(x + w - 1, y + h - 1);
      c.closePath();
      c.fillStyle = fill;
      c.fill();
      c.strokeStyle = colour;
      c.lineWidth = 1.4;
      c.stroke();
    }
    c.restore();
    this._label('TELEMETRY', x + 5, y + 9, { size: 7.5, colour: 'rgba(223,233,243,0.4)' });
  }

  _pedal(x, y, w, h, t, colour) {
    const c = this.ctx;
    c.fillStyle = 'rgba(255,255,255,0.07)';
    c.fillRect(x, y, w, h);
    const fh = clamp(t, 0, 1) * h;
    if (fh > 0.5) {
      c.save();
      c.shadowColor = colour; c.shadowBlur = 8;
      c.fillStyle = colour;
      c.fillRect(x, y + h - fh, w, fh);
      c.restore();
    }
    c.strokeStyle = 'rgba(255,255,255,0.14)'; c.lineWidth = 1;
    c.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    for (let i = 1; i < 4; i++) {
      c.fillStyle = 'rgba(5,8,13,0.6)';
      c.fillRect(x, y + (h * i) / 4, w, 1);
    }
  }

  // ── lap / delta / sector column ───────────────────────────────────────────

  _timingCard(x, y, race, dt) {
    const w = 268;
    const h = 140;
    this._panel('lap', x, y, w, h, { cut: { bl: 14 }, top: 'rgba(16,21,30,0.60)', bottom: 'rgba(5,8,13,0.78)' });

    this._label('LAP TIME', x + 12, y + 15);
    const sessionBest = race.bestOverall;
    const bestT = parseTime(race.bestLapText);
    const hasBest = isFinite(bestT);
    const isBest = hasBest && isFinite(sessionBest) && Math.abs(bestT - sessionBest) < 1e-3;

    this._text(race.currentLapText ?? '--:--.---', x + w - 12, y + 44, {
      size: 36, weight: 700, align: 'right', font: F_NUM, slant: 8,
      baseline: 'alphabetic', spacing: 0.2, shadow: 'rgba(0,0,0,0.5)',
    });

    const rowY = y + 64;
    this._label('LAST', x + 12, rowY + 8);
    this._text(race.lastLapText ?? '--:--.---', x + w - 12, rowY + 8, {
      size: 17, weight: 600, align: 'right', font: F_NUM,
      colour: isFinite(parseTime(race.lastLapText)) ? C.text : C.faint,
    });
    this._label('BEST', x + 12, rowY + 28);
    this._text(race.bestLapText ?? '--:--.---', x + w - 12, rowY + 28, {
      size: 17, weight: 700, align: 'right', font: F_NUM,
      colour: !hasBest ? C.faint : isBest ? C.purple : C.green,
    });

    // Sector strip.
    const st = race.sectorStatus ?? ['', '', ''];
    const times = race.sectorTimes;
    const sw = (w - 24 - 8) / 3;
    for (let i = 0; i < 3; i++) {
      const sx = x + 12 + i * (sw + 4);
      const col = sectorColour(st[i]);
      const t = times?.[i];
      this._text(isFinite(t) && t > 0 ? t.toFixed(3) : '--.---', sx + sw / 2, y + h - 16, {
        size: 13, weight: 700, align: 'center', font: F_NUM, baseline: 'alphabetic',
        colour: isFinite(t) && t > 0 ? col : C.faint,
      });
      this._slab(sx, y + h - 11, sw, 5, 2.5);
      this.ctx.fillStyle = col;
      this.ctx.fill();
    }
    return h;
  }

  _deltaCard(x, y, race, dt) {
    const w = 268, h = 54;
    const delta = race.delta ?? 0;
    this._deltaSmooth = approach(this._deltaSmooth, delta, 6, dt);
    const d = this._deltaSmooth;
    const ahead = d < 0;
    const col = ahead ? C.green : C.red;
    this._panel('delta', x, y, w, h, { cut: { bl: 14 }, top: 'rgba(16,21,30,0.58)', bottom: 'rgba(5,8,13,0.76)' });
    this._label('DELTA', x + 12, y + 14);
    const live = isFinite(d) && (race.deltaText || Math.abs(d) > 1e-4);
    if (live) this._label(ahead ? 'GAINING' : 'LOSING', x + 62, y + 14, { colour: hexA(col, 0.85) });
    const txt = live ? `${d >= 0 ? '+' : '-'}${Math.abs(d).toFixed(3)}` : '--.---';
    this._text(txt, x + w - 12, y + 24, {
      size: 28, weight: 700, align: 'right', font: F_NUM, slant: 8, baseline: 'alphabetic',
      colour: live ? col : C.faint,
    });

    // Centre-zero bar: ±1.5 s of scale.
    const bx = x + 12, bw = w - 24, by = y + h - 14, bh = 6;
    const c = this.ctx;
    c.fillStyle = 'rgba(255,255,255,0.07)';
    c.fillRect(bx, by, bw, bh);
    const mid = bx + bw / 2;
    const t = clamp(d / 1.5, -1, 1);
    c.fillStyle = hexA(col, 0.9);
    if (t >= 0) c.fillRect(mid, by, (bw / 2) * t, bh);
    else c.fillRect(mid + (bw / 2) * t, by, (bw / 2) * -t, bh);
    c.fillStyle = 'rgba(255,255,255,0.75)';
    c.fillRect(mid - 0.5, by - 2, 1, bh + 4);
    return h;
  }

  // ── tyres, fuel ───────────────────────────────────────────────────────────

  _tyreCard(x, y, tel, race, dt) {
    const w = 214, h = 178;
    const c = this.ctx;
    this._panel('tyres', x, y, w, h, { cut: { tl: 14 }, top: 'rgba(16,21,30,0.60)', bottom: 'rgba(5,8,13,0.78)' });

    const compound = tel.compound ?? 'soft';
    const comp = COMPOUNDS[compound] ?? COMPOUNDS.soft;
    this._label('TYRES', x + 13, y + 16);
    // Compound button.
    const bx = x + w - 24, by = y + 17;
    c.beginPath(); c.arc(bx, by, 9.5, 0, Math.PI * 2);
    c.fillStyle = 'rgba(6,9,14,0.9)'; c.fill();
    c.lineWidth = 2.6; c.strokeStyle = comp.colour; c.stroke();
    this._text(comp.letter, bx, by + 0.6, { size: 11, weight: 700, align: 'center', colour: comp.colour });
    const age = tel.tyreAge ?? Math.max(0, (race.lap ?? 1) - 1);
    this._text(`${age} LAP${age === 1 ? '' : 'S'}`, bx - 16, by + 0.5, {
      size: 11.5, weight: 600, align: 'right', font: F_NUM, colour: C.dim,
    });

    // Wear estimate — replaced by telemetry.tyreWear when the physics exposes it.
    const wear = tel.tyreWear ?? this._estimateWear(tel, dt);

    const cw = 62, ch = 46, gx = 22, gy = 12;
    const ox = x + (w - (cw * 2 + gx)) / 2;
    const oy = y + 34;
    // Faint chassis between the tyres so it reads as a plan view.
    c.save();
    c.strokeStyle = 'rgba(255,255,255,0.10)';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(x + w / 2, oy + 6); c.lineTo(x + w / 2, oy + ch * 2 + gy - 6);
    c.moveTo(ox + cw, oy + ch / 2); c.lineTo(ox + cw + gx, oy + ch / 2);
    c.moveTo(ox + cw, oy + ch + gy + ch / 2); c.lineTo(ox + cw + gx, oy + ch + gy + ch / 2);
    c.stroke();
    c.restore();

    for (let i = 0; i < 4; i++) {
      const tx = ox + (i % 2) * (cw + gx);
      const ty = oy + Math.floor(i / 2) * (ch + gy);
      const temp = tel.tyreTemp?.[i] ?? 88;
      const col = tyreTempColour(temp);
      const outer = i % 2 === 0 ? 'left' : 'right';

      this._shape(tx, ty, cw, ch, i % 2 === 0 ? { tl: 8, bl: 8 } : { tr: 8, br: 8 });
      const g = c.createLinearGradient(0, ty, 0, ty + ch);
      g.addColorStop(0, hexA(col, 0.92));
      g.addColorStop(1, hexA(col, 0.55));
      c.fillStyle = g;
      c.fill();
      c.strokeStyle = 'rgba(0,0,0,0.45)'; c.lineWidth = 1; c.stroke();

      // Tread grooves.
      c.save();
      this._shape(tx, ty, cw, ch, i % 2 === 0 ? { tl: 8, bl: 8 } : { tr: 8, br: 8 });
      c.clip();
      c.fillStyle = 'rgba(0,0,0,0.14)';
      for (let g2 = 0; g2 < 3; g2++) c.fillRect(tx + 8 + g2 * 16, ty, 3, ch);
      c.restore();

      this._text(String(Math.round(temp)), tx + cw / 2 + 4, ty + ch / 2 + 9, {
        size: 25, weight: 700, align: 'right', font: F_NUM, baseline: 'alphabetic',
        colour: 'rgba(5,8,12,0.94)',
      });
      this._text('°', tx + cw / 2 + 6, ty + ch / 2 + 9, {
        size: 13, weight: 700, align: 'left', baseline: 'alphabetic', colour: 'rgba(5,8,12,0.6)',
      });
      this._text(CORNERS[i], tx + 5, ty + 10, {
        size: 8.5, weight: 700, spacing: 0.8, colour: 'rgba(5,8,12,0.60)',
      });

      // Wear on the outboard edge, brake temperature on the inboard edge.
      const wv = clamp(wear[i] ?? 0, 0, 1);
      const wx = outer === 'left' ? tx - 7 : tx + cw + 3;
      c.fillStyle = 'rgba(255,255,255,0.10)';
      c.fillRect(wx, ty, 4, ch);
      c.fillStyle = wv > 0.75 ? C.red : wv > 0.5 ? C.amber : C.green;
      c.fillRect(wx, ty + ch * wv, 4, ch * (1 - wv));

      const bt = clamp(((tel.brakeTemp?.[i] ?? 260) - 120) / 700, 0, 1);
      const bx2 = outer === 'left' ? tx + cw + 1 : tx - 3;
      const bg = c.createLinearGradient(0, ty + ch, 0, ty);
      bg.addColorStop(0, hexA('#ff5a17', 0.15));
      bg.addColorStop(1, hexA('#ff5a17', 0.95));
      c.fillStyle = 'rgba(255,255,255,0.06)';
      c.fillRect(bx2, ty, 2, ch);
      c.fillStyle = bg;
      c.fillRect(bx2, ty + ch * (1 - bt), 2, ch * bt);
    }

    // Fuel.
    const fy = y + h - 26;
    const laps = race.totalLaps ?? 24;
    const lapNow = race.lap ?? 1;
    const prog = clamp((lapNow - 1 + this._lapFraction(tel)) / laps, 0, 1);
    const fuel = tel.fuelKg ?? 103 * (1 - prog) + 1.5;
    const perLap = 103 / laps;
    const margin = fuel / perLap - (laps - lapNow + 1 - this._lapFraction(tel));
    this._label('FUEL', x + 13, fy + 2);
    this._text(`${fuel.toFixed(1)}`, x + 62, fy + 3, { size: 17, weight: 700, font: F_NUM, baseline: 'middle' });
    this._text('kg', x + 62 + this._measure(fuel.toFixed(1), { size: 17, weight: 700, font: F_NUM }) + 3, fy + 4, {
      size: 9.5, weight: 700, colour: C.dim,
    });
    this._text(`${margin >= 0 ? '+' : ''}${margin.toFixed(2)}`, x + w - 13, fy + 3, {
      size: 15, weight: 700, align: 'right', font: F_NUM,
      colour: margin >= 0 ? C.green : C.red,
    });
    this._label('LAP', x + w - 13 - this._measure(`${margin >= 0 ? '+' : ''}${margin.toFixed(2)}`, { size: 15, weight: 700, font: F_NUM }) - 5, fy + 3, { align: 'right' });
    this._bar(x + 13, y + h - 12, w - 26, 4, fuel / 103, hexA('#9fd8ff', 0.85));
    return h;
  }

  _lapFraction(tel) {
    if (!this.circuit || !isFinite(tel.trackS)) return 0;
    return clamp(tel.trackS / this.circuit.length, 0, 1);
  }

  _estimateWear(tel, dt) {
    const slipR = tel.slipRatio, slipA = tel.slipAngle;
    for (let i = 0; i < 4; i++) {
      const s = Math.abs(slipR?.[i] ?? 0) + Math.abs(slipA?.[i] ?? 0) * 1.6;
      this._wear[i] = clamp(this._wear[i] + (0.0004 + s * 0.0022) * dt, 0, 1);
    }
    return this._wear;
  }

  // ── minimap ───────────────────────────────────────────────────────────────

  _minimap(x, y, size, cars, playerIndex, race) {
    const c = this.ctx;
    const circuit = this.circuit;
    if (!circuit) return;
    if (!this._miniPath || this._miniSize !== size) this._buildMiniPath(size);

    this._panel('mini', x, y, size, size, { cut: { tl: 14, br: 14 }, top: 'rgba(14,19,27,0.55)', bottom: 'rgba(5,8,13,0.72)' });
    this._label('CIRCUIT MAP', x + 12, y + 14);

    c.save();
    c.translate(x, y);

    // Casing, then the ribbon, then sector-coloured overlays.
    c.lineJoin = 'round'; c.lineCap = 'round';
    c.strokeStyle = 'rgba(0,0,0,0.55)'; c.lineWidth = 7.5; c.stroke(this._miniPath);
    c.strokeStyle = 'rgba(190,208,226,0.30)'; c.lineWidth = 5.5; c.stroke(this._miniPath);
    c.strokeStyle = 'rgba(236,244,252,0.92)'; c.lineWidth = 1.8; c.stroke(this._miniPath);

    // DRS zones in cyan.
    for (const path of this._miniDrs) {
      c.strokeStyle = hexA(C.cyan, 0.9);
      c.lineWidth = 2.6;
      c.stroke(path);
    }

    // Sector boundaries; the start/finish gets a chequered block.
    for (let i = 0; i < this._miniSectorMarks.length; i++) {
      const m = this._miniSectorMarks[i];
      if (i === 0) {
        c.save();
        c.translate(m.x, m.y);
        c.rotate(Math.atan2(m.ny, m.nx));
        for (let q = 0; q < 6; q++) {
          c.fillStyle = q % 2 ? '#ffffff' : '#12161c';
          c.fillRect(-6 + q * 2, -3.5, 2, 3.5);
          c.fillStyle = q % 2 ? '#12161c' : '#ffffff';
          c.fillRect(-6 + q * 2, 0, 2, 3.5);
        }
        c.restore();
      } else {
        c.strokeStyle = 'rgba(255,255,255,0.6)';
        c.lineWidth = 1.6;
        c.beginPath();
        c.moveTo(m.x - m.nx * 5, m.y - m.ny * 5);
        c.lineTo(m.x + m.nx * 5, m.y + m.ny * 5);
        c.stroke();
      }
    }

    for (const car of cars ?? []) {
      const p = circuit.sampleAt(car.s);
      const px = this._mini.ox + (p.position.x + p.right.x * car.lateral) * this._mini.scale;
      const py = this._mini.oy + (p.position.z + p.right.z * car.lateral) * this._mini.scale;
      const me = car.index === playerIndex;
      c.beginPath();
      c.arc(px, py, me ? 4.4 : 2.9, 0, Math.PI * 2);
      c.fillStyle = me ? '#ffffff' : car.colour;
      if (me) { c.shadowColor = '#ffffff'; c.shadowBlur = 9; }
      c.fill();
      c.shadowBlur = 0;
      c.strokeStyle = 'rgba(4,7,11,0.85)';
      c.lineWidth = me ? 1.5 : 1;
      c.stroke();
    }
    c.restore();

    // Sector legend along the bottom edge.
    const st = race.sectorStatus ?? ['', '', ''];
    for (let i = 0; i < 3; i++) {
      const sw = (size - 24 - 8) / 3;
      const sx = x + 12 + i * (sw + 4);
      this._slab(sx, y + size - 13, sw, 4, 2);
      c.fillStyle = sectorColour(st[i]);
      c.fill();
      this._label(`S${i + 1}`, sx + sw / 2, y + size - 20, { align: 'center', size: 8 });
    }
  }

  _buildMiniPath(size) {
    const circuit = this.circuit;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const s of circuit.samples) {
      minX = Math.min(minX, s.position.x); maxX = Math.max(maxX, s.position.x);
      minZ = Math.min(minZ, s.position.z); maxZ = Math.max(maxZ, s.position.z);
    }
    const padX = 22, padTop = 30, padBot = 32;
    const availW = size - padX * 2;
    const availH = size - padTop - padBot;
    const scale = Math.min(availW / (maxX - minX), availH / (maxZ - minZ));
    this._mini = {
      scale,
      ox: padX + (availW - (maxX - minX) * scale) / 2 - minX * scale,
      oy: padTop + (availH - (maxZ - minZ) * scale) / 2 - minZ * scale,
    };
    const P = (s) => [this._mini.ox + s.position.x * this._mini.scale, this._mini.oy + s.position.z * this._mini.scale];

    this._miniPath = new Path2D();
    circuit.samples.forEach((s, i) => {
      const [px, py] = P(s);
      i ? this._miniPath.lineTo(px, py) : this._miniPath.moveTo(px, py);
    });
    this._miniPath.closePath();

    // DRS zones as separate sub-paths.
    this._miniDrs = [];
    for (const z of circuit.drsZones ?? []) {
      const path = new Path2D();
      const i0 = circuit.sampleIndex(z.startS), i1 = circuit.sampleIndex(z.endS);
      let first = true;
      for (let i = i0; ; i = (i + 1) % circuit.samples.length) {
        const [px, py] = P(circuit.samples[i]);
        first ? (path.moveTo(px, py), first = false) : path.lineTo(px, py);
        if (i === i1) break;
      }
      this._miniDrs.push(path);
    }

    // Start/finish + sector boundaries.
    this._miniSectorMarks = (circuit.sectorStarts ?? [0]).map((s) => {
      const sm = circuit.sampleAt(s);
      const [px, py] = P(sm);
      const len = Math.hypot(sm.right.x, sm.right.z) || 1;
      return { x: px, y: py, nx: sm.right.x / len, ny: sm.right.z / len };
    });
    this._miniSize = size;
  }

  // ── event cards ───────────────────────────────────────────────────────────

  /** Detect sector completions, personal bests and session bests. */
  _pumpEvents(race, dt) {
    const st = race.sectorStatus ?? ['', '', ''];
    const lap = race.lap ?? 1;
    if (lap !== this._prevLap) {
      this._prevLap = lap;
      this._prevSectors = ['', '', ''];
      this._lapMark = this.time;
      this._sectorMark = this.time;
      const last = parseTime(race.lastLapText);
      if (isFinite(last) && last > 0) {
        const best = race.bestOverall;
        const session = isFinite(best) && last <= best + 1e-3;
        const personal = last <= (this._personalBest ?? Infinity) + 1e-3;
        this._personalBest = Math.min(this._personalBest, last);
        if (session || personal) {
          this._pushCard({
            kind: session ? 'fastest' : 'pb',
            title: session ? 'FASTEST LAP' : 'PERSONAL BEST',
            value: formatLapTime(last),
            // A PERSONAL BEST card is about the player, so it must never borrow
            // the fastest-lap holder's code.
            sub: (session ? race.fastestLap?.code : null) ?? race.playerCode ?? '',
            colour: session ? C.purple : C.green,
            life: session ? 6 : 4.5,
          });
        }
      }
    }
    for (let i = 0; i < 3; i++) {
      if (st[i] && st[i] !== this._prevSectors[i]) {
        this._prevSectors[i] = st[i];
        const t = race.sectorTimes?.[i] ?? this.time - this._sectorMark;
        this._sectorMark = this.time;
        this._pushCard({
          kind: 'sector',
          title: `SECTOR ${i + 1}`,
          value: t > 0 && t < 300 ? t.toFixed(3) : '--.---',
          sub: st[i] === 'purple' ? 'SESSION BEST' : st[i] === 'green' ? 'PERSONAL BEST' : '',
          colour: sectorColour(st[i]),
          life: 3.4,
        });
      }
    }
    for (const card of this._cards) card.age += dt;
    this._cards = this._cards.filter((c) => c.age < c.life);
  }

  _pushCard(card) {
    card.age = 0;
    this._cards = this._cards.filter((c) => c.kind !== card.kind || c.title !== card.title);
    this._cards.push(card);
  }

  /** Cards stack upward from `y`, sliding in from the right edge. */
  _drawCards(right, y) {
    const c = this.ctx;
    let cursor = y;
    for (let i = this._cards.length - 1; i >= 0; i--) {
      const card = this._cards[i];
      const w = 268, h = card.kind === 'sector' ? 50 : 58;
      const inT = clamp(card.age / 0.32, 0, 1);
      const outT = clamp((card.life - card.age) / 0.28, 0, 1);
      const e = easeOutBack(inT) * outT;
      const x = right - w + (1 - e) * (w + 30);
      const alpha = clamp(e, 0, 1);
      cursor -= h + 8;
      c.save();
      c.globalAlpha = alpha;
      this._panel(`card${i}`, x, cursor, w, h, {
        cut: { bl: 14 }, accent: card.colour, accentH: 3,
        top: hexA(card.colour, 0.20), bottom: 'rgba(5,8,13,0.82)',
        alpha,
      });
      this._label(card.title, x + 12, cursor + 16, { colour: hexA(card.colour, 0.95), size: 10, spacing: 2 });
      this._text(card.value, x + w - 12, cursor + h - 12, {
        size: card.kind === 'sector' ? 26 : 30, weight: 700, align: 'right', font: F_NUM,
        slant: 8, baseline: 'alphabetic', colour: '#ffffff',
      });
      if (card.sub) {
        this._text(card.sub, x + 12, cursor + h - 15, {
          size: 12, weight: 700, spacing: 1.2, colour: hexA(card.colour, 0.9),
        });
      }
      c.restore();
    }
  }

  // ── top strip ─────────────────────────────────────────────────────────────

  _sessionStrip(race, frame) {
    const c = this.ctx;
    const w = 330, h = 30;
    const x = (this.uw - w) / 2, y = 20;
    const flag = frame.flag ?? 'green';
    const flagCol = flag === 'yellow' ? C.yellow : flag === 'red' ? C.red : flag === 'sc' ? C.amber : C.green;
    this._panel('strip', x, y, w, h, { cut: { tl: 12, br: 12 }, top: 'rgba(14,19,27,0.58)', bottom: 'rgba(5,8,13,0.76)' });
    c.save();
    this._shape(x, y, w, h, { tl: 12, br: 12 });
    c.clip();
    c.fillStyle = flagCol;
    if (flag !== 'green') c.globalAlpha = 0.5 + 0.5 * Math.sin(this.time * 6);
    c.fillRect(x, y, 6, h);
    c.restore();

    const label = frame.banner ?? (flag === 'sc' ? 'SAFETY CAR' : flag === 'yellow' ? 'YELLOW FLAG' :
      flag === 'red' ? 'RED FLAG' : (race.phase === 'finished' ? 'CHEQUERED FLAG' : 'RACE'));
    this._text(label, x + 16, y + h / 2 + 0.5, {
      size: 12.5, weight: 700, spacing: 2.4, colour: flag === 'green' ? C.text : flagCol,
    });
    // Laps remaining, then conditions.
    const remain = Math.max(0, (race.totalLaps ?? 0) - (race.lap ?? 1) + 1);
    const mid = x + w - 132;
    c.fillStyle = 'rgba(255,255,255,0.12)';
    c.fillRect(mid - 12, y + 8, 1, h - 16);
    this._text(`${remain}`, mid + 14, y + h / 2 + 1, {
      size: 16, weight: 700, align: 'right', font: F_NUM,
    });
    this._label('LAPS TO GO', mid + 18, y + h / 2 + 1, { size: 8 });
    c.fillStyle = 'rgba(255,255,255,0.12)';
    c.fillRect(x + w - 62, y + 8, 1, h - 16);
    const wx = frame.weather?.label ?? 'DRY';
    this._text(String(wx).toUpperCase(), x + w - 14, y + h / 2 + 0.5, {
      size: 11.5, weight: 700, spacing: 1.2, align: 'right', colour: C.dim,
    });
  }

  // ── main ──────────────────────────────────────────────────────────────────

  render(frame) {
    if (!this.visible) return;
    const c = this.ctx;
    const dt = Math.min(frame.dt ?? 1 / 60, 0.1);
    this.time += dt;

    const s = this.dpr * this.k;
    c.setTransform(s, 0, 0, s, 0, 0);
    c.clearRect(0, 0, this.uw, this.uh);
    this._glassUsed.clear();

    const tel = frame.telemetry ?? {};
    const race = frame.race ?? EMPTY_RACE;
    const playerIndex = frame.playerIndex ?? 0;

    this._pumpEvents(race, dt);

    const pad = 26;
    const towerH = this._tower(pad, pad, race, playerIndex, dt);

    const rightX = this.uw - pad - 268;
    const lapH = this._timingCard(rightX, pad, race, dt);
    this._deltaCard(rightX, pad + lapH + 8, race, dt);

    const tyreY = this.uh - pad - 178;
    this._tyreCard(this.uw - pad - 214, tyreY, tel, race, dt);

    const miniSize = 208;
    this._minimap(pad, Math.max(pad + towerH + 14, this.uh - pad - miniSize), miniSize, frame.cars, playerIndex, race);

    this._driverBar(tel, race, playerIndex, dt);
    this._sessionStrip(race, frame);
    this._drawCards(this.uw - pad, tyreY - 14);

    // Countdown / phase overlay.
    if (race.phase === 'countdown' && (race.countdown ?? 0) > 0) {
      const n = Math.ceil(race.countdown);
      this._text(String(n), this.uw / 2, this.uh / 2 + 40, {
        size: 130, weight: 700, align: 'center', font: F_NUM, slant: 10,
        baseline: 'alphabetic', glow: 'rgba(0,0,0,0.8)', glowBlur: 30,
      });
    }

    // Flag wash.
    if (frame.flag && frame.flag !== 'green') {
      const col = frame.flag === 'yellow' ? C.yellow : frame.flag === 'red' ? C.red : C.cyan;
      const g = c.createLinearGradient(0, 0, 0, this.uh);
      g.addColorStop(0, hexA(col, 0.16));
      g.addColorStop(0.35, hexA(col, 0.0));
      g.addColorStop(0.65, hexA(col, 0.0));
      g.addColorStop(1, hexA(col, 0.16));
      c.fillStyle = g;
      c.fillRect(0, 0, this.uw, this.uh);
    }

    // Retire unused glass panels.
    for (const [id, el] of this._glassPool) {
      if (!this._glassUsed.has(id) && el.style.display !== 'none') el.style.display = 'none';
    }
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

const EMPTY_RACE = {
  lap: 1, totalLaps: 1, currentLapText: '--:--.---', lastLapText: '--:--.---',
  bestLapText: '--:--.---', sectorStatus: ['', '', ''], delta: 0, deltaText: '',
  standings: [], phase: 'green',
};

function sectorColour(status) {
  return status === 'purple' ? C.purple : status === 'green' ? C.green
    : status === 'yellow' ? C.yellow : 'rgba(255,255,255,0.13)';
}

/** Cold blue → working green → amber → red, keyed to real slick temperatures. */
const TEMP_STOPS = [
  [55, 60, 130, 235],
  [80, 62, 200, 190],
  [95, 46, 214, 96],
  [108, 214, 196, 40],
  [118, 255, 148, 26],
  [132, 255, 58, 44],
];
function tyreTempColour(temp) {
  const s = TEMP_STOPS;
  if (temp <= s[0][0]) return `rgb(${s[0][1]},${s[0][2]},${s[0][3]})`;
  for (let i = 1; i < s.length; i++) {
    if (temp <= s[i][0] || i === s.length - 1) {
      const u = clamp((temp - s[i - 1][0]) / (s[i][0] - s[i - 1][0]), 0, 1);
      return `rgb(${Math.round(lerp(s[i - 1][1], s[i][1], u))},${Math.round(lerp(s[i - 1][2], s[i][2], u))},${Math.round(lerp(s[i - 1][3], s[i][3], u))})`;
    }
  }
  return '#ffffff';
}

function compoundFor(index) {
  return COMPOUND_CYCLE[(index * 7 + 3) % COMPOUND_CYCLE.length];
}

function parseGap(text) {
  if (!text || text === 'LEADER') return 0;
  const v = parseFloat(String(text).replace('+', ''));
  return isFinite(v) ? v : NaN;
}

function parseTime(text) {
  if (!text || text.indexOf('-') === 0 || text.indexOf(':') < 0) return NaN;
  const [m, s] = String(text).split(':');
  const v = parseInt(m, 10) * 60 + parseFloat(s);
  return isFinite(v) ? v : NaN;
}

function easeOutBack(t) {
  if (t >= 1) return 1;
  const c1 = 1.70158, c3 = c1 + 1;
  const p = t - 1;
  return 1 + c3 * p * p * p + c1 * p * p;
}

/** '#rrggbb' + alpha -> 'rgba()'. Falls back to the input for non-hex colours. */
function hexA(hex, a) {
  if (typeof hex !== 'string' || hex[0] !== '#') return hex;
  let h = hex.slice(1);
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/** mm:ss.mmm — the canonical lap-time format used across the HUD and race UI. */
export function formatLapTime(seconds) {
  if (!isFinite(seconds) || seconds <= 0) return '--:--.---';
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(3)}`;
}

export function formatGap(seconds) {
  if (!isFinite(seconds)) return '--';
  if (seconds === 0) return 'LEADER';
  return `+${seconds.toFixed(3)}`;
}
