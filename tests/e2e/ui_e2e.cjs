/* Browser end-to-end test of both presets.
 * Usage: node tests/e2e/ui_e2e.cjs http://127.0.0.1:8000 [screenshot_dir]
 * Exits non-zero on any failed assertion or browser console error. */
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const base = process.argv[2] || "http://127.0.0.1:8000";
const shots = process.argv[3] || null;
const exportsDir = shots ? path.join(shots, "..", "exports") : null;
if (exportsDir) fs.mkdirSync(exportsDir, { recursive: true });
const external = [];
const results = [];
function check(name, cond, detail = "") {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const errors = [];
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", e => errors.push(String(e)));
  // Offline check: abort and record every request that is not to the local server.
  await page.route("**/*", route => {
    const u = new URL(route.request().url());
    if (["127.0.0.1", "localhost"].includes(u.hostname)) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  const save = async (dl, name) => { if (exportsDir) await dl.saveAs(path.join(exportsDir, name)); };
  const shot = async n => { if (shots) { await page.evaluate(() => { const t = document.getElementById("toast"); if (t) t.classList.remove("show"); }); await page.screenshot({ path: path.join(shots, n), fullPage: true }); } };
  const canvasInked = id => page.evaluate(id => {
    const c = document.getElementById(id); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let k = 3; k < d.length; k += 4) if (d[k] > 0) n++; return n;
  }, id);

  await page.goto(base + "/ui/");
  // ---- preset 1: two-wheeler discharge (auto-run on load)
  await page.waitForSelector("#stop-reason", { timeout: 20000 });
  const r1 = await page.getAttribute("#stop-reason", "data-reason");
  check("e2w: run finished with a named stop reason", !!r1, r1);
  check("e2w: ends on end-of-energy, not a safety trip", ["V_MIN_CUTOFF", "SOC_EMPTY", "DOD_LIMIT"].includes(r1), r1);
  for (const id of ["c-v", "c-i", "c-soc", "c-t"]) check(`e2w: chart ${id} drawn`, (await canvasInked(id)) > 500);
  const st1 = await page.evaluate(() => window.VoltTwin.state.lastRun);
  check("e2w: current goes both ways (discharge pulses and regen)", Math.max(...st1.sim.series.i_pack_a) > 60 && Math.min(...st1.sim.series.i_pack_a) < 0);
  check("e2w: constraint table rendered", (await page.locator("#checks tr[data-check]").count()) > 5);
  check("e2w: checks status shown", !!(await page.getAttribute("#check-status", "data-status")));
  check("e2w: opens on the selected design (Option C, sealed plate)", st1.design.cooling === "sealed_plate" && (await page.inputValue("#design")) === "option_c");
  check("e2w: plain-language verdict and 4 headline numbers shown", (await page.locator("#verdict .vhead").innerText()).length > 20 && (await page.locator("#kpis .kpi").count()) === 4);
  await page.waitForFunction(() => document.getElementById("v3-status").textContent.startsWith("reference:") || !!document.querySelector("#v3d .hint"), null, { timeout: 20000 });
  const v3 = await page.evaluate(() => ({ gl: window.VT3D && window.VT3D.supported(), mods: window.VT3D && window.VT3D.viewer ? window.VT3D.viewer.mods.length : 0 }));
  check("3D playback: current design and reference drawn (or WebGL fallback note shown)", v3.gl ? v3.mods === 2 : (await page.locator("#v3d .hint").count()) === 1, JSON.stringify(v3));
  await shot("01_e2w_simulation.png");

  // layout tab: editable thermistors
  await page.click("#tab-layout");
  const nBefore = (await page.evaluate(() => window.VoltTwin.state.sensors.length));
  await page.locator('circle.cell[data-i="1"][data-j="1"]').click();
  await page.waitForTimeout(600);
  const nAfter = (await page.evaluate(() => window.VoltTwin.state.sensors.length));
  check("layout: clicking a cell adds a thermistor", nAfter === nBefore + 1, `${nBefore} -> ${nAfter}`);
  await page.locator('circle.cell[data-i="1"][data-j="1"]').click();
  await page.waitForTimeout(600);
  check("layout: clicking again removes it", (await page.evaluate(() => window.VoltTwin.state.sensors.length)) === nBefore);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#layout-export")]);
  check("layout: export downloads JSON", dl.suggestedFilename().endsWith(".json"), dl.suggestedFilename());
  await save(dl, "e2w_layout.json");
  await shot("02_e2w_layout.png");

  // compare tab
  await page.click("#tab-compare");
  await page.click("#run-compare");
  await page.waitForSelector("#cmp tr[data-design]", { timeout: 30000 });
  const reco1 = await page.getAttribute("#recommendation", "data-reco");
  check("e2w compare: 4 designs compared", (await page.locator("#cmp tr[data-design]").count()) === 4);
  check("e2w compare: recommends the sealed Option C", reco1 === "option_c", reco1);
  check("e2w compare: Option A rejected for open-air cooling",
    (await page.locator('#cmp tr[data-design="option_a"]').innerText()).includes("AIS156_IPX7_COOLING"));
  check("e2w compare: Option B rejected for mass",
    (await page.locator('#cmp tr[data-design="option_b"]').innerText()).includes("MASS_CELLS_ONLY"));
  check("e2w compare: charging time shown for every design", (await page.locator("#cmp").innerText()).match(/\d+ \/ \d+/g)?.length >= 4);
  check("e2w compare: recommendation names the next bench step", (await page.locator("#recommendation").innerText()).includes("Next step"));
  await shot("03_e2w_compare.png");
  // robustness: Option C at 45 C ambient
  await page.selectOption("#robust-amb", "45");
  await page.click("#run-robust");
  await page.waitForSelector("#robust-summary", { timeout: 60000 });
  const rf = +(await page.getAttribute("#robust-summary", "data-feasible")), rc = +(await page.getAttribute("#robust-summary", "data-cases"));
  check("e2w robustness: 32-case grid at 45 C ran", rc === 32, `${rf}/${rc} feasible`);
  check("e2w robustness: shows design limits at 45 C (some cases fail)", rf < rc);
  if (shots) await page.locator("#robust-card").screenshot({ path: path.join(shots, "07_e2w_robustness_45C.png") });

  // exports
  const [d2] = await Promise.all([page.waitForEvent("download"), page.click("#export-csv")]);
  check("export: time-series CSV", d2.suggestedFilename().endsWith(".csv"), d2.suggestedFilename());
  await save(d2, "e2w_timeseries.csv");
  const [d3] = await Promise.all([page.waitForEvent("download"), page.click("#export-json")]);
  const p3 = await d3.path(); const j3 = JSON.parse(fs.readFileSync(p3, "utf8"));
  check("export: results JSON has mission result and comparison", !!j3.mission_result && !!j3.comparison);
  await save(d3, "e2w_results.json");
  const [d4] = await Promise.all([page.waitForEvent("download"), page.click("#export-compare")]);
  check("export: comparison CSV", d4.suggestedFilename().endsWith(".csv"));
  await save(d4, "e2w_comparison.csv");

  // ---- preset 2: solar charge + storage
  await page.click("#tab-sim");
  await page.click("#preset-solar");
  await page.waitForFunction(() => window.VoltTwin.state.lastRun && window.VoltTwin.state.lastRun.preset.key === "solar_storage", null, { timeout: 20000 });
  await page.waitForTimeout(300);
  const r2 = await page.getAttribute("#stop-reason", "data-reason");
  const st2 = await page.evaluate(() => window.VoltTwin.state.lastRun);
  check("solar: run finished with a named stop reason", !!r2, r2);
  check("solar: full 24 h day completed", r2 === "COMPLETED" && Math.abs(st2.sim.stop_time_s - 86400) < 1, `${r2}, ${st2.sim.stop_time_s} s`);
  check("solar: LFP 15S13P selected by the preset", st2.design.cell === "IFR26650-33A" && st2.design.series === 15);
  check("solar: battery charged (SOC rose above 90 %)", Math.max(...st2.sim.series.soc) > 0.9);
  check("solar: curtailment events logged", st2.sim.events.some(e => e.event === "CV_TAPER_COMPLETE"));
  for (const id of ["c-v", "c-i", "c-soc", "c-t"]) check(`solar: chart ${id} drawn`, (await canvasInked(id)) > 500);
  await shot("04_solar_simulation.png");
  await page.click("#tab-compare");
  await page.click("#run-compare");
  await page.waitForFunction(() => window.VoltTwin.state.lastCompare && window.VoltTwin.state.lastCompare.preset === "solar_storage", null, { timeout: 30000 });
  await page.waitForTimeout(300);
  const reco2 = await page.getAttribute("#recommendation", "data-reco");
  check("solar compare: recommends LFP Option B", reco2 === "option_b", reco2);
  await shot("05_solar_compare.png");
  await page.click("#run-robust");
  await page.waitForSelector("#robust-summary[data-reversals]", { timeout: 60000 });
  const rv = +(await page.getAttribute("#robust-summary", "data-reversals")), rn = +(await page.getAttribute("#robust-summary", "data-cases"));
  check("solar robustness: 288-case ranking check ran", rn === 288, `${rv} reversals`);
  if (shots) await page.locator("#robust-card").screenshot({ path: path.join(shots, "08_solar_robustness.png") });
  for (const [btn, name] of [["#export-csv", "solar_timeseries.csv"], ["#export-json", "solar_results.json"], ["#export-compare", "solar_comparison.csv"]]) {
    const [d] = await Promise.all([page.waitForEvent("download"), page.click(btn)]);
    await save(d, name);
  }
  check("solar: exports saved", true);

  // ---- assumptions tab
  await page.click("#tab-assume");
  const hb = await page.locator("#heat-bench").innerText();
  check("assumptions: heat benchmark shows 70.229 W, 87.084 W and 90.675 W",
    hb.includes("70.229") && hb.includes("87.084") && hb.includes("90.675"));
  check("assumptions: LFP reconciliation lists 3 cells + spec-mass row", (await page.locator("#lfp-recon tbody tr").count()) === 4);
  await shot("06_assumptions.png");

  // ---- brief & evidence tab
  await page.click("#tab-reqs");
  await page.waitForSelector("#req-table tr[data-req]", { timeout: 10000 });
  check("requirements: all 13 brief items mapped", (await page.locator("#req-table tr[data-req]").count()) === 13);
  await shot("09_brief_evidence.png");

  // ---- DCIR override reaches the engine
  await page.click("#tab-sim");
  await page.click("#preset-e2w");
  await page.waitForFunction(() => window.VoltTwin.state.lastRun.preset.key === "e2w_discharge", null, { timeout: 20000 });
  await page.evaluate(() => { document.getElementById("adv").open = true; });  // DCIR sits under Advanced inputs
  await page.fill("#dcir", "31");
  await page.waitForTimeout(700);
  const sizingTxt = await page.locator("#sizing").innerText();
  check("config: DCIR 31 mΩ gives 87.08 W at 1C in live sizing", sizingTxt.includes("87.08"), sizingTxt.match(/Joule heat at 1C[^\n]*\n?[^\n]*/)?.[0]);

  check("no browser console errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  check("offline: no request left the local machine", external.length === 0, external.slice(0, 3).join(" | "));
  await browser.close();
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} browser checks passed`);
  if (shots) fs.writeFileSync(path.join(shots, "..", "e2e_results.json"), JSON.stringify(results, null, 2));
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
