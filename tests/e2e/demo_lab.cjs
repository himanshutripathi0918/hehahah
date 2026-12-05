/* Final-build acceptance: Demo Lab (every case), three-pack 3D, 3D features, data visuals, presentation, WP0.
 * Usage: node tests/e2e/demo_lab.cjs http://127.0.0.1:8000 [screenshot_dir]
 * Every expected value is read from the engine results in the page, never hardcoded. */
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const base = process.argv[2] || "http://127.0.0.1:8000";
const shots = process.argv[3] || null;
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); };
const shot = async (page, name, sel) => { if (!shots) return; const p = path.join(shots, name); if (sel) { await page.evaluate(s => document.querySelector(s).scrollIntoView({ block: "center" }), sel); await page.waitForTimeout(150); await page.locator(sel).screenshot({ path: p }); } else await page.screenshot({ path: p }); };

(async () => {
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [], external = [];
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", e => errors.push(String(e)));
  await page.route("**/*", route => {
    const u = new URL(route.request().url());
    if (["127.0.0.1", "localhost"].includes(u.hostname)) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  await page.goto(base + "/ui/");
  await page.waitForSelector("#stop-reason", { timeout: 20000 });
  await page.waitForFunction(() => document.getElementById("v3-status").textContent.startsWith("reference"), null, { timeout: 30000 });
  await page.waitForFunction(() => window.VoltTwin.countupDone, null, { timeout: 10000 });
  const wait = ms => page.waitForTimeout(ms);
  // the Result viewer shows the latest run and nothing is re-running (the what-if slider is debounced)
  const settled = async () => {
    await page.waitForFunction(() => { const v = window.VT3D.viewer, r = window.VoltTwin.state.lastRun;
      return v && v.payload && r && v.payload.current.run === r && !document.body.classList.contains("engine-busy") && performance.now() - v.shownAt > 800; }, null, { timeout: 30000, polling: 100 });
  };

  // ---------------------------------------------------------------- WP5 on the Result tab
  await settled();
  const kp = await page.evaluate(() => ({ text: document.querySelector("#kpis .kpi:nth-child(2) b").textContent, peak: window.VoltTwin.state.lastRun.sim.summary.t_cell_peak_c }));
  check("KPI count-up ends on the exact engine value", kp.text === `${kp.peak.toFixed(1)} °C`, kp.text);
  await shot(page, "01_landing.png");
  const dash = await page.evaluate(async () => {
    const v = window.VT3D.viewer, r = window.VoltTwin.state.lastRun; v.seek(60); await new Promise(res => setTimeout(res, 250));
    const s = r.sim.series, k = s.t_s.findIndex(t => t >= 3600), soc = s.soc[k - 1] + (s.soc[k] - s.soc[k - 1]) * (3600 - s.t_s[k - 1]) / (s.t_s[k] - s.t_s[k - 1]);
    const B = v.mods[1];
    return { gSoc: +document.getElementById("g-soc").dataset.value, soc: Math.round(soc * 100), gT: +document.getElementById("g-temp").dataset.value, card: B.shownT,
      hm: +document.getElementById("heatmap").dataset.hot, hot: +B.hotEl.dataset.t,
      sk: +document.getElementById("sankey").dataset.delivered, del: r.energy.delivered_wh, gauges: document.querySelectorAll("#gauges .gauge svg").length,
      speedGauge: /speed/i.test(document.getElementById("gauges").textContent) };
  });
  check("dashboard gauges follow the playhead (SOC and cell temperature = engine values at t)", dash.gSoc === dash.soc && dash.gT === dash.card && dash.gauges === 5 && !dash.speedGauge, JSON.stringify({ g: dash.gSoc, soc: dash.soc, gT: dash.gT, card: dash.card }));
  check("live heat map hotspot equals the 3D hotspot label", dash.hm === dash.hot, `${dash.hm} vs ${dash.hot}`);
  check("energy Sankey uses the engine totals", Math.abs(dash.sk - dash.del) < 1e-9, `${dash.sk}`);
  await shot(page, "05_dashboard.png", "#dash");
  await page.locator("#sankey").scrollIntoViewIfNeeded(); await shot(page, "06_sankey.png", "#sankey");
  // what-if ambient: the numbers change
  const before = await page.evaluate(() => window.VoltTwin.state.lastRun.sim.summary.t_cell_peak_c);
  await page.evaluate(() => { const e = document.getElementById("whatif"); e.value = 42; e.dispatchEvent(new Event("input")); });
  await page.waitForFunction(b => window.VoltTwin.state.lastRun.preset.ambient_c === 42 && document.getElementById("v3-status").textContent.startsWith("reference"), before, { timeout: 30000 });
  const after = await page.evaluate(() => ({ peak: window.VoltTwin.state.lastRun.sim.summary.t_cell_peak_c, head: document.getElementById("headline").textContent }));
  check("what-if ambient slider re-runs the mission and the numbers change", after.peak > before + 3, `${before.toFixed(1)} → ${after.peak.toFixed(1)} °C`);
  await page.evaluate(() => { const e = document.getElementById("whatif"); e.value = 35; e.dispatchEvent(new Event("input")); });
  await page.waitForFunction(() => window.VoltTwin.state.lastRun.preset.ambient_c === 35, null, { timeout: 30000 });
  await settled();

  // ---------------------------------------------------------------- WP4 on the Result viewer
  await page.evaluate(() => document.getElementById("v3d").scrollIntoView({ block: "center" })); await wait(300);
  const w4 = await page.evaluate(async () => {
    const v = window.VT3D.viewer, sl = ms => new Promise(r => setTimeout(r, ms)), out = {};
    v.seek(60); await sl(150);
    // camera presets
    const p0 = v.cam.position.clone(); v.view("top"); await sl(1100); out.top = v.cam.position.y > p0.y; v.view("side"); await sl(1100); out.side = v.cam.position.y < 300;
    v.view("hotspot"); await sl(1100); out.hot = v.cam.position.distanceTo(v.ctl.target) < 600; v.view("default"); await sl(1100);
    // cutaway
    const a = v.renderer.domElement.toDataURL(); v.setCut(0.6); await sl(200); out.cut = v.clip.constant < 1e4 && v.renderer.domElement.toDataURL() !== a; v.setCut(0); await sl(100);
    // exploded labels
    v.q(".v3-ex").value = 1; v.explode = 1; v.applyExplode(); await sl(150); out.labels = v.mods[0].exLabels.every(e => +e.style.opacity > 0.9) && v.mods[0].exLabels.length === 5;
    v.explode = 0; v.applyExplode(); await sl(100);
    // sensor tags + line
    v.setOpt("sensors", true); await sl(150);
    const B = v.mods[1]; out.sensors = B.ths.length === 4 && B.ths.every(o => o.userData.obj.visible && /T\d [\d.]+ °C/.test(o.userData.el.textContent)) && B.sensLine.visible;
    out.sensorTxt = B.ths.map(o => o.userData.el.textContent).join(", ");
    v.setOpt("sensors", false);
    // current flow: green and reversed during regen
    const reg = B.ts.find(p => p[0] > 50 && p[3] < 0), dis = B.ts.find(p => p[0] > 50 && p[3] > 0);
    v.seek(reg[0]); await sl(150); out.regen = B.flowDir === -1 && B.flow.material.color.getHexString() === "22c55e";
    v.seek(dis[0]); await sl(150); out.dis = B.flowDir === 1 && B.flow.material.color.getHexString() === "fbbf24";
    // heat flow opacity follows the engine heat removal
    v.seek(5); await sl(150); const o5 = B.pts.material.opacity; v.seek(90); await sl(150); out.heat = B.pts.material.opacity > o5;
    // glow above the limit stays in the legend colour (never white)
    const A = v.mods[0]; v.seek(95); await sl(150);
    const g = A.glows.filter(x => x.visible); out.glow = g.length > 0 && g.every(x => { const c = x.material.color; return !(c.r > 0.95 && c.g > 0.95 && c.b > 0.95); });
    out.glowN = g.length;
    // wipe compare: reference pack hidden, cells left of the handle use the reference temperature
    v.setOpt("wipe", true); v.wipe = 0.5; await sl(250);
    const left = B.cells.filter(c => c.position.x < -B.L / 2 + 0.5 * B.L), right = B.cells.filter(c => c.position.x >= -B.L / 2 + 0.5 * B.L);
    out.wipe = !A.root.visible && left.length > 0 && left.every(c => c.userData.shownT !== c.userData.t) && right.every(c => c.userData.shownT === c.userData.t);
    out.wipeHidden = v.hiddenCells();
    return out;
  });
  check("camera presets Top / Side / Hotspot move the camera", w4.top && w4.side && w4.hot);
  check("cutaway clipping plane reveals inner cells", w4.cut);
  check("exploded view shows the five part labels (cells, busbars, plate, BMS, enclosure)", w4.labels);
  check("live sensor tags show the 4 thermistor readings with a line to the hottest cell", w4.sensors, w4.sensorTxt);
  check("busbar current flow reverses and turns green during regen", w4.regen && w4.dis);
  check("heat-flow intensity follows the engine heat removal", w4.heat);
  check("glow above the charge limit stays in the legend colour", w4.glow, `${w4.glowN} cells glowing`);
  check("wipe compare: one pack, reference colours left of the handle", w4.wipe && w4.wipeHidden === 0);
  await page.evaluate(() => { const v = window.VT3D.viewer; v.setOpt("sensors", true); v.q(".v3-tools").hidden = false; v.seek(80); });
  await wait(400); await shot(page, "07_3d_features_wipe_sensors.png", "#v3d");
  await page.evaluate(() => { const v = window.VT3D.viewer; v.setOpt("wipe", false); v.setOpt("sensors", false); v.setCut(0.55); v.explode = 0.7; v.q(".v3-ex").value = 0.7; v.applyExplode(); v.seek(80); });
  await wait(400); await shot(page, "08_3d_features_cutaway_exploded.png", "#v3d");
  await page.evaluate(() => { const v = window.VT3D.viewer; v.q(".v3-tools").hidden = true; v.reset(); });

  // ---------------------------------------------------------------- WP0 in the UI: the declaration reaches every run
  await page.evaluate(() => { document.getElementById("adv").open = true; });
  await page.check("#app");
  await page.click("#run");
  await page.waitForFunction(() => { const r = window.VoltTwin.state.lastRun; return r && r.checks.status === "PASS" && document.getElementById("v3-status").textContent.startsWith("reference"); }, null, { timeout: 30000 });
  const w0 = await page.evaluate(() => {
    const S = window.VoltTwin.state, id = "AIS156_ACTIVE_PARALLEL_PROTECTION";
    return { head: document.getElementById("headline").textContent, all: Object.values(S.others).every(r => r.checks.findings.find(x => x.id === id).severity === "pass") };
  });
  check("declared parallel protection: every strip run passes it and the headline says 'passes all checks'", w0.all && w0.head.includes("passes all checks"), w0.head);
  await page.uncheck("#app"); await page.click("#run");
  await page.waitForFunction(() => window.VoltTwin.state.lastRun.checks.status === "PASS_WITH_WARNINGS", null, { timeout: 30000 });
  await page.waitForFunction(() => document.getElementById("v3-status").textContent.startsWith("reference"), null, { timeout: 30000 });
  const designBefore = await page.inputValue("#design");

  // ---------------------------------------------------------------- Demo Lab
  await page.click("#tab-demo");
  const cases = await page.evaluate(() => [...document.querySelectorAll(".case-btn")].map(b => ({ id: b.dataset.case, active: b.classList.contains("active") })));
  check("case picker lists every registered case, featured first and selected", cases.length >= 5 && cases[0].id === "featured" && cases[0].active, cases.map(c => c.id).join(", "));
  await shot(page, "09_demo_case_card.png", ".demo-head");
  let busySeen = false;
  const runCase = async id => {
    await page.evaluate(id => { window.VTDemo.selectCase(id); window.__busy = false; const o = new MutationObserver(() => { if (document.getElementById("busy").classList.contains("on")) window.__busy = true; }); o.observe(document.getElementById("busy"), { attributes: true }); }, id);
    await page.click("#demo-reset");
    const t0 = Date.now();
    await page.click("#demo-run");
    await page.waitForFunction(() => window.VTDemo.state.result && !window.VTDemo.state.busy, null, { timeout: 90000 });
    busySeen = busySeen || await page.evaluate(() => window.__busy);
    await wait(300);
    return Date.now() - t0;
  };
  const caseInfo = {};
  for (const c of cases) {
    const ms = await runCase(c.id);
    const info = await page.evaluate(() => {
      const D = window.VTDemo.state, r = D.result, v = D.viewer;
      const prog = [...document.querySelectorAll("#demo-progress .pg")].map(li => li.className.includes("done"));
      return { kind: r.case.kind, n: r.results.length, mods: v ? v.mods.length : 0, prog, runId: document.getElementById("demo-runid").textContent === r.run_id,
        decision: r.decision.text, shown: document.getElementById("demo-decision").dataset.text, rows: document.querySelectorAll("#demo-cmp tbody tr").length,
        sweepCharts: document.querySelectorAll("#demo-sweep canvas").length, designs: r.case.designs.length };
    });
    caseInfo[c.id] = info;
    const okMods = info.kind === "sweep" ? info.mods === 2 && info.sweepCharts === 2 : info.mods === info.n;
    check(`Demo Lab case '${c.id}': Reset → Run works end to end`, info.prog.length === info.n && info.prog.every(Boolean) && info.runId && info.decision && info.shown === info.decision && info.rows >= 10 && okMods,
      `${info.n} runs, ${info.mods} packs, ${(ms / 1000).toFixed(1)} s`);
    // events table vs scrubber markers
    const ev = await page.evaluate(() => {
      const D = window.VTDemo.state, v = D.viewer, r = D.result, bad = [];
      v.mods.forEach((m, i) => {
        const res = (r.case.kind === "sweep" ? [r.results.filter(x => x.design === r.decision.recommended)[0], r.results.filter(x => x.design === r.decision.recommended).slice(-1)[0]] : r.results)[i];
        v.markers.filter(k => k.side === m.side && k.kind === "block").forEach(k => {
          const row = document.querySelector(`#demo-evtable tr[data-design="${res.key}"][data-first]`);
          if (!row || Math.abs(+row.dataset.first - k.t) > 0.01) bad.push(`${m.side} block ${k.t.toFixed(2)}`);
        });
        v.markers.filter(k => k.side === m.side && k.kind === "end").forEach(k => {
          const row = document.querySelector(`#demo-evtable tr[data-design="${res.key}"][data-stop]`);
          if (!row || Math.abs(+row.dataset.stop - k.t) > 0.01) bad.push(`${m.side} end ${k.t.toFixed(2)}`);
        });
        const ticks = document.querySelectorAll(`.evtl .ev-tick[data-design="${res.key}"]`).length;
        if (ticks !== res.run.sim.events.length) bad.push(`${res.key} ticks ${ticks} vs ${res.run.sim.events.length}`);
      });
      return bad;
    });
    check(`'${c.id}': scrubber event markers match the events table times`, ev.length === 0, ev.slice(0, 3).join(" | "));
    if (shots) {
      await page.evaluate(() => window.VTDemo.state.viewer.seek(window.VTDemo.state.viewer.tmax * 0.6)); await wait(400);
      await shot(page, `10_case_${c.id}_3d.png`, "#demo-stage");
      if (c.id !== "featured") await shot(page, `11_case_${c.id}_full.png`);
    }
  }
  check("engine-busy loading indicator appears while the engine runs", busySeen);

  // featured again: three-pack checks
  await runCase("featured");
  const tp = await page.evaluate(async () => {
    const v = window.VTDemo.state.viewer, sl = ms => new Promise(r => setTimeout(r, ms)), out = { marker: [], colour: [] };
    for (const t of [0, 15, 30, 45, 60, 75, v.tmax]) {
      v.seek(t); await sl(120);
      v.mods.forEach(m => {
        const want = Math.max(0, Math.min(100, (m.shownT - 35) / 15 * 100)), got = parseFloat(v.root.querySelector(`.lg-bar i[data-side="${m.side}"]`).style.left);
        if (Math.abs(got - want) > 0.01) out.marker.push(`${t} ${m.side} ${got} vs ${want}`);
        m.cells.forEach(c => { const exp = window.VT3D.rampCss((c.userData.shownT - m.tmin) / 15).slice(1); if (c.material.color.getHexString() !== exp) out.colour.push(`${t} ${m.side}`); });
      });
    }
    out.n = v.mods.length; out.names = v.mods.map(m => m.name);
    return out;
  });
  check("three packs side by side: Passive sealed, Open forced air, Sealed + Al plate", tp.n === 3 && tp.names.join("|") === "Passive sealed|Open forced air|Sealed + Al plate", tp.names.join(", "));
  check("three-pack legend markers at (T − 35) / 15 for every pack", tp.marker.length === 0, tp.marker.slice(0, 2).join(" | "));
  check("colour vs temperature consistent across the three packs", tp.colour.length === 0, tp.colour.slice(0, 2).join(" | "));
  for (const w of [1440, 1280, 1084]) {
    await page.setViewportSize({ width: w, height: 900 }); await wait(500);
    const hid = await page.evaluate(async () => { const v = window.VTDemo.state.viewer; v.userMoved = false; v.resize(); v.seek(30); await new Promise(r => setTimeout(r, 300)); return v.hiddenCells(); });
    check(`three-pack view: no cells hidden at ${w} px`, hid === 0, `${hid}`);
    if (w === 1084) await shot(page, "12_demo_3d_1084.png", "#demo-stage");
  }
  await page.setViewportSize({ width: 1440, height: 900 }); await wait(400);
  await page.click("#demo-full"); await wait(900);
  const fsOk = await page.evaluate(async () => { const v = window.VTDemo.state.viewer; v.userMoved = false; v.resize(); v.seek(30); await new Promise(r => setTimeout(r, 400)); return { fs: !!document.fullscreenElement, hid: v.hiddenCells() }; });
  check("three-pack view: no cells hidden in full screen", fsOk.fs && fsOk.hid === 0, JSON.stringify(fsOk));
  if (fsOk.fs) { await shot(page, "13_demo_fullscreen.png"); await page.evaluate(() => document.exitFullscreen()); await wait(500); }
  await page.evaluate(() => { const v = window.VTDemo.state.viewer; v.userMoved = false; v.resize(); v.seek(60); });
  await wait(400);
  await shot(page, "02_demo_three_pack.png", "#demo-stage");
  await page.locator("#demo-table").scrollIntoViewIfNeeded();
  await shot(page, "03_demo_comparison.png", "#demo-table");
  await page.locator("#demo-radar").scrollIntoViewIfNeeded();
  await shot(page, "04_demo_radar_decision.png", ".demo-cmp");
  const cmp = await page.evaluate(() => {
    const r = window.VTDemo.state.result, best = row => [...document.querySelectorAll(`#demo-cmp tr[data-metric="${row}"] td`)].findIndex(td => td.dataset.best);
    const minPeak = r.results.reduce((a, x, i) => (x.peak_c < r.results[a].peak_c ? i : a), 0);
    return { peakBest: best("peak"), minPeak, radar: JSON.parse(document.getElementById("demo-radar").dataset.values || "[]"), feas: [...document.querySelectorAll('#demo-cmp tr[data-metric="feas"] td')].map(td => td.textContent.trim()) };
  });
  check("comparison: best value per row highlighted (peak row → lowest engine peak)", cmp.peakBest === cmp.minPeak, `col ${cmp.peakBest}`);
  check("feasibility shown as icon + text", cmp.feas.every(t => /^[✓⚠✗] (Passes|Fails)/.test(t)), cmp.feas.join(" | "));
  check("radar: three designs on six normalised axes", cmp.radar.length === 3 && cmp.radar.every(a => a.length === 6 && a.every(x => x >= 0 && x <= 1)));
  // deterministic decision, new run id
  const d1 = await page.evaluate(() => ({ t: window.VTDemo.state.result.decision.text, id: window.VTDemo.state.result.run_id }));
  await runCase("featured");
  const d2 = await page.evaluate(() => ({ t: window.VTDemo.state.result.decision.text, id: window.VTDemo.state.result.run_id }));
  check("decision text is deterministic (same inputs → same text, new run ID)", d1.t === d2.t && d1.id !== d2.id);
  check("decision text names the Baseline warning as specified", d1.t.includes("Baseline passes with warnings: it exceeds the 45 °C charge limit from 53 min and blocks regen."));
  // ambient override changes numbers and decision
  await page.evaluate(() => { const e = document.getElementById("demo-amb"); e.value = 42; e.dispatchEvent(new Event("input")); });
  await page.waitForFunction(() => { const r = window.VTDemo.state.result; return r && r.params.ambient_c === 42 && !window.VTDemo.state.busy; }, null, { timeout: 60000 });
  const d3 = await page.evaluate(() => ({ t: window.VTDemo.state.result.decision.text, peak: window.VTDemo.state.result.results[2].peak_c, card: document.getElementById("case-card").textContent }));
  check("Demo Lab ambient override changes the numbers and the decision text", d3.t !== d1.t && d3.card.includes("42 °C"), d3.t.slice(0, 90));
  await page.click("#demo-reset"); await runCase("featured");
  // paused frames identical on the demo viewer
  const same = await page.evaluate(async () => {
    const v = window.VTDemo.state.viewer; v.seek(70); await new Promise(r => setTimeout(r, 300));
    const a = v.renderer.domElement.toDataURL(); await new Promise(r => setTimeout(r, 700)); return a === v.renderer.domElement.toDataURL();
  });
  check("Demo Lab animations stop when paused or seeked (pixel-identical frames)", same);
  // controls: play/pause/replay/speed, screenshot, record, exports, PDF
  const ctl = await page.evaluate(async () => {
    const v = window.VTDemo.state.viewer, sl = ms => new Promise(r => setTimeout(r, ms));
    v.root.querySelector('[data-sp="3"]').click(); const sp = v.speed;
    v.replay(); await sl(400); const moving = v.t > 0 && v.playing; v.root.querySelector(".v3-play").click(); const paused = !v.playing;
    const png = v.snapshot(); const img = new Image(); img.src = png; await img.decode();
    let clip = 0, clipErr = "";
    try { const b = await v.record(1); clip = b.size; } catch (e) { clipErr = e.message; }
    v.root.querySelector('[data-sp="0.5"]').click();
    return { sp, moving, paused, png: png.startsWith("data:image/png"), imgH: img.height, canvasH: v.renderer.domElement.height, clip, clipErr };
  });
  check("play / pause / replay / speed controls work", ctl.sp === 3 && ctl.moving && ctl.paused);
  check("screenshot is a PNG of the 3D view with the legend strip", ctl.png && ctl.imgH > ctl.canvasH, `${ctl.imgH} px vs canvas ${ctl.canvasH}`);
  check("record clip produces a WebM via MediaRecorder", ctl.clip > 0, ctl.clipErr || `${ctl.clip} bytes`);
  for (const [btn, ext] of [["#demo-json", ".json"], ["#demo-csv", ".csv"], ["#demo-shot", ".png"]]) {
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click(btn)]);
    check(`export ${ext} downloads`, dl.suggestedFilename().endsWith(ext), dl.suggestedFilename());
    if (ext === ".json") { const j = JSON.parse(fs.readFileSync(await dl.path(), "utf8")); check("exported JSON has run ID, results and decision", !!j.run_id && j.results.length === 3 && !!j.decision.text); }
  }
  // one-page PDF summary through the print stylesheet
  await page.evaluate(() => { window.VTDemo.fillPrintSheet(); document.body.classList.add("print-demo"); });
  await page.emulateMedia({ media: "print" });
  const pdf = await page.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true });
  const pages = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;
  check("one-page PDF summary (print stylesheet)", pages === 1, `${pages} page(s), ${pdf.length} bytes`);
  if (shots) fs.writeFileSync(path.join(shots, "14_demo_summary.pdf"), pdf);
  if (shots) await page.screenshot({ path: path.join(shots, "14_demo_summary_print.png"), fullPage: true });
  await page.emulateMedia({ media: "screen" }); await page.evaluate(() => document.body.classList.remove("print-demo"));
  // open in full configurator
  await page.click("#demo-open");
  await page.waitForFunction(() => document.querySelector('.tab[data-tab="sim"]').classList.contains("active") && window.VoltTwin.state.lastRun.design.cooling === "sealed_plate" && window.VoltTwin.state.lastRun.preset.ambient_c === 35, null, { timeout: 30000 });
  check("Open in full configurator loads the case inputs and the recommended design", (await page.inputValue("#design")) === "option_c" && (await page.inputValue("#dcir")) === "25");
  check("the sidebar design never changed during Demo Lab runs", designBefore === "option_c");

  // ---------------------------------------------------------------- WP6: projector mode and guided demo
  await page.click("#projector");
  const pj = await page.evaluate(() => ({ on: document.body.classList.contains("projector"), ls: localStorage.getItem("vt-projector") }));
  await shot(page, "15_projector_mode.png");
  await page.reload(); await page.waitForSelector("#stop-reason", { timeout: 20000 });
  const pj2 = await page.evaluate(() => document.body.classList.contains("projector"));
  check("projector mode toggles and is remembered", pj.on && pj.ls === "1" && pj2);
  await page.click("#projector");
  await page.waitForFunction(() => document.getElementById("v3-status").textContent.startsWith("reference"), null, { timeout: 30000 });
  await page.click("#guided"); await wait(800);
  const g1 = await page.evaluate(() => ({ vis: !document.getElementById("tour").hidden, step: document.getElementById("tour").dataset.step, text: document.getElementById("tour-text").textContent, head: document.getElementById("headline").textContent, total: window.VTPresent.totalSeconds }));
  await shot(page, "16_guided_demo.png");
  await page.click("#tour-skip"); await wait(600);
  const g2 = await page.evaluate(() => document.getElementById("tour").dataset.step);
  await page.click("#tour-exit"); await wait(300);
  const g3 = await page.evaluate(() => document.getElementById("tour").hidden);
  check("guided demo: about 60 s, starts on the landing headline, Skip advances, Exit closes", g1.vis && g1.step === "1" && g1.text.includes(g1.head) && g2 === "2" && g3 && g1.total >= 55 && g1.total <= 65, `${g1.total} s`);

  check("works offline: no request left the local machine", external.length === 0, external.slice(0, 2).join(", "));
  check("no browser console errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await browser.close();
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} Demo Lab and final-build checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
