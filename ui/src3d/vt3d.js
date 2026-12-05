/* VoltTwin 3D ride playback. Source for ui/vt3d.bundle.js (build: scripts/build_3d.sh).
 * Draws the current design next to a reference design, from live /mission/run results,
 * and plays the run back so cell colours follow temperature. Cell colours scale each
 * cell's end-of-run 2D-screen temperature along the lumped temperature curve:
 * illustrative, not CFD. Works offline: three.js is bundled in. */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Same stops as the CSS legend gradient (styles.css .ramp). CSS interpolates in sRGB, so we do too.
export const RAMP_STOPS = [[0, '#2b6cb0'], [0.3, '#14b8a6'], [0.55, '#eab308'], [0.75, '#f97316'], [1, '#ef4444']];
const RAMP = RAMP_STOPS.map(([u, h]) => [u, [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)]);
const EMISSIVE = 0.62;  // share of each cell's colour that does not depend on lighting (tuned so lit faces match the legend)
const PLAY_SECONDS = 22.5;  // a whole run plays in 22.5 s at 1x, 45 s at the default 1/2x

// legend colour for u in 0..1, set as sRGB (three converts to linear internally; output is sRGB again)
function rampColor(u, out) {
  u = Math.max(0, Math.min(1, u));
  let k = 1; while (k < RAMP.length - 1 && u > RAMP[k][0]) k++;
  const a = RAMP[k - 1], b = RAMP[k], f = (u - a[0]) / (b[0] - a[0]);
  return out.setRGB(...a[1].map((v, i) => v + (b[1][i] - v) * f), THREE.SRGBColorSpace);
}

const HTML = `
<div class="v3-stage"></div>
<div class="v3-tip"></div>
<div class="v3-delta"><b>–</b><span>current vs reference, right now</span></div>
<div class="v3-legend" aria-label="Temperature colour scale"><div class="lg-bar"></div><div class="lg-ticks"></div></div>
<aside class="v3-hud" data-side="A"></aside>
<aside class="v3-hud" data-side="B"></aside>
<div class="v3-bar">
  <div class="v3-ctl">
    <button class="v3-play" type="button">▶ Play</button>
    <span class="v3-clock">0:00</span>
    <span class="v3-sp"><button type="button" data-sp="0.5" class="on">½×</button><button type="button" data-sp="1">1×</button><button type="button" data-sp="3">3×</button></span>
    <label>Exploded <input class="v3-ex" type="range" min="0" max="1" step="0.01" value="0"></label>
    <label><input class="v3-spin" type="checkbox"> Rotate</label>
    <button class="v3-full" type="button" title="Full screen">⛶</button>
  </div>
  <div class="v3-tl">
    <div class="v3-mks"></div>
    <input class="v3-scrub" type="range" min="0" step="0.01" value="0" aria-label="Run time">
    <div class="v3-stripw"><canvas class="v3-strip" aria-label="Drive cycle: pack current coloured by cell temperature"></canvas><i class="v3-ph"></i></div>
  </div>
  <p class="v3-cap" aria-live="polite"></p>
</div>
<p class="v3-note">Colours are estimated from a simplified (lumped) thermal model, not CFD. Cooling values are assumed until bench data exists. Drag to rotate, scroll to zoom, hover a cell for its temperature.</p>`;

function hudHTML(m) {
  return `<div class="role">${m.side === 'B' ? 'Current' : 'Reference'}</div>
  <h4>${esc(m.name)} <span class="tag">${esc(m.tag)}</span><small>${esc(m.sub)}</small></h4><div class="t">–</div>
  <div class="row"><span>SOC <b class="socv">–</b></span><span>${m.blockedShort} <b class="blk">0</b></span><span>${m.mass.toFixed(1)} kg</span></div>
  <span class="st ok">Inside all limits</span>`;
}

// One colour scale for both packs: ticks every 5 K, the charge limit(s) marked, one marker per pack.
function legendHTML(A, B) {
  const tmin = A.tmin, pct = t => Math.max(0, Math.min(100, (t - tmin) / 15 * 100));
  const lims = [...new Set([A.tChg, B.tChg])];
  return {
    bar: lims.map(l => `<u style="left:${pct(l)}%"></u>`).join('') +
      [A, B].map(m => `<i data-side="${m.side}" title="${esc(m.name)}"><em>${esc(m.tag)}</em></i>`).join(''),
    ticks: [0, 5, 10, 15].map(d => `<span style="left:${pct(tmin + d)}%">${tmin + d}${d === 15 ? ' °C' : ''}</span>`).join('') +
      lims.map(l => `<b style="left:${pct(l)}%">${l} °C charge limit</b>`).join(''),
  };
}
// Playback markers from engine results: limit crossing (from the shown card value), first regen/charge block, run end + stop reason.
function buildMarkers(mods, e2w) {
  const out = [];
  for (const m of mods) {
    const thr = m.tChg + 0.05;  // card shows round(T,1); it reads above the limit from T >= limit + 0.05
    for (let k = 1; k < m.ts.length; k++) {
      const a = m.ts[k - 1], b = m.ts[k];
      if (a[1] < thr && b[1] >= thr) {
        out.push({ t: a[0] + (thr - a[1]) / (b[1] - a[1]) * (b[0] - a[0]), kind: 'cross', side: m.side,
          text: `${m.name} goes above the ${m.tChg} °C charge limit` }); break;
      }
      if (k === 1 && a[1] >= thr) { out.push({ t: 0, kind: 'cross', side: m.side, text: `${m.name} starts above the ${m.tChg} °C charge limit` }); break; }
    }
    if (m.events.length) out.push({ t: m.events[0], kind: 'block', side: m.side,
      text: `BMS blocks ${e2w ? 'regen' : 'charging'} on ${m.name} (${m.events.length}× in this run)` });
    out.push({ t: m.stop, kind: 'end', side: m.side, text: `${m.name} run ends: ${m.stopText}` });
  }
  return out.sort((a, b) => a.t - b.t);
}

class Viewer {
  constructor(root) {
    this.root = root; root.classList.add('vt3d'); root.innerHTML = HTML;
    const q = s => root.querySelector(s); this.q = q;
    this.stage = q('.v3-stage');
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });  // canvas stays readable for screenshots and colour checks
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.NoToneMapping;  // keep cell colours equal to the legend ramp
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.stage.appendChild(this.renderer.domElement);
    this.labels = new CSS2DRenderer(); this.labels.domElement.className = 'v3-labels'; this.stage.appendChild(this.labels.domElement);
    const scene = this.scene = new THREE.Scene();
    scene.background = new THREE.Color(0x07111d); scene.fog = new THREE.Fog(0x07111d, 1600, 7000);
    this.cam = new THREE.PerspectiveCamera(34, 2, 1, 9000);
    this.ctl = new OrbitControls(this.cam, this.labels.domElement);
    Object.assign(this.ctl, { enableDamping: true, maxPolarAngle: Math.PI * 0.49, minDistance: 250, maxDistance: 6000, autoRotateSpeed: 0.6 });
    scene.add(new THREE.HemisphereLight(0xffffff, 0x3a4250, 1.0));  // neutral (untinted) light keeps cell hues true
    const key = new THREE.DirectionalLight(0xffffff, 1.7); key.position.set(300, 600, 400); scene.add(key);
    const rim = new THREE.DirectionalLight(0xffffff, 0.6); rim.position.set(-500, 200, -400); scene.add(rim);
    const grid = new THREE.GridHelper(4000, 80, 0x1d3550, 0x10233a); grid.position.y = -32; scene.add(grid);
    this.mats = {
      cap: new THREE.MeshStandardMaterial({ color: 0xcfd6dd, metalness: 0.9, roughness: 0.3 }),
      alu: new THREE.MeshStandardMaterial({ color: 0xaab6c2, metalness: 0.85, roughness: 0.3 }),
      nickel: new THREE.MeshStandardMaterial({ color: 0xd08a4e, metalness: 0.6, roughness: 0.4 }),
      floor: new THREE.MeshStandardMaterial({ color: 0x2a3644, roughness: 0.8 }),
    };
    this.mods = []; this.t = 0; this.playing = false; this.speed = 0.5; this.markers = []; this.onTime = null; this.explode = 0; this.intro = 1;
    this.visible = true; this.clock = 0; this.tmpC = new THREE.Color();
    this.reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.P1 = new THREE.Vector3(0, 560, 980); this.P0 = new THREE.Vector3(0, 1500, 1900);
    this.ctl.addEventListener('start', () => { this.userMoved = true; });
    this.bind();
    new ResizeObserver(() => this.resize()).observe(root);
    new IntersectionObserver(es => { this.visible = es[0].isIntersecting; }).observe(root);
    this.last = performance.now();
    const loop = now => { this.frame(now); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  bind() {
    const q = this.q;
    q('.v3-play').onclick = () => { if (this.t >= this.tmax) this.t = 0; this.setPlaying(!this.playing); };
    q('.v3-scrub').oninput = e => { this.t = +e.target.value; this.setPlaying(false); };
    this.root.querySelectorAll('[data-sp]').forEach(b => b.onclick = () => {
      this.speed = +b.dataset.sp; this.root.querySelectorAll('[data-sp]').forEach(x => x.classList.toggle('on', x === b)); });
    q('.v3-ex').oninput = e => { this.explode = +e.target.value; this.applyExplode(); };
    q('.v3-spin').onchange = e => { this.ctl.autoRotate = e.target.checked; };
    q('.v3-full').onclick = () => {
      try { if (document.fullscreenElement) document.exitFullscreen(); else this.root.requestFullscreen(); } catch (e) { /* not allowed */ }
    };
    const ray = new THREE.Raycaster(), mouse = new THREE.Vector2(), tip = q('.v3-tip');
    this.labels.domElement.addEventListener('pointermove', e => {
      const r = this.renderer.domElement.getBoundingClientRect();
      mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(mouse, this.cam);
      const hit = ray.intersectObjects(this.mods.flatMap(m => m.cells), false)[0];
      if (!hit) { tip.style.display = 'none'; return; }
      const u = hit.object.userData;
      tip.style.display = 'block'; tip.style.left = (e.clientX - r.left + 14) + 'px'; tip.style.top = (e.clientY - r.top + 10) + 'px';
      tip.innerHTML = `<b>${esc(u.name)}</b> · series group ${u.i + 1}, cell ${u.j + 1}<br>${u.t.toFixed(1)} °C`;
    });
    this.labels.domElement.addEventListener('pointerleave', () => { tip.style.display = 'none'; });
  }

  setPlaying(p) { this.playing = p; this.q('.v3-play').textContent = p ? '❚❚ Pause' : (this.t >= this.tmax ? '↺ Replay' : '▶ Play'); }

  clear() {
    for (const m of this.mods) {
      this.scene.remove(m.root);
      m.root.traverse(o => {
        if (o.isCSS2DObject && o.element) o.element.remove();
        if (o.geometry) o.geometry.dispose();
        if (o.material && !Object.values(this.mats).includes(o.material)) o.material.dispose();
      });
    }
    this.mods = [];
  }

  buildModule(m, offsetX, side) {
    const L = m.bbox.length, W = m.bbox.width, ox = -L / 2, oz = -W / 2, CH = m.cellH, dia = m.dia;
    const root = new THREE.Group(); root.position.x = offsetX; this.scene.add(root);
    const parts = { plate: new THREE.Group(), cells: new THREE.Group(), bus: new THREE.Group(), lid: new THREE.Group() };
    Object.values(parts).forEach(g => root.add(g));
    if (m.plate) {
      const plate = new THREE.Mesh(new THREE.BoxGeometry(L + 12, 8, W + 12), this.mats.alu); plate.position.y = -4; parts.plate.add(plate);
      for (let k = 0; k < 14; k++) { const fin = new THREE.Mesh(new THREE.BoxGeometry(L + 12, 14, 2.5), this.mats.alu); fin.position.set(0, -15, oz - 6 + (k + 0.5) * (W + 12) / 14); parts.plate.add(fin); }
    } else {
      const floor = new THREE.Mesh(new THREE.BoxGeometry(L + 12, 3, W + 12), this.mats.floor); floor.position.y = -1.5; parts.plate.add(floor);
    }
    const cellGeo = new THREE.CylinderGeometry(dia / 2 - 0.5, dia / 2 - 0.5, CH, 24);
    const capGeo = new THREE.CylinderGeometry(dia / 2 - 3, dia / 2 - 3, 1.5, 16);
    const cells = [], pos = {};
    for (const c of m.cells) {
      const mesh = new THREE.Mesh(cellGeo, new THREE.MeshStandardMaterial({ roughness: 0.6, metalness: 0 }));
      mesh.position.set(ox + c.x, 1.5 + CH / 2, oz + c.y);
      const cap = new THREE.Mesh(capGeo, this.mats.cap); cap.position.y = CH / 2 + 0.75; mesh.add(cap);
      mesh.userData = { i: c.i, j: c.j, tEnd: c.t_c, t: m.amb, name: m.name };
      parts.cells.add(mesh); cells.push(mesh); pos[c.i + ',' + c.j] = [ox + c.x, oz + c.y];
    }
    const S = 1 + Math.max(...m.cells.map(c => c.i)), P = 1 + Math.max(...m.cells.map(c => c.j)), yb = 1.5 + CH + 2;
    const strip = (a, b, w) => {
      if (!a || !b) return;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const s = new THREE.Mesh(new THREE.BoxGeometry(Math.hypot(dx, dz) + w, 0.8, w), this.mats.nickel);
      s.position.set((a[0] + b[0]) / 2, yb, (a[1] + b[1]) / 2); s.rotation.y = -Math.atan2(dz, dx); parts.bus.add(s);
    };
    for (let i = 0; i < S; i++) for (let j = 0; j < P - 1; j++) strip(pos[i + ',' + j], pos[i + ',' + (j + 1)], 4.5);
    for (let i = 0; i < S - 1; i++) { const j = i % 2 ? 0 : P - 1; strip(pos[i + ',' + j], pos[(i + 1) + ',' + j], 7); }
    const ths = m.thermistors.map(t => {
      const p = pos[t.i + ',' + t.j]; if (!p) return null;
      const s = new THREE.Mesh(new THREE.SphereGeometry(3.4, 16, 12), new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 0.8 }));
      s.position.set(p[0], yb + 3, p[1]); parts.bus.add(s); return s;
    }).filter(Boolean);
    const H = CH + 16;
    const shell = new THREE.Mesh(new THREE.BoxGeometry(L + 12, H - 4, W + 12), new THREE.MeshStandardMaterial({ color: 0x4d9be0, transparent: true, opacity: 0.07, depthWrite: false, side: THREE.DoubleSide }));
    shell.position.y = (H - 4) / 2; parts.lid.add(shell);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(shell.geometry), new THREE.LineBasicMaterial({ color: side === 'B' ? 0x14b8a6 : 0x64748b, transparent: true, opacity: 0.8 }));
    edges.position.copy(shell.position); parts.lid.add(edges);
    const NP = 120, pp = new Float32Array(NP * 3), seeds = [];
    for (let k = 0; k < NP; k++) seeds.push([ox + Math.random() * L, oz + Math.random() * W, Math.random()]);
    const pg = new THREE.BufferGeometry(); pg.setAttribute('position', new THREE.BufferAttribute(pp, 3));
    const pts = new THREE.Points(pg, new THREE.PointsMaterial({ color: m.plate ? 0x5eead4 : 0xfb923c, size: 3.2, transparent: true, opacity: 0, depthWrite: false }));
    root.add(pts);
    const mk = (cls, html, x, y, z) => { const d = document.createElement('div'); d.className = cls; d.innerHTML = html; const o = new CSS2DObject(d); o.position.set(x, y, z); root.add(o); return d; };
    const flash = mk('v3-flash', `${esc(m.blockedFlash)} · above ${m.tChg} °C`, 0, H + 75, 0);
    const hotEl = mk('v3-hot', '', 0, 0, 0), hotObj = root.children[root.children.length - 1];
    return Object.assign(m, { root, parts, cells, ths, pts, pp, seeds, flash, hotEl, hotObj, CH, L, W, side, lastFlash: -99 });
  }

  show(payload) {
    this.clear();
    const prep = (x, side) => {  // eslint-disable-line no-shadow
      const r = x.run, s = r.sim.series, n = s.t_s.length, step = Math.max(1, Math.ceil(n / 400)), ts = [];
      let kPeak = 0; for (let k = 1; k < n; k++) if (s.t_cell_c[k] > s.t_cell_c[kPeak]) kPeak = k;
      const idx = new Set([n - 1, kPeak]); for (let k = 0; k < n; k += step) idx.add(k);
      [...idx].sort((a, b) => a - b).forEach(k => ts.push([s.t_s[k] / 60, s.t_cell_c[k], s.soc[k] * 100, s.i_pack_a[k]]));
      const amb = payload.ambient, tmin = Math.min(35, Math.floor(amb));
      return {
        name: x.name, tag: x.tag || '', sub: x.sub, stopText: x.stopText || r.sim.stop_reason, ts, amb, tmin, tChg: x.tChg, limPct: Math.max(0, Math.min(100, (x.tChg - tmin) / 15 * 100)),
        events: r.sim.events.filter(e => e.event === 'CHARGE_BLOCKED_TEMPERATURE').map(e => e.t_s / 60),
        cells: r.layout.cells, thermistors: r.layout.thermistors, bbox: r.layout.bbox_mm, dia: r.layout.cell_diameter_mm,
        cellH: x.cellH || 70, peak: r.sim.summary.t_cell_peak_c, stop: r.sim.stop_time_s / 60,
        mass: r.kpi.mass_total_kg || r.sizing.mass_pack_kg.value, plate: r.design.cooling === 'sealed_plate',
        blockedShort: payload.e2w ? 'regen blocked' : 'charge blocked', side, blockedFlash: payload.e2w ? 'REGEN BLOCKED' : 'CHARGE BLOCKED',
      };
    };
    const A = prep(payload.reference, 'A'), B = prep(payload.current, 'B');  // A = reference (left), B = current (right)
    const GAP = 210;
    this.buildModule(A, -(A.bbox.length / 2 + GAP / 2), 'A');
    this.buildModule(B, B.bbox.length / 2 + GAP / 2, 'B');
    this.mods = [A, B];
    this.q('.v3-hud[data-side="A"]').innerHTML = hudHTML(A);
    this.q('.v3-hud[data-side="B"]').innerHTML = hudHTML(B);
    this.q('.v3-hud[data-side="B"]').classList.add('cur');
    const lg = legendHTML(A, B); this.q('.lg-bar').innerHTML = lg.bar; this.q('.lg-ticks').innerHTML = lg.ticks;
    this.tmax = Math.max(A.stop, B.stop); this.q('.v3-scrub').max = this.tmax;
    this.markers = buildMarkers([A, B], payload.e2w);
    this.capWin = Math.max(this.tmax / 14, 1);
    this.q('.v3-mks').innerHTML = this.markers.map((mk, k) =>
      `<button type="button" class="mk ${mk.kind}" data-k="${k}" style="left:${(mk.t / this.tmax * 100).toFixed(3)}%" title="${esc(mk.text)}" aria-label="${esc(mk.text)}"></button>`).join('');
    this.q('.v3-mks').querySelectorAll('.mk').forEach(b => b.onclick = () => this.seek(this.markers[+b.dataset.k].t + 0.01));
    this.drawStrip();
    this.hours = this.tmax > 180;
    this.span = (A.bbox.length + B.bbox.length + GAP) / 842;
    this.ctl.target.set(0, 105, 60);
    this.resize();
    const first = !this.started; this.started = true;
    if (this.reduced) { this.t = this.tmax; this.setPlaying(false); this.cam.position.copy(this.P1); this.intro = 1; this.explode = 0; }
    else {
      this.t = 0;
      if (first) { this.intro = 0; this.cam.position.copy(this.P0); this.explode = 1; } else { this.explode = +this.q('.v3-ex').value; }
      this.applyExplode();
      this.autoplayAt = first ? 2.8 : 0.3; this.clockAtShow = this.clock;
      this.setPlaying(false);
    }
  }

  seek(tMin, play = false) { if (this.intro < 1) this.q('.v3-ex').value = 0; this.intro = 1; this.cam.position.copy(this.P1); this.explode = +this.q('.v3-ex').value; this.applyExplode(); this.autoplayAt = null; this.t = Math.min(tMin, this.tmax || 0); this.setPlaying(play); }

  resize() {
    const r = this.stage.getBoundingClientRect(); if (r.width < 10 || r.height < 10) return;
    this.renderer.setSize(r.width, r.height); this.labels.setSize(r.width, r.height);
    this.cam.aspect = r.width / r.height; this.cam.updateProjectionMatrix();
    this.fit();
    if (this.intro >= 1 && !this.userMoved) this.cam.position.copy(this.P1);
    this.drawStrip();
  }

  // Overlay boxes (cards, control bar) in stage pixels.
  overlayRects() {
    const sr = this.stage.getBoundingClientRect();
    return [...this.root.querySelectorAll('.v3-hud, .v3-bar, .v3-delta, .v3-legend')].filter(e => e.offsetParent !== null).map(e => {
      const r = e.getBoundingClientRect(); return { x0: r.left - sr.left, y0: r.top - sr.top, x1: r.right - sr.left, y1: r.bottom - sr.top, cls: e.className };
    });
  }
  // Screen points of every cell (top rim and bottom front), for the overlap check and camera fit.
  cellScreenPoints(camPos) {
    const sr = this.stage.getBoundingClientRect(), cam = this.cam, saved = cam.position.clone();
    if (camPos) { cam.position.copy(camPos); cam.lookAt(this.ctl.target); cam.updateMatrixWorld(); }
    const pts = [], v = new THREE.Vector3();
    for (const m of this.mods) {
      m.root.updateMatrixWorld();
      for (const c of m.cells) {
        const r = c.geometry.parameters.radiusTop, h = c.geometry.parameters.height / 2;
        for (const [dx, dy, dz] of [[0, h, 0], [r, h, 0], [-r, h, 0], [0, h, r], [0, h, -r], [0, -h, r]]) {
          v.set(dx, dy, dz).applyMatrix4(c.matrixWorld).project(cam);
          pts.push([(v.x + 1) / 2 * sr.width, (1 - v.y) / 2 * sr.height]);
        }
      }
    }
    if (camPos) { cam.position.copy(saved); cam.lookAt(this.ctl.target); cam.updateMatrixWorld(); }
    return pts;
  }
  hiddenCells(camPos) {
    const rects = this.overlayRects(), sr = this.stage.getBoundingClientRect();
    return this.cellScreenPoints(camPos).filter(([x, y]) => x < 0 || y < 0 || x > sr.width || y > sr.height ||
      rects.some(r => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1)).length;
  }
  // Default camera: the closest view (same direction) where no cell is under a card, the bar or off screen.
  fit() {
    const base = Math.max(1, 1.6 / this.cam.aspect) * (this.span || 1);
    let k = base;
    if (this.mods.length) for (let i = 0; i < 40 && this.hiddenCells(new THREE.Vector3(0, 480 * k, 840 * k)) > 0; i++) k *= 1.05;
    this.P1 = new THREE.Vector3(0, 480 * k, 840 * k); this.P0 = new THREE.Vector3(0, 1500 * k, 1900 * k);
  }

  // Drive-cycle strip under the scrubber. The engine's cycle is current-based (no vehicle speed), so the bars show
  // pack current (up = discharge, down = regen/charge), coloured by the current design's cell temperature; the thin band
  // under them is the reference design's temperature on the same scale.
  drawStrip() {
    const cv = this.q('.v3-strip'); if (!cv || !this.mods.length) return;
    const w = cv.clientWidth, h = cv.clientHeight; if (w < 10) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2); cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
    const [A, B] = this.mods, band = 5, top = h - band - 2, mid = top * 0.62;
    const imax = Math.max(1e-6, ...B.ts.map(p => Math.abs(p[3])));
    const X = t => t / this.tmax * w, c = this.tmpC;
    for (let k = 1; k < B.ts.length; k++) {
      const a = B.ts[k - 1], b = B.ts[k], x0 = X(a[0]), x1 = Math.max(x0 + 0.6, X(b[0]));
      ctx.fillStyle = '#' + rampColor((a[1] - B.tmin) / 15, c).getHexString();
      const hh = a[3] / imax * (a[3] >= 0 ? mid - 1 : top - mid - 1);
      ctx.fillRect(x0, a[3] >= 0 ? mid - hh : mid, x1 - x0, Math.max(0.8, Math.abs(hh)));
    }
    for (let k = 1; k < A.ts.length; k++) {
      const a = A.ts[k - 1], b = A.ts[k];
      ctx.fillStyle = '#' + rampColor((a[1] - A.tmin) / 15, c).getHexString();
      ctx.fillRect(X(a[0]), h - band, Math.max(0.6, X(b[0]) - X(a[0])), band);
    }
    ctx.fillStyle = '#ffffff30'; ctx.fillRect(0, mid, w, 1);
  }

  // Caption for markers the playhead passed within the last capWin minutes of run time; otherwise the next one.
  caption(tt) {
    const now = this.markers.filter(m => m.t <= tt + 1e-9 && tt - m.t < this.capWin);
    if (now.length) return { text: now.map(m => `${this.fmtT(m.t)} · ${m.text}`).join('  |  '), on: true, kind: now[now.length - 1].kind };
    const next = this.markers.find(m => m.t > tt);
    return next ? { text: `Next: ${next.text} at ${this.fmtT(next.t)}`, on: false } : { text: '', on: false };
  }
  fmtT(t) { return this.hours ? `${(t / 60).toFixed(1)} h` : `${Math.round(t)} min`; }

  applyExplode() {
    for (const m of this.mods) { m.parts.plate.position.y = -50 * this.explode; m.parts.bus.position.y = 40 * this.explode; m.parts.lid.position.y = 90 * this.explode; m.parts.lid.visible = this.explode < 0.95; }
    this.q('.v3-ex').value = this.explode;
  }

  sample(m, tm) {
    const ts = m.ts; if (tm <= ts[0][0]) return ts[0];
    let lo = 0, hi = ts.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ts[mid][0] < tm) lo = mid; else hi = mid; }
    const a = ts[lo], b = ts[hi], f = Math.max(0, Math.min(1, (tm - a[0]) / ((b[0] - a[0]) || 1)));
    return a.map((v, i) => v + (b[i] - v) * f);
  }

  frame(now) {
    const dt = Math.min(0.05, (now - this.last) / 1000 || 0); this.last = now; this.clock += dt;
    if (!this.mods.length || !this.visible || document.hidden) return;
    if (this.intro < 1) {
      this.intro = Math.min(1, this.intro + dt / 2.6); const e = 1 - Math.pow(1 - this.intro, 3);
      this.cam.position.lerpVectors(this.P0, this.P1, e); this.explode = 1 - e; this.applyExplode();
    }
    if (this.autoplayAt != null && this.clock - this.clockAtShow >= this.autoplayAt) { this.autoplayAt = null; this.setPlaying(true); }
    if (this.playing) { this.t += dt * this.speed * this.tmax / PLAY_SECONDS; if (this.t >= this.tmax) { this.t = this.tmax; this.setPlaying(false); } }
    this.q('.v3-scrub').value = this.t;
    const tt = this.t;
    this.q('.v3-clock').textContent = this.hours ? `${Math.floor(tt / 60)} h ${String(Math.floor(tt % 60)).padStart(2, '0')}` : `${Math.floor(tt)}:${String(Math.floor((tt % 1) * 60)).padStart(2, '0')}`;
    const temps = {};
    for (const m of this.mods) {
      const tm = Math.min(tt, m.stop), s = this.sample(m, tm);
      const tl = Math.round(s[1] * 10) / 10;  // the value shown on the card; badge, marker and headline all use it
      temps[m.side] = tl;
      const den = m.peak - m.amb, frac = Math.abs(den) < 0.05 ? 1 : (tl - m.amb) / den;
      let hot = null, hotT = -1e9;
      for (const c of m.cells) {
        const t = m.amb + (c.userData.tEnd - m.amb) * frac; c.userData.t = t;
        rampColor((t - m.tmin) / 15, this.tmpC); c.material.color.copy(this.tmpC);
        // glow stays in the legend colour: brighter, never whiter
        c.material.emissive.copy(this.tmpC); c.material.emissiveIntensity = EMISSIVE;
        if (t > hotT) { hotT = t; hot = c; }
      }
      const pulse = this.playing ? 0.55 + 0.45 * Math.sin(this.clock * 4) : 0.55;  // frozen when paused or seeked
      if (hotT > m.tChg && this.playing) hot.material.emissiveIntensity = EMISSIVE + 0.2 * pulse;  // pulse only while playing (paused frames are deterministic)
      m.ths.forEach(o => { o.material.emissiveIntensity = 0.4 + 1.2 * pulse; o.scale.setScalar(1 + 0.25 * pulse); });
      const qh = Math.max(0, Math.min(1, (tl - m.amb) / 8));
      m.pts.material.opacity = 0.12 + 0.6 * qh;
      for (let k = 0; k < m.seeds.length; k++) {
        const sd = m.seeds[k]; if (this.playing) sd[2] = (sd[2] + dt * (m.plate ? 0.5 : 0.12)) % 1;
        m.pp[k * 3] = sd[0]; m.pp[k * 3 + 1] = m.plate ? (2 - sd[2] * 45 - this.explode * 60 * sd[2]) : (m.CH + 6 + sd[2] * 70); m.pp[k * 3 + 2] = sd[1];
      }
      m.pts.geometry.attributes.position.needsUpdate = true;
      let nb = 0; while (nb < m.events.length && m.events[nb] <= tm) nb++;
      // flash while the playhead is within a short window after a logged event (a function of run time only)
      m.flash.classList.toggle('on', !!nb && tm < m.stop && tm - m.events[nb - 1] < Math.max(1.2, this.tmax / 90));
      const h = this.q(`.v3-hud[data-side="${m.side}"]`);
      const tEl = h.querySelector('.t'); tEl.textContent = `${tl.toFixed(1)} °C`; tEl.style.color = '#' + rampColor((tl - m.tmin) / 15, this.tmpC).getHexString();
      h.querySelector('.socv').textContent = `${s[2].toFixed(0)} %`;
      h.querySelector('.blk').textContent = nb;
      const st = h.querySelector('.st');
      st.textContent = tt >= m.stop ? `Run done at ${this.hours ? (m.stop / 60).toFixed(1) + ' h' : m.stop.toFixed(0) + ' min'}` : (tl > m.tChg ? `Above ${m.tChg} °C charge limit` : 'Inside all limits');
      st.className = 'st ' + (tl > m.tChg ? 'bad' : 'ok');
      this.q(`.lg-bar i[data-side="${m.side}"]`).style.left = `${Math.max(0, Math.min(100, (tl - m.tmin) / 15 * 100))}%`;
      // pinned label on the hottest cell, same value as hovering that cell
      m.hotObj.position.set(hot.position.x, hot.position.y + m.CH / 2 + 18, hot.position.z);
      m.hotEl.innerHTML = `Hotspot <b>${hotT.toFixed(1)} °C</b> · group ${hot.userData.i + 1}, cell ${hot.userData.j + 1}`;
      m.hotEl.dataset.t = hotT.toFixed(1); m.hotEl.dataset.cell = `${hot.userData.i},${hot.userData.j}`;
      m.hotEl.classList.toggle('bad', hotT > m.tChg);
    }
    // headline from the two displayed (rounded) card values, so it always matches them
    const dTenths = Math.round(temps.A * 10) - Math.round(temps.B * 10), del = this.q('.v3-delta b');
    del.textContent = dTenths === 0 ? 'same temperature' : `${(Math.abs(dTenths) / 10).toFixed(1)} K ${dTenths > 0 ? 'cooler' : 'hotter'}`;
    del.className = dTenths < 0 ? 'hot' : '';
    this.shown = { A: temps.A, B: temps.B, delta: del.textContent, t: tt };
    const cap = this.caption(tt), capEl = this.q('.v3-cap');
    if (capEl.textContent !== cap.text) { capEl.textContent = cap.text; capEl.title = cap.text; }
    capEl.className = 'v3-cap' + (cap.on ? ' on ' + cap.kind : '');
    this.q('.v3-ph').style.left = `${(tt / this.tmax * 100).toFixed(3)}%`;
    this.q('.v3-mks').querySelectorAll('.mk').forEach(b => b.classList.toggle('past', this.markers[+b.dataset.k].t <= tt));
    if (this.onTime && tt !== this.lastT) { this.lastT = tt; try { this.onTime(tt); } catch (e) { /* caller error must not stop playback */ } }
    this.ctl.update();
    this.renderer.render(this.scene, this.cam); this.labels.render(this.scene, this.cam);
  }
}

let viewer = null;
window.VT3D = {
  supported() { try { const c = document.createElement('canvas'); return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl'))); } catch (e) { return false; } },
  show(el, payload) {
    if (!viewer) viewer = new Viewer(el);
    viewer.show(payload);
    return viewer;
  },
  seek(t, play) { if (viewer) viewer.seek(t, play); },
  get viewer() { return viewer; },
};
