/* VoltTwin 3D ride playback. Source for ui/vt3d.bundle.js (build: scripts/build_3d.sh).
 * Draws 2 or 3 packs side by side from live engine results and plays the run back so cell colours follow
 * temperature. Cell colours scale each cell's end-of-run 2D-screen temperature along the lumped temperature
 * curve: illustrative, not CFD. Heat-flow and current-flow particles are illustrative too; their intensity
 * follows engine outputs (h*A*dT heat removal, pack current). Works offline: three.js is bundled in. */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Same stops as the CSS legend gradient (styles.css .ramp). CSS interpolates in sRGB, so we do too.
export const RAMP_STOPS = [[0, '#2b6cb0'], [0.3, '#14b8a6'], [0.55, '#eab308'], [0.75, '#f97316'], [1, '#ef4444']];
const RAMP = RAMP_STOPS.map(([u, h]) => [u, [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)]);
const EMISSIVE = 0.62;  // share of each cell's colour that does not depend on lighting (tuned so lit faces match the legend)
const PLAY_SECONDS = 22.5;  // a whole run plays in 22.5 s at 1x, 45 s at the default 1/2x
const SIDES = ['A', 'B', 'C', 'D'];

// legend colour for u in 0..1, set as sRGB (three converts to linear internally; output is sRGB again)
function rampColor(u, out) {
  u = Math.max(0, Math.min(1, u));
  let k = 1; while (k < RAMP.length - 1 && u > RAMP[k][0]) k++;
  const a = RAMP[k - 1], b = RAMP[k], f = (u - a[0]) / (b[0] - a[0]);
  return out.setRGB(...a[1].map((v, i) => v + (b[1][i] - v) * f), THREE.SRGBColorSpace);
}
function rampCss(u) { const c = rampColor(u, new THREE.Color()); return '#' + c.getHexString(); }

const HTML = `
<div class="v3-stage"></div>
<div class="v3-tip"></div>
<div class="v3-huds"></div>
<div class="v3-mid">
  <div class="v3-delta"><b>–</b><span>current vs reference, right now</span></div>
  <div class="v3-legend" aria-label="Temperature colour scale"><div class="lg-bar"></div><div class="lg-ticks"></div></div>
</div>
<div class="v3-wipe" hidden><i></i><span class="wl"></span><span class="wr"></span></div>
<div class="v3-tools" hidden>
  <div class="tg"><b>View</b><button type="button" data-view="default">Default</button><button type="button" data-view="top">Top</button><button type="button" data-view="side">Side</button><button type="button" data-view="hotspot">Hotspot</button></div>
  <label class="tr">Cutaway <input class="v3-cut" type="range" min="0" max="1" step="0.01" value="0" aria-label="Cutaway"></label>
  <div class="tg"><label><input type="checkbox" data-opt="labels" checked> Exploded labels</label><label><input type="checkbox" data-opt="sensors"> Sensor tags</label>
  <label><input type="checkbox" data-opt="flow" checked> Current flow</label><label><input type="checkbox" data-opt="heat" checked> Heat flow</label>
  <label><input type="checkbox" data-opt="bloom" checked> Glow above limit</label><label class="wipeopt"><input type="checkbox" data-opt="wipe"> Wipe compare</label></div>
  <p class="tn">Heat-flow and current-flow particles are illustrative: their intensity follows the engine's heat removal (h·A·ΔT) and pack current.</p>
</div>
<div class="v3-bar">
  <div class="v3-ctl">
    <button class="v3-play" type="button">▶ Play</button>
    <span class="v3-clock">0:00</span>
    <span class="v3-sp"><button type="button" data-sp="0.5" class="on">½×</button><button type="button" data-sp="1">1×</button><button type="button" data-sp="3">3×</button></span>
    <label>Exploded <input class="v3-ex" type="range" min="0" max="1" step="0.01" value="0"></label>
    <label><input class="v3-spin" type="checkbox"> Rotate</label>
    <button class="v3-tbtn" type="button" aria-expanded="false" title="Views, cutaway, overlays">Tools ▾</button>
    <button class="v3-full" type="button" title="Full screen">⛶</button>
  </div>
  <div class="v3-tl">
    <div class="v3-mks"></div>
    <input class="v3-scrub" type="range" min="0" step="0.01" value="0" aria-label="Run time">
    <div class="v3-stripw"><canvas class="v3-strip" aria-label="Drive cycle: pack current coloured by cell temperature"></canvas><i class="v3-ph"></i></div>
  </div>
  <p class="v3-cap" aria-live="polite"></p>
</div>`;

function hudHTML(m, role) {
  return `<div class="role">${esc(role)}</div>
  <h4>${esc(m.name)} <span class="tag">${esc(m.tag)}</span><small>${esc(m.sub)}</small></h4><div class="t">–</div>
  <div class="row"><span>SOC <b class="socv">–</b></span><span>${m.blockedShort} <b class="blk">0</b></span><span>${m.mass.toFixed(1)} kg</span></div>
  <div class="row hq"><span>heat out <b class="qv">–</b></span><span>current <b class="iv">–</b></span></div>
  <span class="st ok">✓ Inside all limits</span>`;
}

// One colour scale for all packs: ticks every 5 K, the charge limit(s) marked, one marker per pack.
function legendHTML(mods) {
  const tmin = mods[0].tmin, pct = t => Math.max(0, Math.min(100, (t - tmin) / 15 * 100));
  const lims = [...new Set(mods.map(m => m.tChg))];
  return {
    bar: lims.map(l => `<u style="left:${pct(l)}%"></u>`).join('') +
      mods.map(m => `<i data-side="${m.side}" title="${esc(m.name)}"><em>${esc(m.tag)}</em></i>`).join(''),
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
      if (k === 1 && a[1] >= thr) { out.push({ t: 0, kind: 'cross', side: m.side, text: `${m.name} starts above the ${m.tChg} °C charge limit` }); break; }
      if (a[1] < thr && b[1] >= thr) {
        out.push({ t: a[0] + (thr - a[1]) / (b[1] - a[1]) * (b[0] - a[0]), kind: 'cross', side: m.side,
          text: `${m.name} goes above the ${m.tChg} °C charge limit` }); break;
      }
    }
    if (m.events.length) out.push({ t: m.events[0], kind: 'block', side: m.side,
      text: `BMS blocks ${e2w ? 'regen' : 'charging'} on ${m.name} (${m.events.length}× in this run)` });
    out.push({ t: m.stop, kind: 'end', side: m.side, text: `${m.name} run ends: ${m.stopText}` });
  }
  return out.sort((a, b) => a.t - b.t);
}

function glowTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d'), gr = g.createRadialGradient(32, 32, 4, 32, 32, 32);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.45, 'rgba(255,255,255,0.45)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

class Viewer {
  constructor(root, opts = {}) {
    this.root = root; root.classList.add('vt3d'); root.innerHTML = HTML;
    this.opts = opts;
    const q = s => root.querySelector(s); this.q = q;
    this.stage = q('.v3-stage');
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });  // canvas stays readable for screenshots and colour checks
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.NoToneMapping;  // keep cell colours equal to the legend ramp
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.localClippingEnabled = true;
    this.stage.appendChild(this.renderer.domElement);
    this.labels = new CSS2DRenderer(); this.labels.domElement.className = 'v3-labels'; this.stage.appendChild(this.labels.domElement);
    const scene = this.scene = new THREE.Scene();
    scene.background = new THREE.Color(0x07111d); scene.fog = new THREE.Fog(0x07111d, 1600, 9000);
    this.cam = new THREE.PerspectiveCamera(34, 2, 1, 12000);
    this.ctl = new OrbitControls(this.cam, this.labels.domElement);
    Object.assign(this.ctl, { enableDamping: true, maxPolarAngle: Math.PI * 0.49, minDistance: 200, maxDistance: 8000, autoRotateSpeed: 0.6 });
    scene.add(new THREE.HemisphereLight(0xffffff, 0x3a4250, 1.0));  // neutral (untinted) light keeps cell hues true
    const key = new THREE.DirectionalLight(0xffffff, 1.7); key.position.set(300, 600, 400); scene.add(key);
    const rim = new THREE.DirectionalLight(0xffffff, 0.6); rim.position.set(-500, 200, -400); scene.add(rim);
    const grid = new THREE.GridHelper(6000, 120, 0x1d3550, 0x10233a); grid.position.y = -32; scene.add(grid);
    this.clip = new THREE.Plane(new THREE.Vector3(0, 0, -1), 1e5);  // cutaway: keeps z <= constant
    const cp = [this.clip];
    this.mats = {
      cap: new THREE.MeshStandardMaterial({ color: 0xcfd6dd, metalness: 0.9, roughness: 0.3, clippingPlanes: cp }),
      alu: new THREE.MeshStandardMaterial({ color: 0xaab6c2, metalness: 0.85, roughness: 0.3 }),
      nickel: new THREE.MeshStandardMaterial({ color: 0xd08a4e, metalness: 0.6, roughness: 0.4, clippingPlanes: cp }),
      floor: new THREE.MeshStandardMaterial({ color: 0x2a3644, roughness: 0.8 }),
      pcb: new THREE.MeshStandardMaterial({ color: 0x166534, roughness: 0.6 }),
      chip: new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.5 }),
    };
    this.glowTex = glowTexture();
    this.mods = []; this.t = 0; this.playing = false; this.speed = 0.5; this.markers = []; this.onTime = null;
    this.explode = 0; this.intro = 1; this.cut = 0; this.wipe = 0.5; this.pair = [0, 1];
    this.opt = { labels: true, sensors: false, flow: true, heat: true, bloom: true, wipe: false };
    this.visible = true; this.clock = 0; this.tmpC = new THREE.Color();
    this.reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.P1 = new THREE.Vector3(0, 560, 980); this.P0 = new THREE.Vector3(0, 1500, 1900);
    this.ctl.addEventListener('start', () => { this.userMoved = true; this.tween = null; });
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
    this.root.querySelectorAll('[data-sp]').forEach(b => b.onclick = () => this.setSpeed(+b.dataset.sp));
    q('.v3-ex').oninput = e => { this.explode = +e.target.value; this.applyExplode(); };
    q('.v3-spin').onchange = e => { this.ctl.autoRotate = e.target.checked; };
    q('.v3-full').onclick = () => {
      try { if (document.fullscreenElement) document.exitFullscreen(); else (this.opts.fullscreenEl || this.root).requestFullscreen(); } catch (e) { /* not allowed */ }
    };
    q('.v3-tbtn').onclick = () => { const p = q('.v3-tools'); p.hidden = !p.hidden; q('.v3-tbtn').setAttribute('aria-expanded', String(!p.hidden)); };
    this.root.querySelectorAll('[data-view]').forEach(b => b.onclick = () => this.view(b.dataset.view));
    q('.v3-cut').oninput = e => this.setCut(+e.target.value);
    this.root.querySelectorAll('[data-opt]').forEach(c => c.onchange = () => this.setOpt(c.dataset.opt, c.checked));
    // wipe handle drag
    const wipe = q('.v3-wipe');
    const drag = e => {
      const r = this.stage.getBoundingClientRect(), b = this.wipeBounds();
      if (!b) return;
      this.wipe = Math.max(0, Math.min(1, (e.clientX - r.left - b.x0) / (b.x1 - b.x0)));
    };
    wipe.addEventListener('pointerdown', e => { try { wipe.setPointerCapture(e.pointerId); } catch (x) { /* synthetic event */ } this.wiping = true; drag(e); });
    wipe.addEventListener('pointermove', e => { if (this.wiping) drag(e); });
    wipe.addEventListener('pointerup', () => { this.wiping = false; });
    const ray = new THREE.Raycaster(), mouse = new THREE.Vector2(), tip = q('.v3-tip');
    this.labels.domElement.addEventListener('pointermove', e => {
      const r = this.renderer.domElement.getBoundingClientRect();
      mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(mouse, this.cam);
      const hit = ray.intersectObjects(this.mods.filter(m => m.root.visible).flatMap(m => m.cells), false)[0];
      if (!hit) { tip.style.display = 'none'; return; }
      const u = hit.object.userData;
      tip.style.display = 'block'; tip.style.left = (e.clientX - r.left + 14) + 'px'; tip.style.top = (e.clientY - r.top + 10) + 'px';
      tip.innerHTML = `<b>${esc(u.name)}</b> · series group ${u.i + 1}, cell ${u.j + 1}<br>${u.shownT.toFixed(1)} °C`;
    });
    this.labels.domElement.addEventListener('pointerleave', () => { tip.style.display = 'none'; });
  }

  setSpeed(sp) { this.speed = sp; this.root.querySelectorAll('[data-sp]').forEach(x => x.classList.toggle('on', +x.dataset.sp === sp)); }
  setPlaying(p) { this.playing = p; this.q('.v3-play').textContent = p ? '❚❚ Pause' : (this.t >= this.tmax ? '↺ Replay' : '▶ Play'); }
  replay() { this.autoplayAt = null; this.t = 0; this.setPlaying(true); }

  setOpt(k, v) {
    this.opt[k] = v; const c = this.root.querySelector(`[data-opt="${k}"]`); if (c) c.checked = v;
    if (k === 'wipe') this.applyWipe();
  }
  setCut(v) {
    this.cut = v; this.q('.v3-cut').value = v;
    // plane keeps z <= constant; at 0 nothing is cut, at 1 the front 70 % of the pack depth is cut away
    const W = Math.max(1, ...this.mods.map(m => m.W || 1));
    this.clip.constant = v <= 0 ? 1e5 : W / 2 + 8 - v * (W * 0.7 + 8);
  }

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

  buildModule(m, offsetX) {
    const L = m.bbox.length, W = m.bbox.width, ox = -L / 2, oz = -W / 2, CH = m.cellH, dia = m.dia;
    const root = new THREE.Group(); root.position.x = offsetX; this.scene.add(root);
    const parts = { plate: new THREE.Group(), cells: new THREE.Group(), bus: new THREE.Group(), lid: new THREE.Group(), bms: new THREE.Group() };
    Object.values(parts).forEach(g => root.add(g));
    if (m.plate) {
      const plate = new THREE.Mesh(new THREE.BoxGeometry(L + 12, 8, W + 12), this.mats.alu); plate.position.y = -4; parts.plate.add(plate);
      for (let k = 0; k < 14; k++) { const fin = new THREE.Mesh(new THREE.BoxGeometry(L + 12, 14, 2.5), this.mats.alu); fin.position.set(0, -15, oz - 6 + (k + 0.5) * (W + 12) / 14); parts.plate.add(fin); }
    } else {
      const floor = new THREE.Mesh(new THREE.BoxGeometry(L + 12, 3, W + 12), this.mats.floor); floor.position.y = -1.5; parts.plate.add(floor);
    }
    const cp = [this.clip];
    const cellGeo = new THREE.CylinderGeometry(dia / 2 - 0.5, dia / 2 - 0.5, CH, 24);
    const capGeo = new THREE.CylinderGeometry(dia / 2 - 3, dia / 2 - 3, 1.5, 16);
    const glowGeo = new THREE.PlaneGeometry(dia * 2.1, dia * 2.1);
    const cells = [], pos = {}, glows = [];
    for (const c of m.cells) {
      const mesh = new THREE.Mesh(cellGeo, new THREE.MeshStandardMaterial({ roughness: 0.6, metalness: 0, clippingPlanes: cp }));
      mesh.position.set(ox + c.x, 1.5 + CH / 2, oz + c.y);
      const cap = new THREE.Mesh(capGeo, this.mats.cap); cap.position.y = CH / 2 + 0.75; mesh.add(cap);
      mesh.userData = { i: c.i, j: c.j, tEnd: c.t_c, t: m.amb, shownT: m.amb, name: m.name };
      parts.cells.add(mesh); cells.push(mesh); pos[c.i + ',' + c.j] = [ox + c.x, oz + c.y];
      // glow above the charge limit: a soft disc on the floor around the cell, in the cell's legend colour (never white)
      const g = new THREE.Mesh(glowGeo, new THREE.MeshBasicMaterial({ map: this.glowTex, transparent: true, opacity: 0, depthWrite: false,
        blending: THREE.AdditiveBlending, clippingPlanes: cp }));
      g.rotation.x = -Math.PI / 2; g.position.set(ox + c.x, 0.6, oz + c.y); g.visible = false; parts.cells.add(g); glows.push(g);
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
    // series current path for the busbar flow particles: along each group, then across to the next
    const path = [];
    for (let i = 0; i < S; i++) {
      const js = i % 2 ? [...Array(P).keys()].reverse() : [...Array(P).keys()];
      js.forEach(j => { const p = pos[i + ',' + j]; if (p) path.push(new THREE.Vector3(p[0], yb + 1.4, p[1])); });
    }
    const curve = path.length > 1 ? new THREE.CatmullRomCurve3(path, false, 'catmullrom', 0.1) : null;
    const NF = 70, fp = new Float32Array(NF * 3), fu = [...Array(NF).keys()].map(k => k / NF);
    const fg = new THREE.BufferGeometry(); fg.setAttribute('position', new THREE.BufferAttribute(fp, 3));
    const flow = new THREE.Points(fg, new THREE.PointsMaterial({ color: 0xfbbf24, size: 4.2, transparent: true, opacity: 0.9, depthWrite: false }));
    parts.bus.add(flow);
    const ths = m.thermistors.map((t, k) => {
      const p = pos[t.i + ',' + t.j]; if (!p) return null;
      const s = new THREE.Mesh(new THREE.SphereGeometry(3.4, 16, 12), new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 0.8 }));
      s.position.set(p[0], yb + 3, p[1]); parts.bus.add(s);
      const d = document.createElement('div'); d.className = 'v3-sensor';
      const o = new CSS2DObject(d); o.position.set(p[0], yb + 14, p[1]); o.visible = false; parts.bus.add(o);
      s.userData = { tEnd: t.t_c, k, el: d, obj: o, i: t.i, j: t.j, t: t.t_c }; return s;
    }).filter(Boolean);
    const lineGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
    const sensLine = new THREE.Line(lineGeo, new THREE.LineDashedMaterial({ color: 0x38bdf8, dashSize: 6, gapSize: 4 }));
    sensLine.visible = false; root.add(sensLine);
    // BMS board on the short side (explodes outward)
    const pcb = new THREE.Mesh(new THREE.BoxGeometry(4, CH * 0.7, W * 0.6), this.mats.pcb); pcb.position.set(L / 2 + 10, CH * 0.45, 0); parts.bms.add(pcb);
    for (let k = 0; k < 4; k++) { const ch = new THREE.Mesh(new THREE.BoxGeometry(3, 8, 12), this.mats.chip); ch.position.set(L / 2 + 13, CH * 0.3 + k * 9, -W * 0.15 + (k % 2) * 20); parts.bms.add(ch); }
    const H = CH + 16;
    const shell = new THREE.Mesh(new THREE.BoxGeometry(L + 12, H - 4, W + 12), new THREE.MeshStandardMaterial({ color: 0x4d9be0, transparent: true, opacity: 0.07, depthWrite: false, side: THREE.DoubleSide }));
    shell.position.y = (H - 4) / 2; parts.lid.add(shell);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(shell.geometry), new THREE.LineBasicMaterial({ color: m.current ? 0x14b8a6 : 0x64748b, transparent: true, opacity: 0.8 }));
    edges.position.copy(shell.position); parts.lid.add(edges);
    // heat-flow particles: plate = heat pulled down into the plate; open air = airflow streamlines across; passive = rising plume
    const NP = 140, pp = new Float32Array(NP * 3), seeds = [];
    for (let k = 0; k < NP; k++) seeds.push([ox + Math.random() * L, oz + Math.random() * W, Math.random(), Math.random()]);
    const pg = new THREE.BufferGeometry(); pg.setAttribute('position', new THREE.BufferAttribute(pp, 3));
    const pts = new THREE.Points(pg, new THREE.PointsMaterial({ color: m.plate ? 0x5eead4 : m.open ? 0x93c5fd : 0xfb923c, size: 3.2, transparent: true, opacity: 0, depthWrite: false }));
    root.add(pts);
    const mk = (cls, html, x, y, z, parent = root) => { const d = document.createElement('div'); d.className = cls; d.innerHTML = html; const o = new CSS2DObject(d); o.position.set(x, y, z); parent.add(o); return [d, o]; };
    const [flash] = mk('v3-flash', `${esc(m.blockedFlash)} · above ${m.tChg} °C`, 0, H + 75, 0);
    const [hotEl, hotObj] = mk('v3-hot', '', 0, 0, 0);
    // exploded-view part labels (shown when exploded)
    const ex = [
      mk('v3-part', `Cells · ${m.cells.length} × ${esc(m.cellName)}`, -L / 2 - 6, CH * 0.5, W / 2 + 6, parts.cells)[0],
      mk('v3-part', 'Busbars · nickel strip', -L / 2 + 20, yb + 6, -W / 2, parts.bus)[0],
      mk('v3-part', m.plate ? 'Aluminium plate + fins' : 'Floor', 0, -20, W / 2 + 6, parts.plate)[0],
      mk('v3-part', 'BMS board', L / 2 + 12, CH * 0.9, 0, parts.bms)[0],
      mk('v3-part', m.open ? 'Open housing · fan air' : 'Sealed enclosure (IPX7)', 0, H + 4, -W / 2 - 6, parts.lid)[0],
    ];
    ex.forEach(e => { e.style.opacity = 0; });
    return Object.assign(m, { root, parts, cells, glows, ths, sensLine, pts, pp, seeds, flash, hotEl, hotObj, exLabels: ex,
      curve, flow, fp, fu, CH, L, W, lastFlash: -99 });
  }

  // payload: { e2w, ambient, packs: [{run, name, tag, sub, stopText, cellH, tChg, role}], pair: [refIdx, curIdx] }
  // (also accepts the 2-pack form { reference, current }).
  show(payload) {
    this.clear();
    this.payload = payload; this.shownAt = performance.now();
    const packs = payload.packs || [{ ...payload.reference, role: 'Reference' }, { ...payload.current, role: 'Current' }];
    const pair = payload.pair || [0, packs.length - 1];
    const prep = (x, idx) => {
      const r = x.run, s = r.sim.series, n = s.t_s.length, step = Math.max(1, Math.ceil(n / 400)), ts = [];
      const qr = (r.derived && r.derived.q_removed_w) || s.t_s.map(() => 0);
      let kPeak = 0; for (let k = 1; k < n; k++) if (s.t_cell_c[k] > s.t_cell_c[kPeak]) kPeak = k;
      const idxs = new Set([n - 1, kPeak]); for (let k = 0; k < n; k += step) idxs.add(k);
      [...idxs].sort((a, b) => a - b).forEach(k => ts.push([s.t_s[k] / 60, s.t_cell_c[k], s.soc[k] * 100, s.i_pack_a[k], qr[k]]));
      const amb = payload.ambient ?? r.preset.ambient_c, tmin = Math.min(35, Math.floor(amb));
      return {
        name: x.name, tag: x.tag || '', sub: x.sub, role: x.role || '', current: idx === pair[1],
        stopText: x.stopText || r.sim.stop_reason, ts, amb, tmin, tChg: x.tChg, side: SIDES[idx], shownT: amb,
        events: r.sim.events.filter(e => e.event === 'CHARGE_BLOCKED_TEMPERATURE').map(e => e.t_s / 60),
        cells: r.layout.cells, thermistors: r.layout.thermistors, bbox: r.layout.bbox_mm, dia: r.layout.cell_diameter_mm,
        cellH: x.cellH || 70, cellName: r.design.cell, peak: r.sim.summary.t_cell_peak_c, stop: r.sim.stop_time_s / 60,
        mass: r.kpi.mass_total_kg || r.sizing.mass_pack_kg.value, plate: r.design.cooling === 'sealed_plate', open: !!r.design.open_air,
        imax: Math.max(1e-6, ...s.i_pack_a.map(Math.abs)), qmax: Math.max(1e-6, ...qr),
        blockedShort: payload.e2w ? 'regen blocked' : 'charge blocked', blockedFlash: payload.e2w ? 'REGEN BLOCKED' : 'CHARGE BLOCKED',
      };
    };
    const mods = packs.map(prep);
    this.pair = pair; this.e2w = payload.e2w;
    const GAP = 210;
    const total = mods.reduce((a, m) => a + m.bbox.length, 0) + GAP * (mods.length - 1);
    let x = -total / 2;
    mods.forEach(m => { this.buildModule(m, x + m.bbox.length / 2); x += m.bbox.length + GAP; });
    this.mods = mods;
    this.root.classList.toggle('n3', mods.length >= 3);
    this.q('.v3-huds').innerHTML = mods.map(m => `<aside class="v3-hud ${m.current ? 'cur' : ''}" data-side="${m.side}">${hudHTML(m, m.role || (m.current ? 'Current' : 'Reference'))}</aside>`).join('');
    const lg = legendHTML(mods); this.q('.lg-bar').innerHTML = lg.bar; this.q('.lg-ticks').innerHTML = lg.ticks;
    const A = mods[pair[0]], B = mods[pair[1]];
    this.q('.v3-delta span').textContent = mods.length > 2 ? `${B.name} vs ${A.name}, right now` : 'current vs reference, right now';
    this.tmax = Math.max(...mods.map(m => m.stop)); this.q('.v3-scrub').max = this.tmax;
    this.hours = this.tmax > 180;
    this.markers = buildMarkers(mods, payload.e2w);
    this.capWin = Math.max(this.tmax / 14, 1);
    this.q('.v3-mks').innerHTML = this.markers.map((mk, k) =>
      `<button type="button" class="mk ${mk.kind}" data-k="${k}" style="left:${(mk.t / this.tmax * 100).toFixed(3)}%" title="${esc(mk.text)}" aria-label="${esc(mk.text)}"></button>`).join('');
    this.q('.v3-mks').querySelectorAll('.mk').forEach(b => b.onclick = () => this.seek(this.markers[+b.dataset.k].t + 0.01));
    // wipe compare needs two packs with the same cell grid
    this.canWipe = mods.length === 2 && A.cells.length === B.cells.length;
    this.root.querySelector('.wipeopt').hidden = !this.canWipe;
    if (!this.canWipe) this.opt.wipe = false;
    this.span = total / 842;
    this.ctl.target.set(0, 105, 60);
    this.setCut(this.cut);
    this.applyWipe();
    this.resize();
    this.drawStrip();
    const first = !this.started; this.started = true;
    if (this.reduced) { this.t = this.tmax; this.setPlaying(false); this.cam.position.copy(this.P1); this.intro = 1; this.explode = 0; }
    else {
      this.t = 0;
      if (first) { this.intro = 0; this.cam.position.copy(this.P0); this.explode = 1; } else { this.explode = +this.q('.v3-ex').value; }
      this.applyExplode();
      this.autoplayAt = this.opts.autoplay === false ? null : (first ? 2.8 : 0.3); this.clockAtShow = this.clock;
      this.setPlaying(false);
    }
  }

  seek(tMin, play = false) {
    if (this.intro < 1) this.q('.v3-ex').value = 0;
    this.intro = 1; if (!this.userMoved) this.cam.position.copy(this.P1);
    this.explode = +this.q('.v3-ex').value; this.applyExplode(); this.autoplayAt = null;
    this.t = Math.min(tMin, this.tmax || 0); this.setPlaying(play);
  }

  // back to the opening state (time 0, default camera, no cutaway, not exploded), paused
  reset() {
    this.userMoved = false; this.tween = null; this.setCut(0); this.q('.v3-ex').value = 0; this.explode = 0; this.applyExplode();
    if (this.opt.wipe) this.setOpt('wipe', false);
    this.ctl.autoRotate = false; this.q('.v3-spin').checked = false;
    this.ctl.target.set(0, 105, 60); this.fit(); this.cam.position.copy(this.P1); this.intro = 1; this.autoplayAt = null;
    this.t = 0; this.setPlaying(false);
  }

  resize() {
    const r = this.stage.getBoundingClientRect(); if (r.width < 10 || r.height < 10) return;
    this.renderer.setSize(r.width, r.height); this.labels.setSize(r.width, r.height);
    this.cam.aspect = r.width / r.height; this.cam.updateProjectionMatrix();
    this.fit();
    if (this.intro >= 1 && !this.userMoved) this.cam.position.copy(this.P1);
    this.drawStrip();
  }

  // Overlay boxes (cards, control bar, headline, legend) in stage pixels.
  overlayRects() {
    const sr = this.stage.getBoundingClientRect();
    return [...this.root.querySelectorAll('.v3-hud, .v3-bar, .v3-delta, .v3-legend')].filter(e => e.offsetParent !== null).map(e => {
      const r = e.getBoundingClientRect(); return { x0: r.left - sr.left, y0: r.top - sr.top, x1: r.right - sr.left, y1: r.bottom - sr.top, cls: e.className };
    });
  }
  // Screen points of every visible cell (top rim and bottom front), for the overlap check and camera fit.
  cellScreenPoints(camPos) {
    const sr = this.stage.getBoundingClientRect(), cam = this.cam, saved = cam.position.clone();
    if (camPos) { cam.position.copy(camPos); cam.lookAt(this.ctl.target); cam.updateMatrixWorld(); }
    const pts = [], v = new THREE.Vector3();
    for (const m of this.mods) {
      if (!m.root.visible) continue;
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
    const wipeOn = this.opt.wipe && this.canWipe;
    const span = wipeOn ? this.mods[this.pair[1]].bbox.length / 842 : (this.span || 1);
    const base = Math.max(1, 1.6 / this.cam.aspect) * span * 0.8;
    const tx = this.ctl.target.x;
    let k = base;
    if (this.mods.length) for (let i = 0; i < 60 && this.hiddenCells(new THREE.Vector3(tx, 480 * k, 840 * k)) > 0; i++) k *= 1.05;
    k *= 1.06;  // breathing room for the plate, BMS board and enclosure edges
    this.P1 = new THREE.Vector3(tx, 480 * k, 840 * k); this.P0 = new THREE.Vector3(tx, 1500 * k, 1900 * k);
    this.fitK = k;
  }

  // Camera presets (animated). Hotspot = close-up on the current design's hottest cell.
  view(name) {
    const k = this.fitK || 1, tf = this.ctl.target.clone();
    let to, target = new THREE.Vector3(this.ctl.target.x, 105, 60);
    if (name === 'top') to = new THREE.Vector3(target.x, 1250 * k, 60.5);
    else if (name === 'side') to = new THREE.Vector3(target.x, 140, 1000 * k);
    else if (name === 'hotspot') {
      const m = this.mods[this.pair[1]], hot = m.hotCell || m.cells[0], w = new THREE.Vector3();
      hot.getWorldPosition(w); target = w.clone(); to = w.clone().add(new THREE.Vector3(120, 300, 360));
    } else { this.ctl.target.copy(target); this.userMoved = false; this.fit(); to = this.P1.clone(); this.ctl.target.copy(tf); }
    this.tween = { from: this.cam.position.clone(), to, tf, tt: target, u: 0 };
    this.userMoved = name !== 'default';
    this.viewName = name;
  }

  applyWipe() {
    const on = this.opt.wipe && this.canWipe;
    const A = this.mods[this.pair[0]], B = this.mods[this.pair[1]];
    if (!A || !B) { this.q('.v3-wipe').hidden = true; return; }
    A.root.visible = !on;
    this.q('.v3-wipe').hidden = !on;
    this.q('.v3-wipe .wl').textContent = `◀ ${A.name}`; this.q('.v3-wipe .wr').textContent = `${B.name} ▶`;
    this.ctl.target.x = on ? B.root.position.x : 0;
    this.userMoved = false; this.tween = null; this.fit(); this.cam.position.copy(this.P1);
  }
  wipeBounds() {
    const B = this.mods[this.pair[1]]; if (!B) return null;
    const sr = this.stage.getBoundingClientRect(), v = new THREE.Vector3(), xs = [];
    B.root.updateMatrixWorld();
    for (const dx of [-B.L / 2, B.L / 2]) { v.set(dx, B.CH / 2, B.W / 2).applyMatrix4(B.root.matrixWorld).project(this.cam); xs.push((v.x + 1) / 2 * sr.width); }
    return { x0: Math.min(...xs), x1: Math.max(...xs) };
  }

  // Drive-cycle strip under the scrubber. The engine's cycle is current-based (no vehicle speed), so the bars show
  // pack current (up = discharge, down = regen/charge), coloured by the current design's cell temperature; the thin band
  // under them is the reference design's temperature on the same scale.
  drawStrip() {
    const cv = this.q('.v3-strip'); if (!cv || !this.mods.length) return;
    const w = cv.clientWidth, h = cv.clientHeight; if (w < 10) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2); cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
    const A = this.mods[this.pair[0]], B = this.mods[this.pair[1]], band = 5, top = h - band - 2, mid = top * 0.62;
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
    for (const m of this.mods) {
      m.parts.plate.position.y = -50 * this.explode; m.parts.bus.position.y = 40 * this.explode; m.parts.lid.position.y = 90 * this.explode;
      m.parts.bms.position.x = 45 * this.explode; m.parts.lid.visible = this.explode < 0.95;
    }
    this.q('.v3-ex').value = this.explode;
  }

  sample(m, tm) {
    const ts = m.ts; if (tm <= ts[0][0]) return ts[0];
    let lo = 0, hi = ts.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ts[mid][0] < tm) lo = mid; else hi = mid; }
    const a = ts[lo], b = ts[hi], f = Math.max(0, Math.min(1, (tm - a[0]) / ((b[0] - a[0]) || 1)));
    return a.map((v, i) => v + (b[i] - v) * f);
  }

  // PNG of the 3D view with the legend, the pack temperatures and the run time drawn in (exports, PDF).
  snapshot() {
    const src = this.renderer.domElement, W = src.width, H = src.height, sc = W / (src.clientWidth || W);
    const c = document.createElement('canvas'); c.width = W; c.height = H + Math.round(70 * sc);
    const g = c.getContext('2d'); g.fillStyle = '#07111d'; g.fillRect(0, 0, c.width, c.height); g.drawImage(src, 0, 0);
    this.drawOverlay(g, W, H, sc);
    return c.toDataURL('image/png');
  }
  drawOverlay(g, W, H, sc) {
    const f = n => `${Math.round(n * sc)}px system-ui, sans-serif`, y0 = H + 8 * sc, bw = Math.min(360 * sc, W * 0.4), bx = W - bw - 20 * sc;
    g.fillStyle = '#0d1b2a'; g.fillRect(0, H, W, 70 * sc);
    const grad = g.createLinearGradient(bx, 0, bx + bw, 0); RAMP_STOPS.forEach(([u, h]) => grad.addColorStop(u, h));
    g.fillStyle = grad; g.fillRect(bx, y0 + 14 * sc, bw, 10 * sc);
    const tmin = this.mods[0].tmin; g.fillStyle = '#93a7bd'; g.font = f(11); g.textAlign = 'center';
    [0, 5, 10, 15].forEach(d => g.fillText(`${tmin + d}${d === 15 ? ' °C' : ''}`, bx + d / 15 * bw, y0 + 40 * sc));
    const lim = this.mods[0].tChg, lx = bx + (lim - tmin) / 15 * bw;
    g.strokeStyle = '#fde68a'; g.setLineDash([4 * sc, 3 * sc]); g.beginPath(); g.moveTo(lx, y0 + 8 * sc); g.lineTo(lx, y0 + 30 * sc); g.stroke(); g.setLineDash([]);
    g.fillStyle = '#fde68a'; g.fillText(`${lim} °C charge limit`, lx, y0 + 54 * sc);
    this.mods.forEach(m => { const x = bx + Math.max(0, Math.min(1, (m.shownT - tmin) / 15)) * bw; g.fillStyle = '#fff'; g.fillRect(x - 1.5 * sc, y0 + 10 * sc, 3 * sc, 18 * sc); g.fillStyle = '#cbd5e1'; g.font = f(10); g.fillText(m.tag, x, y0 + 8 * sc); });
    g.textAlign = 'left'; let x = 16 * sc;
    this.mods.forEach(m => {
      g.fillStyle = '#93a7bd'; g.font = f(11); g.fillText(`${m.name} (${m.tag})`, x, y0 + 16 * sc);
      g.fillStyle = rampCss((m.shownT - m.tmin) / 15); g.font = `700 ${f(20)}`; g.fillText(`${m.shownT.toFixed(1)} °C`, x, y0 + 42 * sc);
      x += Math.min(220 * sc, (bx - 30 * sc) / this.mods.length);
    });
    g.fillStyle = '#e6eef7'; g.font = f(11); g.fillText(`t = ${this.fmtT(this.t)} · VoltTwin engine results (colours: lumped model, not CFD)`, 16 * sc, y0 + 62 * sc);
  }
  // WebM clip of the 3D view (with the legend strip) via MediaRecorder. Resolves with a Blob.
  record(seconds = 6) {
    return new Promise((resolve, reject) => {
      if (!window.MediaRecorder) { reject(new Error('MediaRecorder is not available in this browser')); return; }
      const src = this.renderer.domElement, sc = src.width / (src.clientWidth || src.width);
      const c = document.createElement('canvas'); c.width = src.width; c.height = src.height + Math.round(70 * sc);
      const g = c.getContext('2d'), stream = c.captureStream(30);
      const type = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t)) || '';
      const rec = new MediaRecorder(stream, type ? { mimeType: type } : {}), chunks = [];
      rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
      rec.onstop = () => { this.recording = null; resolve(new Blob(chunks, { type: 'video/webm' })); };
      this.recording = () => { g.fillStyle = '#07111d'; g.fillRect(0, 0, c.width, c.height); g.drawImage(src, 0, 0); this.drawOverlay(g, src.width, src.height, sc); };
      this.recording();
      rec.start(250);
      if (!this.playing) { if (this.t >= this.tmax) this.t = 0; this.setPlaying(true); }
      setTimeout(() => rec.stop(), seconds * 1000);
    });
  }

  refFrac(m, tt) {
    const s = this.sample(m, Math.min(tt, m.stop)), tl = Math.round(s[1] * 10) / 10, den = m.peak - m.amb;
    return Math.abs(den) < 0.05 ? 1 : (tl - m.amb) / den;
  }

  frame(now) {
    const dt = Math.min(0.05, (now - this.last) / 1000 || 0); this.last = now; this.clock += dt;
    if (!this.mods.length || !this.visible || document.hidden) return;
    if (this.intro < 1) {
      this.intro = Math.min(1, this.intro + dt / 2.6); const e = 1 - Math.pow(1 - this.intro, 3);
      this.cam.position.lerpVectors(this.P0, this.P1, e); this.explode = 1 - e; this.applyExplode();
    }
    if (this.tween) {
      const tw = this.tween; tw.u = Math.min(1, tw.u + dt / 0.8); const e = 1 - Math.pow(1 - tw.u, 3);
      this.cam.position.lerpVectors(tw.from, tw.to, e); this.ctl.target.lerpVectors(tw.tf, tw.tt, e);
      if (tw.u >= 1) this.tween = null;
    }
    if (this.autoplayAt != null && this.clock - this.clockAtShow >= this.autoplayAt) { this.autoplayAt = null; this.setPlaying(true); }
    if (this.playing) { this.t += dt * this.speed * this.tmax / PLAY_SECONDS; if (this.t >= this.tmax) { this.t = this.tmax; this.setPlaying(false); } }
    this.q('.v3-scrub').value = this.t;
    const tt = this.t, adv = this.playing ? dt : 0;  // particle motion only advances while playing
    this.q('.v3-clock').textContent = this.hours ? `${Math.floor(tt / 60)} h ${String(Math.floor(tt % 60)).padStart(2, '0')}` : `${Math.floor(tt)}:${String(Math.floor((tt % 1) * 60)).padStart(2, '0')}`;
    const temps = {}, wipeOn = this.opt.wipe && this.canWipe, A0 = this.mods[this.pair[0]], B0 = this.mods[this.pair[1]];
    const exA = Math.max(0, Math.min(1, (this.explode - 0.15) / 0.5));
    for (const m of this.mods) {
      const tm = Math.min(tt, m.stop), s = this.sample(m, tm);
      const tl = Math.round(s[1] * 10) / 10;  // the value shown on the card; badge, marker and headline all use it
      temps[m.side] = tl; m.shownT = tl;
      const den = m.peak - m.amb, frac = Math.abs(den) < 0.05 ? 1 : (tl - m.amb) / den;
      m.frac = frac;
      let hot = null, hotT = -1e9;
      for (const c of m.cells) {
        const t = m.amb + (c.userData.tEnd - m.amb) * frac; c.userData.t = t; c.userData.shownT = t;
        if (t > hotT) { hotT = t; hot = c; }
      }
      m.hotCell = hot; m.hotT = hotT;
      if (!m.root.visible) continue;
      // wipe compare: on the current pack, cells left of the handle show the reference design's temperature
      const wx = wipeOn && m === B0 ? -m.L / 2 + this.wipe * m.L : null;
      let refT = null;
      if (wx !== null) { const rf = this.refFrac(A0, tt); refT = new Map(A0.cells.map(c => [c.userData.i + ',' + c.userData.j, A0.amb + (c.userData.tEnd - A0.amb) * rf])); }
      m.cells.forEach((c, ci) => {
        let t = c.userData.t;
        if (wx !== null && c.position.x < wx) { const rt = refT.get(c.userData.i + ',' + c.userData.j); if (rt !== undefined) t = rt; c.userData.shownT = t; }
        rampColor((t - m.tmin) / 15, this.tmpC); c.material.color.copy(this.tmpC);
        // glow stays in the legend colour: brighter, never whiter
        c.material.emissive.copy(this.tmpC); c.material.emissiveIntensity = EMISSIVE;
        const g = m.glows[ci];
        const over = this.opt.bloom ? Math.max(0, Math.min(1, (t - m.tChg) / 4)) : 0;
        g.visible = over > 0; if (over > 0) { g.material.color.copy(this.tmpC); g.material.opacity = 0.25 + 0.45 * over; }
      });
      const pulse = this.playing ? 0.55 + 0.45 * Math.sin(this.clock * 4) : 0.55;  // frozen when paused or seeked
      if (hotT > m.tChg && this.playing) hot.material.emissiveIntensity = EMISSIVE + 0.2 * pulse;  // pulse only while playing (paused frames are deterministic)
      // sensors: the engine's 2D-screen readings scaled along the lumped curve like the cells
      let hs = null;
      m.ths.forEach(o => {
        o.material.emissiveIntensity = 0.4 + 1.2 * pulse; o.scale.setScalar(1 + 0.25 * pulse);
        const ts = m.amb + (o.userData.tEnd - m.amb) * frac; o.userData.t = ts;
        o.userData.obj.visible = this.opt.sensors;
        if (this.opt.sensors) o.userData.el.textContent = `T${o.userData.k + 1} ${ts.toFixed(1)} °C`;
        if (!hs || ts > hs.userData.t) hs = o;
      });
      m.sensLine.visible = this.opt.sensors && !!hs;
      if (m.sensLine.visible) {
        const p = m.sensLine.geometry.attributes.position;
        const a = hs.position.clone().add(m.parts.bus.position), b = hot.position.clone().add(new THREE.Vector3(0, m.CH / 2 + 3, 0));
        p.setXYZ(0, a.x, a.y, a.z); p.setXYZ(1, b.x, b.y, b.z); p.needsUpdate = true; m.sensLine.computeLineDistances();
        m.sensGap = hotT - hs.userData.t; m.hotSensor = hs.userData.k;
      }
      // heat flow (illustrative): intensity follows the engine's heat removal h*A*(T - T_amb)
      const qn = Math.max(0, Math.min(1, s[4] / m.qmax));
      m.pts.visible = this.opt.heat;
      m.pts.material.opacity = 0.1 + 0.7 * qn;
      for (let k = 0; k < m.seeds.length; k++) {
        const sd = m.seeds[k];
        if (m.plate) {  // pulses down from the cells into the plate
          sd[2] = (sd[2] + adv * (0.25 + 0.9 * qn)) % 1;
          m.pp[k * 3] = sd[0]; m.pp[k * 3 + 1] = 2 - sd[2] * 45 - this.explode * 60 * sd[2]; m.pp[k * 3 + 2] = sd[1];
        } else if (m.open) {  // airflow streamlines across the pack
          sd[2] = (sd[2] + adv * (0.35 + 0.5 * qn)) % 1;
          m.pp[k * 3] = sd[0]; m.pp[k * 3 + 1] = 6 + sd[3] * (m.CH - 8); m.pp[k * 3 + 2] = -m.W / 2 - 30 + sd[2] * (m.W + 60);
        } else {  // passive: a slow rising plume
          sd[2] = (sd[2] + adv * (0.08 + 0.2 * qn)) % 1;
          m.pp[k * 3] = sd[0]; m.pp[k * 3 + 1] = m.CH + 6 + sd[2] * 70; m.pp[k * 3 + 2] = sd[1];
        }
      }
      m.pts.geometry.attributes.position.needsUpdate = true;
      // current flow on the busbars (illustrative): speed follows pack current; reverses and turns green on regen/charge
      m.flow.visible = this.opt.flow && !!m.curve;
      if (m.flow.visible) {
        const iN = s[3] / m.imax;
        m.flowDir = iN < -0.02 ? -1 : iN > 0.02 ? 1 : 0;
        m.flow.material.color.set(iN < 0 ? 0x22c55e : 0xfbbf24);
        m.flow.material.opacity = Math.abs(iN) < 0.02 ? 0.25 : 0.95;
        for (let k = 0; k < m.fu.length; k++) {
          m.fu[k] = ((m.fu[k] + adv * 0.35 * iN) % 1 + 1) % 1;
          const p = m.curve.getPointAt(m.fu[k]); m.fp[k * 3] = p.x; m.fp[k * 3 + 1] = p.y; m.fp[k * 3 + 2] = p.z;
        }
        m.flow.geometry.attributes.position.needsUpdate = true;
      }
      m.exLabels.forEach(e => { e.style.opacity = this.opt.labels ? exA : 0; });
      let nb = 0; while (nb < m.events.length && m.events[nb] <= tm) nb++;
      // flash while the playhead is within a short window after a logged event (a function of run time only)
      m.flash.classList.toggle('on', !!nb && tm < m.stop && tm - m.events[nb - 1] < Math.max(1.2, this.tmax / 90));
      const h = this.q(`.v3-hud[data-side="${m.side}"]`);
      const tEl = h.querySelector('.t'); tEl.textContent = `${tl.toFixed(1)} °C`; tEl.style.color = '#' + rampColor((tl - m.tmin) / 15, this.tmpC).getHexString();
      h.querySelector('.socv').textContent = `${s[2].toFixed(0)} %`;
      h.querySelector('.blk').textContent = nb;
      h.querySelector('.qv').textContent = `${s[4].toFixed(1)} W`;
      h.querySelector('.iv').textContent = `${s[3].toFixed(1)} A`;
      const st = h.querySelector('.st');
      st.textContent = tt >= m.stop ? `■ Run done at ${this.hours ? (m.stop / 60).toFixed(1) + ' h' : m.stop.toFixed(0) + ' min'}` : (tl > m.tChg ? `⚠ Above ${m.tChg} °C charge limit` : '✓ Inside all limits');
      st.className = 'st ' + (tl > m.tChg ? 'bad' : 'ok');
      this.q(`.lg-bar i[data-side="${m.side}"]`).style.left = `${Math.max(0, Math.min(100, (tl - m.tmin) / 15 * 100))}%`;
      // pinned label on the hottest cell, same value as hovering that cell
      m.hotObj.position.set(hot.position.x, hot.position.y + m.CH / 2 + 18, hot.position.z);
      m.hotEl.innerHTML = `Hotspot <b>${hotT.toFixed(1)} °C</b> · group ${hot.userData.i + 1}, cell ${hot.userData.j + 1}`;
      m.hotEl.dataset.t = hotT.toFixed(1); m.hotEl.dataset.cell = `${hot.userData.i},${hot.userData.j}`;
      m.hotEl.classList.toggle('bad', hotT > m.tChg);
      m.hotObj.visible = !wipeOn;
    }
    // hidden packs (wipe) keep their cards updated from the samples above
    for (const m of this.mods) if (!m.root.visible) {
      const h = this.q(`.v3-hud[data-side="${m.side}"]`), tEl = h.querySelector('.t');
      tEl.textContent = `${m.shownT.toFixed(1)} °C`; tEl.style.color = rampCss((m.shownT - m.tmin) / 15);
      this.q(`.lg-bar i[data-side="${m.side}"]`).style.left = `${Math.max(0, Math.min(100, (m.shownT - m.tmin) / 15 * 100))}%`;
    }
    // legend labels: markers closer than ~7 % share one label (e.g. "Baseline · C") instead of overprinting
    const lgs = this.mods.map(m => ({ m, el: this.q(`.lg-bar i[data-side="${m.side}"]`) })).map(o => ({ ...o, x: parseFloat(o.el.style.left) || 0 })).sort((a, b) => a.x - b.x);
    let grp = null;
    for (const o of lgs) {
      const em = o.el.querySelector('em');
      if (grp && o.x - grp.x < 7) { em.style.visibility = 'hidden'; grp.tags.push(o.m.tag); grp.em.textContent = grp.tags.join(' · '); }
      else { em.style.visibility = ''; em.textContent = o.m.tag; grp = { x: o.x, em, tags: [o.m.tag] }; }
    }
    // headline from the two displayed (rounded) card values, so it always matches them
    const sA = A0.side, sB = B0.side;
    const dTenths = Math.round(temps[sA] * 10) - Math.round(temps[sB] * 10), del = this.q('.v3-delta b');
    del.textContent = dTenths === 0 ? 'same temperature' : `${(Math.abs(dTenths) / 10).toFixed(1)} K ${dTenths > 0 ? 'cooler' : 'hotter'}`;
    del.className = dTenths < 0 ? 'hot' : '';
    this.shown = { A: temps[sA], B: temps[sB], delta: del.textContent, t: tt, temps };
    const cap = this.caption(tt), capEl = this.q('.v3-cap');
    if (capEl.textContent !== cap.text) { capEl.textContent = cap.text; capEl.title = cap.text; }
    capEl.className = 'v3-cap' + (cap.on ? ' on ' + cap.kind : '');
    this.q('.v3-ph').style.left = `${(tt / this.tmax * 100).toFixed(3)}%`;
    this.q('.v3-mks').querySelectorAll('.mk').forEach(b => b.classList.toggle('past', this.markers[+b.dataset.k].t <= tt));
    if (wipeOn) {
      const b = this.wipeBounds(), el = this.q('.v3-wipe');
      if (b) el.style.left = `${b.x0 + this.wipe * (b.x1 - b.x0)}px`;
    }
    if (this.onTime && tt !== this.lastT) { this.lastT = tt; try { this.onTime(tt); } catch (e) { /* caller error must not stop playback */ } }
    this.ctl.update();
    this.renderer.render(this.scene, this.cam); this.labels.render(this.scene, this.cam);
    if (this.recording) this.recording();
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
  create(el, opts) { return new Viewer(el, opts); },
  seek(t, play) { if (viewer) viewer.seek(t, play); },
  get viewer() { return viewer; },
  rampCss,
};
