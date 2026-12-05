/* Acceptance checks for the 3D playback and design selection (run after every UI phase).
 * Usage: node tests/e2e/acceptance_3d.cjs http://127.0.0.1:8000 [screenshot_dir]
 * Every expected value is read from the engine's own run results in the page, never hardcoded. */
const { chromium } = require("playwright");
const path = require("path");
const base = process.argv[2] || "http://127.0.0.1:8000";
const shots = process.argv[3] || null;
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); };

(async () => {
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", e => errors.push(String(e)));
  await page.goto(base + "/ui/");
  await page.waitForSelector("#stop-reason", { timeout: 20000 });
  await page.waitForFunction(() => document.getElementById("v3-status").textContent.startsWith("reference"), null, { timeout: 30000 });

  // read the card values at a playback time
  const at = t => page.evaluate(async t => {
    window.VT3D.seek(t); await new Promise(r => setTimeout(r, 120));
    const v = window.VT3D.viewer, q = s => v.root.querySelector(s);
    const card = side => {
      const h = q(`.v3-hud[data-side="${side}"]`);
      return { t: parseFloat(h.querySelector(".t").textContent), st: h.querySelector(".st").textContent.replace(/^[✓⚠■] /, ""), icon: h.querySelector(".st").textContent.slice(0, 1),
        marker: parseFloat(q(`.lg-bar i[data-side="${side}"]`).style.left), tmin: v.mods[side === "A" ? 0 : 1].tmin };
    };
    return { A: card("A"), B: card("B"), head: q(".v3-delta b").textContent };
  }, t);

  // 1. headline delta = difference of the two displayed card values, every whole minute
  const tmax = await page.evaluate(() => window.VT3D.viewer.tmax);
  let bad = [], badges = [], markers = [], firstAbove = null, maxB = -1e9, maxA = -1e9;
  for (let m = 0; m <= Math.ceil(tmax); m++) {
    const r = await at(m);
    const d = Math.round(r.A.t * 10) - Math.round(r.B.t * 10);
    const want = d === 0 ? "same temperature" : `${(Math.abs(d) / 10).toFixed(1)} K ${d > 0 ? "cooler" : "hotter"}`;
    if (r.head !== want) bad.push(`${m} min: cards ${r.A.t}/${r.B.t}, headline "${r.head}"`);
    for (const [k, c] of [["A", r.A], ["B", r.B]]) {
      const above = c.st.startsWith("Above");
      const inside = c.st === "Inside all limits";
      if (!c.st.startsWith("Run done") && (above !== (c.t > 45.0) || (!above && !inside))) badges.push(`${m} min ${k}: ${c.t} °C "${c.st}"`);
      if (!"✓⚠■".includes(c.icon)) badges.push(`${m} min ${k}: badge has no status icon`);
      const want = Math.max(0, Math.min(100, (c.t - c.tmin) / 15 * 100));
      if (Math.abs(c.marker - want) > 0.01) markers.push(`${m} min ${k}: marker ${c.marker}% vs ${want.toFixed(2)}%`);
    }
    if (firstAbove === null && r.A.t > 45.0) firstAbove = m;
    maxA = Math.max(maxA, r.A.t); maxB = Math.max(maxB, r.B.t);
  }
  check("headline delta equals the difference of the two card values at every whole minute", !bad.length, bad.slice(0, 3).join(" | ") || `0–${Math.ceil(tmax)} min`);
  check("status badge says 'Above 45 °C charge limit' exactly when the card reads above 45.0 °C", !badges.length, badges.slice(0, 3).join(" | ") || `reference first above 45.0 °C at ${firstAbove} min`);
  check("shared legend: each pack's marker sits at (T − tmin) / 15 of the bar width", !markers.length, markers.slice(0, 2).join(" | "));

  // 2. highest card value over the run = Peak cell temperature KPI (current design), and the same for the reference
  const kpi = await page.evaluate(() => {
    const v = window.VT3D.viewer; const r = window.VoltTwin.state.lastRun;
    return { cur: Math.round(r.sim.summary.t_cell_peak_c * 10) / 10, ref: Math.round(v.mods[0].peak * 10) / 10,
      kpiText: document.querySelector("#kpis .kpi:nth-child(2) b").textContent };
  });
  // whole minutes can miss the exact peak instant: also seek to each design's peak time
  const peaks = await page.evaluate(async () => {
    const v = window.VT3D.viewer, out = {};
    for (const m of v.mods) {
      let best = m.ts[0]; m.ts.forEach(p => { if (p[1] > best[1]) best = p; });
      v.seek(best[0]); await new Promise(r => setTimeout(r, 120));
      const h = v.root.querySelector(`.v3-hud[data-side="${m.side}"] .t`);
      const hottest = Math.max(...m.cells.map(c => c.userData.t));
      out[m.side] = { card: parseFloat(h.textContent), hottest: Math.round(hottest * 10) / 10, tPeak: best[0], label: parseFloat(m.hotEl.dataset.t) };
    }
    out.hotspot = Math.round(window.VoltTwin.state.lastRun.layout.t_hottest_c * 10) / 10;
    return out;
  });
  check("highest current-design card value equals the Peak cell temperature KPI", peaks.B.card === kpi.cur && kpi.kpiText.startsWith(kpi.cur.toFixed(1)),
    `card ${peaks.B.card} °C at ${peaks.B.tPeak.toFixed(1)} min, KPI ${kpi.kpiText}`);
  check("highest reference card value equals its engine peak", peaks.A.card === kpi.ref, `card ${peaks.A.card} °C, engine ${kpi.ref} °C`);
  check("hottest cell (hover value) at the peak equals the reported hotspot", peaks.B.hottest === peaks.hotspot, `3D ${peaks.B.hottest} °C, hotspot KPI ${peaks.hotspot} °C`);
  check("pinned hotspot label equals the hottest cell's hover value on both packs", peaks.A.label === peaks.A.hottest && peaks.B.label === peaks.B.hottest,
    `labels ${peaks.A.label} / ${peaks.B.label} °C, hottest ${peaks.A.hottest} / ${peaks.B.hottest} °C`);

  // 3. colours: cells at the same displayed temperature look the same on both packs, and stay inside the ramp
  const col = await page.evaluate(async () => {
    const v = window.VT3D.viewer; v.seek(0); await new Promise(r => setTimeout(r, 120));
    const hex = m => m.cells[0].material.color.getHexString();
    return { a: hex(v.mods[0]), b: hex(v.mods[1]), whiteEmissive: v.mods.some(m => m.cells.some(c => c.material.emissive.r > 0.95 && c.material.emissive.g > 0.95 && c.material.emissive.b > 0.95)) };
  });
  check("same temperature gives the same colour on both packs (t = 0)", col.a === col.b, `#${col.a} vs #${col.b}`);
  check("no cell glows white (glow stays in the legend colour)", !col.whiteEmissive);
  // rendered pixels on the front of a cell match the legend colour (sRGB, no tone mapping)
  const px = await page.evaluate(async () => {
    const v = window.VT3D.viewer, gl = v.renderer.getContext(), out = [];
    for (const t of [0, 30, 75]) {
      v.seek(t); await new Promise(r => setTimeout(r, 150));
      for (const m of v.mods) {
        let best = null, bd = 1e9; const p = { x: 0 };
        for (const c of m.cells) { const w = c.getWorldPosition(c.position.clone().set(0, 0, 0)); const d = w.distanceTo(v.cam.position); if (d < bd) { bd = d; best = c; } }
        const w = best.getWorldPosition(best.position.clone().set(0, 0, 0)), dir = v.cam.position.clone().sub(w); dir.y = 0;
        w.add(dir.normalize().multiplyScalar(best.geometry.parameters.radiusTop * 0.9));
        const s = w.project(v.cam), buf = new Uint8Array(4);
        gl.readPixels(Math.round((s.x + 1) / 2 * gl.drawingBufferWidth), Math.round((s.y + 1) / 2 * gl.drawingBufferHeight), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        const hex = best.material.color.getHexString(), L = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
        out.push({ t, side: m.side, legend: L, rendered: [...buf.slice(0, 3)], d: Math.max(...L.map((x, i) => Math.abs(x - buf[i]))) });
      }
    }
    return out;
  });
  const worst = px.reduce((a, b) => (b.d > a.d ? b : a));
  check("rendered cell colour matches the legend colour (max channel error ≤ 25 of 255)", worst.d <= 25,
    `worst ${worst.d} at ${worst.t} min (${worst.side}): legend rgb(${worst.legend}) vs rendered rgb(${worst.rendered})`);

  // no cell hidden under a card, the control bar or the headline, at several widths and in full screen
  const hidden = () => page.evaluate(async () => { await new Promise(r => setTimeout(r, 400)); return window.VT3D.viewer.hiddenCells(); });
  for (const w of [1440, 1280, 1084]) {
    await page.setViewportSize({ width: w, height: 900 }); await page.waitForTimeout(500);
    await page.evaluate(() => { const v = window.VT3D.viewer; v.userMoved = false; v.resize(); v.seek(30); });
    check(`no cells hidden by cards or controls at ${w} px`, (await hidden()) === 0);
    if (shots) await page.locator("#v3d").screenshot({ path: path.join(shots, `3d_width_${w}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click("#v3d .v3-full");
  await page.waitForTimeout(800);
  const fs = await page.evaluate(() => !!document.fullscreenElement);
  await page.evaluate(() => { const v = window.VT3D.viewer; v.userMoved = false; v.resize(); v.seek(30); });
  check("no cells hidden in full screen", fs && (await hidden()) === 0, fs ? "" : "full screen not entered");
  if (shots && fs) await page.screenshot({ path: path.join(shots, "3d_fullscreen.png") });
  if (fs) { await page.evaluate(() => document.exitFullscreen()); await page.waitForTimeout(500); }

  // paused frames are deterministic: two captures of the same paused frame are identical
  const same = await page.evaluate(async () => {
    const v = window.VT3D.viewer; v.seek(80); await new Promise(r => setTimeout(r, 300));
    const a = v.renderer.domElement.toDataURL(); await new Promise(r => setTimeout(r, 700));
    return a === v.renderer.domElement.toDataURL();
  });
  check("paused or seeked frames do not animate (pulse and particles frozen)", same);

  if (shots) for (const t of [0, 15, 30, 45, 75, tmax]) { await at(t); await page.locator("#v3d").screenshot({ path: path.join(shots, `3d_t${Math.round(t)}.png`) }); }


  // Phase 1 checks: every expected value is read from the run results in the page
  const p1 = await page.evaluate(async () => {
    const v = window.VT3D.viewer, S = window.VoltTwin.state, r = S.lastRun, ref = S.ref.run, q = s => document.querySelector(s);
    const r1 = x => Math.round(x * 10) / 10, out = {};
    // legend ticks and limit
    out.ticks = [...v.root.querySelectorAll(".lg-ticks span")].map(e => parseFloat(e.textContent));
    out.lim = [...v.root.querySelectorAll(".lg-bar u")].map(e => parseFloat(e.style.left));
    out.tmin = v.mods[0].tmin; out.tChg = v.mods[0].tChg;
    // default speed
    out.speed = v.speed; out.spOn = v.root.querySelector("[data-sp].on").dataset.sp;
        // markers vs engine events
    out.markers = v.markers.map(m => ({ kind: m.kind, side: m.side, t: m.t }));
    out.refBlock0 = ref.sim.events.length ? ref.sim.events[0].t_s / 60 : null;
    out.refStop = ref.sim.stop_time_s / 60; out.curStop = r.sim.stop_time_s / 60;
    // caption just after the first marker
    const m0 = v.markers[0]; v.seek(m0.t + 0.02); await new Promise(res => setTimeout(res, 150));
    out.cap = q(".v3-cap").textContent; out.capOn = q(".v3-cap").classList.contains("on"); out.m0 = m0.text;
    out.cursor = ["c-t", "c-soc"].map(id => parseFloat(document.getElementById(id).parentElement.querySelector(".ccursor").dataset.x));
    out.cursorWant = m0.t + 0.02;
    // headline, KPI delta and strip
    const dT = (Math.round(r.sim.summary.t_cell_peak_c * 10) - Math.round(ref.sim.summary.t_cell_peak_c * 10)) / 10;
    out.dT = dT; out.headline = q("#headline").textContent;
    out.kpiDelta = parseFloat(q("#kpis .kpi:nth-child(2) .dl").dataset.delta);
    out.range = Math.round(r.kpi.indicative_range_km);
    out.strip = [...document.querySelectorAll("#cstrip .cs")].map(b => ({ k: b.dataset.design, pk: parseFloat(b.querySelector(".pk").textContent), res: b.querySelector(".res").dataset.result,
      want: r1(S.others[b.dataset.design].sim.summary.t_cell_peak_c), status: S.others[b.dataset.design].checks.status }));
    // checks summary vs rows
    out.sum = [...document.querySelectorAll("#ck-summary span")].map(e => ({ sev: e.dataset.sev, n: +e.dataset.n }));
    out.rows = Object.fromEntries(["fail", "warn", "pass", "not_verifiable"].map(sv => [sv, r.checks.findings.filter(x => x.severity === sv).length]));
    out.rowsShown = document.querySelectorAll("#checks tr[data-check]").length; out.nFind = r.checks.findings.length;
    out.chipsIcon = [...document.querySelectorAll("#checks tr[data-check] .chip")].every(c => /^[✗⚠✓⚑] \S/.test(c.textContent));
    return out;
  });
  check("shared legend has ticks every 5 K from tmin and marks the charge limit at (limit − tmin) / 15",
    JSON.stringify(p1.ticks) === JSON.stringify([0, 5, 10, 15].map(d => p1.tmin + d)) && Math.abs(p1.lim[0] - (p1.tChg - p1.tmin) / 15 * 100) < 0.01, `ticks ${p1.ticks.join("/")}, limit at ${p1.lim[0]}%`);
  check("default playback speed is ½×", p1.speed === 0.5 && p1.spOn === "0.5");
  const rate = await page.evaluate(async () => {  // run-time minutes advanced per wall second at the default speed
    const v = window.VT3D.viewer; v.seek(0); v.setPlaying(true); const t0 = performance.now(), m0 = v.t;
    await new Promise(res => setTimeout(res, 1500)); v.setPlaying(false); return { dm: v.t - m0, ds: (performance.now() - t0) / 1000, tmax: v.tmax };
  });
  const fullRun = rate.tmax / (rate.dm / rate.ds);
  check("a full run plays in about 45 s at the default speed", fullRun > 35 && fullRun < 60, `${fullRun.toFixed(1)} s (headless frame timing)`);
  const mk = k => p1.markers.filter(m => m.kind === k);
  check("scrubber markers come from engine results (limit crossing, first regen block, both run ends)",
    mk("cross").some(m => m.side === "A" && m.t <= p1.refBlock0 + 0.01) && (p1.refBlock0 === null || mk("block").some(m => m.side === "A" && Math.abs(m.t - p1.refBlock0) < 1e-6))
    && mk("end").some(m => m.side === "A" && Math.abs(m.t - p1.refStop) < 1e-6) && mk("end").some(m => m.side === "B" && Math.abs(m.t - p1.curStop) < 1e-6),
    p1.markers.map(m => `${m.side}:${m.kind}@${m.t.toFixed(1)}`).join(", "));
  check("caption shows when playback passes a marker", p1.capOn && p1.cap.includes(p1.m0), p1.cap.slice(0, 90));
  check("chart cursors follow the 3D playhead", p1.cursor.every(x => Math.abs(x - p1.cursorWant) < 1e-6), p1.cursor.join(", "));
  const dTxt = p1.dT === 0 ? "same peak" : `${Math.abs(p1.dT).toFixed(1)} K ${p1.dT < 0 ? "cooler" : "hotter"}`;
  check("landing headline uses the run results (peak delta = KPI delta, range)", p1.headline.includes(dTxt) && p1.kpiDelta === p1.dT && p1.headline.includes(`~${p1.range} km`), p1.headline);
  check("comparison strip: peak and pass/fail from each design's run", p1.strip.length >= 3 && p1.strip.every(x => x.pk === x.want && ((x.status === "REJECTED") === (x.res === "fail"))),
    p1.strip.map(x => `${x.k} ${x.pk} ${x.res}`).join(", "));
  check("checks summary counts equal the grouped rows, every status has an icon and text",
    p1.sum.every(x => x.n === p1.rows[x.sev]) && p1.rowsShown === p1.nFind && p1.chipsIcon, p1.sum.map(x => `${x.sev} ${x.n}`).join(", "));

  // 4. the current design never changes without user action
  const designNow = () => page.inputValue("#design");
  await page.selectOption("#design", "option_a");
  await page.waitForFunction(() => window.VoltTwin.state.lastRun.design.cooling === "forced_air", null, { timeout: 20000 });
  await page.click("#preset-e2w");  // re-click the active scenario
  await page.waitForTimeout(2500);
  const afterReclick = await page.evaluate(() => window.VoltTwin.state.lastRun.design.cooling);
  check("re-running the active scenario keeps the selected design", (await designNow()) === "option_a" && afterReclick === "forced_air", `${await designNow()}, ran ${afterReclick}`);
  await page.click("#preset-solar");
  await page.waitForFunction(() => window.VoltTwin.state.lastRun.preset.key === "solar_storage", null, { timeout: 20000 });
  const note = await page.locator("#auto-note").innerText();
  check("first visit to a scenario shows the auto-select note with a way back", note.includes("Auto-selected") && /Switch to /.test(note), note.replace(/\s+/g, " ").slice(0, 120));
  await page.click("#preset-e2w");
  await page.waitForFunction(() => window.VoltTwin.state.lastRun.preset.key === "e2w_discharge", null, { timeout: 20000 });
  check("returning to a scenario restores the design the user had there", (await designNow()) === "option_a");

  check("no browser console errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} acceptance checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
