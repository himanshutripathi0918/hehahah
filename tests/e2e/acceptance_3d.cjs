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
      const h = q(`[data-side="${side}"]`);
      return { t: parseFloat(h.querySelector(".t").textContent), st: h.querySelector(".st").textContent,
        marker: parseFloat(h.querySelector(".ramp i").style.left), tmin: v.mods[side === "A" ? 0 : 1].tmin };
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
      const want = Math.max(0, Math.min(100, (c.t - c.tmin) / 15 * 100));
      if (Math.abs(c.marker - want) > 0.01) markers.push(`${m} min ${k}: marker ${c.marker}% vs ${want.toFixed(2)}%`);
    }
    if (firstAbove === null && r.A.t > 45.0) firstAbove = m;
    maxA = Math.max(maxA, r.A.t); maxB = Math.max(maxB, r.B.t);
  }
  check("headline delta equals the difference of the two card values at every whole minute", !bad.length, bad.slice(0, 3).join(" | ") || `0–${Math.ceil(tmax)} min`);
  check("status badge says 'Above 45 °C charge limit' exactly when the card reads above 45.0 °C", !badges.length, badges.slice(0, 3).join(" | ") || `reference first above 45.0 °C at ${firstAbove} min`);
  check("legend marker position = (T − tmin) / 15 of the bar width", !markers.length, markers.slice(0, 2).join(" | "));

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
      const h = v.root.querySelector(`[data-side="${m.side}"] .t`);
      const hottest = Math.max(...m.cells.map(c => c.userData.t));
      out[m.side] = { card: parseFloat(h.textContent), hottest: Math.round(hottest * 10) / 10, tPeak: best[0] };
    }
    out.hotspot = Math.round(window.VoltTwin.state.lastRun.layout.t_hottest_c * 10) / 10;
    return out;
  });
  check("highest current-design card value equals the Peak cell temperature KPI", peaks.B.card === kpi.cur && kpi.kpiText.startsWith(kpi.cur.toFixed(1)),
    `card ${peaks.B.card} °C at ${peaks.B.tPeak.toFixed(1)} min, KPI ${kpi.kpiText}`);
  check("highest reference card value equals its engine peak", peaks.A.card === kpi.ref, `card ${peaks.A.card} °C, engine ${kpi.ref} °C`);
  check("hottest cell (hover value) at the peak equals the reported hotspot", peaks.B.hottest === peaks.hotspot, `3D ${peaks.B.hottest} °C, hotspot KPI ${peaks.hotspot} °C`);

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
