/* VoltTwin browser prototype. Every number shown comes from the FastAPI engineering core. */
(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const C = window.VTCharts;

  const STOP_INFO = {
    COMPLETED: ["ok", "Profile finished inside every limit"],
    CV_TAPER_COMPLETE: ["ok", "CC-CV charge finished (current tapered below C/20)"],
    V_MIN_CUTOFF: ["energy", "Cell voltage reached the datasheet minimum (end of usable energy)"],
    V_MAX_CUTOFF: ["energy", "Cell voltage reached the datasheet maximum during charge"],
    SOC_EMPTY: ["energy", "Model capacity exhausted (SOC 0 %)"],
    DOD_LIMIT: ["energy", "Usable window used up (SOC reached the 10 % DoD floor)"],
    SOC_FULL: ["energy", "Model capacity full (SOC 100 %)"],
    OVERCURRENT_DISCHARGE: ["safety", "Discharge current above the datasheet continuous limit"],
    OVERCURRENT_CHARGE: ["safety", "Charge current above the datasheet maximum"],
    T_MAX_DISCHARGE: ["safety", "Cell above the discharge temperature limit"],
    T_MIN_DISCHARGE: ["safety", "Cell below the discharge temperature limit"],
    T_MAX_CHARGE: ["safety", "Cell above the charge temperature limit"],
    T_MIN_CHARGE: ["safety", "Cell below the charge temperature limit"],
  };
  const FAIL_SHORT = { CHARGE_STANDARD_0P5C: "0.5C charge stopped (T > 45 °C)", SIM_SAFETY_STOP: "safety stop in mission",
    SIM_PEAK_TEMPERATURE: "peak temperature" };
  // Design names, tags, the default design per scenario and the recommended design come from the backend
  // (GET /designs, GET /presets): volttwin/designs.py and volttwin/presets.py are the single source.
  const dn = k => (S.designs && S.designs.designs[k]) || { name: k, tag: "", short: k };
  const DESIGN_NAMES = new Proxy({}, { get: (_, k) => S.designs && S.designs.designs[k] });
  const nameTag = k => `${esc(dn(k).name)} <span class="tag">${esc(dn(k).tag)}</span>`;
  const configOf = d => (d.label || "").split(":").slice(1).join(":").trim().split(",")[0];  // e.g. "13S9P NMC 50E"
  const recoKey = mission => (S.designs && S.designs.recommended[mission]) || Object.keys(S.designs.designs)[0];
  const BASIS_CLS = { datasheet: "datasheet", physics: "derived", ais156_advisory: "vendor", project_rule: "assumed" };
  const WEIGHT_LABELS = { wh_per_kg: "Delivered Wh/kg", thermal_margin: "Thermal margin", life_years: "Life (years)",
    cost_per_kwh: "Cost per kWh", served_fraction: "Load served" };

  const S = {
    preset: null, cells: {}, presets: {}, cooling: {}, designs: null, ref: null, others: {},
    lastRun: null, lastCompare: null, sensors: null, custom: [], weights: {}, cost: null,
    chosen: {},  // design last used in each scenario; restored when the user comes back to it
  };

  // ------------------------------------------------------------------ helpers
  async function api(path, body) {
    const res = await fetch(path, body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail ? (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail)) : res.statusText);
    return data;
  }
  function toast(msg) {
    const t = $("toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), 3200);
  }
  const f = (v, d = 1) => (v === null || v === undefined || !isFinite(v)) ? "–" : Number(v).toFixed(d);
  const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const chip = (cls, text) => `<span class="chip ${cls}">${esc(text)}</span>`;
  const badge = kind => `<span class="badge ${kind}">${esc(kind)}</span>`;
  function download(name, text, type) {
    const blob = text instanceof Blob ? text : new Blob([text], { type });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

  function config() {
    const dcir = $("dcir").value.trim(), amb = $("ambient").value.trim();
    return {
      cell: $("cell").value, series: +$("series").value, parallel: +$("parallel").value,
      layout: $("layout").value, gap_mm: +$("gap").value, cooling: $("cooling").value,
      ambient_c: amb === "" ? null : +amb,
      cell_overrides: dcir === "" ? null : { dcir_mohm: +dcir },
      active_parallel_protection: $("app").checked,
    };
  }

  // ------------------------------------------------------------------ init
  async function init() {
    const [cells, presets, cooling, designs] = await Promise.all([api("/cells"), api("/presets"), api("/cooling-presets"), api("/designs")]);
    cells.forEach(c => { S.cells[c.key] = c; });
    S.presets = presets; S.cooling = cooling; S.designs = designs;
    S.cost = JSON.parse(JSON.stringify(designs.cost_defaults));
    $("cell").innerHTML = cells.map(c => `<option value="${esc(c.key)}">${esc(c.name)} (${c.chemistry})</option>`).join("");
    $("cooling").innerHTML = Object.entries(cooling).map(([k, v]) => `<option value="${esc(k)}">${esc(k)}: ${esc(v.label)}</option>`).join("");
    renderDesignSelect();
    bindUI();
    applyPreset("e2w_discharge");
    loadReconciliation();
    syncWhatIf();
    if (window.VTDemo) window.VTDemo.init();
    await runMission();
  }

  const DESIGN_FIELDS = ["cell", "series", "parallel", "cooling", "layout", "gap"];
  function currentDesignFields() { const o = {}; DESIGN_FIELDS.forEach(id => { o[id] = $(id).value; }); return o; }
  function designLabelOf(o) {
    const k = matchDesign({ cell: o.cell, series: +o.series, parallel: +o.parallel, cooling: o.cooling });
    return k === "custom" ? `custom ${o.series}S${o.parallel}P (${o.cooling})` : `${dn(k).name} (${dn(k).tag})`;
  }
  // The design only changes when the user picks one. A scenario visited for the first time opens on its
  // recommended design, and the sidebar says so and offers the previous design back.
  function applyPreset(p) {
    const prev = S.preset && $("cell").value ? currentDesignFields() : null;
    if (prev && S.preset) S.chosen[S.preset] = prev;
    S.preset = p;
    document.querySelectorAll(".seg").forEach(b => b.classList.toggle("active", b.dataset.preset === p));
    const d = S.designs.designs[S.presets[p].default_design], keep = S.chosen[p];
    if (keep) {
      DESIGN_FIELDS.forEach(id => { $(id).value = keep[id]; });
      $("auto-note").hidden = true;
    } else {
      $("cell").value = d.cell; $("series").value = d.series; $("parallel").value = d.parallel; $("cooling").value = d.cooling;
      const name = designLabelOf(currentDesignFields());
      const back = prev && designLabelOf(prev) !== name ? prev : null;
      $("auto-note").hidden = false;
      $("auto-note").innerHTML = `<b>Auto-selected ${esc(name)}</b>: the recommended design for this scenario (ranking in 2 · Why this design). Pick any other design above.`
        + (back ? ` <button type="button" class="linkbtn" id="auto-back">Switch to ${esc(designLabelOf(back))}</button>` : "");
      if (back) $("auto-back").addEventListener("click", async () => {
        DESIGN_FIELDS.forEach(id => { $(id).value = back[id]; }); $("auto-note").hidden = true;
        S.sensors = null; syncDesignSelect(); renderCellParams(); refreshSizing(); await runMission();
      });
    }
    $("ambient").value = ""; $("ambient").placeholder = `${S.presets[p].ambient_c} (preset)`; syncWhatIf();
    $("preset-desc").textContent = S.presets[p].description;
    S.sensors = null; S.weights = { ...S.designs.weights[S.presets[p].mission] };
    renderDesignSelect(); syncDesignSelect();
    renderWeights(); renderCosts(); refreshSizing(); renderCellParams();
    $("recommendation").className = "reco muted"; $("recommendation").textContent = "Run the comparison for the selected mission.";
    $("compare-table").innerHTML = ""; $("compare-bars").innerHTML = "";
    $("robust-amb-wrap").style.display = S.presets[p].mission === "e2w" ? "" : "none";
    $("robust").dataset.done = "";
  }

  function renderDesignSelect() {
    if (!S.designs) return;
    const rk = recoKey(S.presets[S.preset] ? S.presets[S.preset].mission : "e2w");
    $("design").innerHTML = Object.entries(S.designs.designs).map(([k, d]) =>
      `<option value="${esc(k)}">${k === rk ? "★ " : ""}${esc(dn(k).name)} (${esc(dn(k).tag)}) · ${esc(configOf(d))}${k === rk ? " · recommended" : ""}</option>`).join("")
      + `<option value="custom">Custom (edited below)</option>`;
  }
  function matchDesign(c) {
    const hit = Object.entries(S.designs.designs).find(([, d]) => d.cell === c.cell && d.series === c.series && d.parallel === c.parallel && d.cooling === c.cooling);
    return hit ? hit[0] : "custom";
  }
  function syncDesignSelect() { $("design").value = matchDesign(config()); }
  function designName(r) {
    const k = matchDesign({ cell: r.design.cell, series: r.design.series, parallel: r.design.parallel, cooling: r.design.cooling });
    if (k === "custom") return { short: `This custom design (${r.design.series}S${r.design.parallel}P)`, name: `Custom ${r.design.series}S${r.design.parallel}P`, tag: "custom", key: k };
    const label = S.designs.designs[k].label;
    return { short: dn(k).name, name: dn(k).name, tag: dn(k).tag, full: label, key: k };
  }

  function bindUI() {
    DESIGN_FIELDS.forEach(id => $(id).addEventListener("input", () => { $("auto-note").hidden = true; }));
    $("design").addEventListener("change", async () => {
      const d = S.designs.designs[$("design").value]; if (!d) return;
      $("auto-note").hidden = true;
      $("cell").value = d.cell; $("series").value = d.series; $("parallel").value = d.parallel; $("cooling").value = d.cooling;
      S.sensors = null; renderCellParams(); refreshSizing(); await runMission();
    });
    ["cell", "series", "parallel", "cooling"].forEach(id => $(id).addEventListener("input", syncDesignSelect));
    $("show-tags").addEventListener("change", e => $("sizing").classList.toggle("tags", e.target.checked));
    $("vi-detail").addEventListener("toggle", () => { if ($("vi-detail").open && S.lastRun) renderCharts(S.lastRun); });
    // Re-clicking the active scenario only re-runs it; it never resets the design.
    document.querySelectorAll(".seg").forEach(b => b.addEventListener("click", async () => {
      if (b.dataset.preset !== S.preset) applyPreset(b.dataset.preset);
      await runMission();
    }));
    document.querySelectorAll(".tab").forEach(b => b.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach(x => x.classList.toggle("active", x === b));
      document.querySelectorAll(".panel").forEach(x => x.classList.toggle("active", x.id === "panel-" + b.dataset.tab));
      if (b.dataset.tab === "sim" && S.lastRun) renderCharts(S.lastRun);
      if (b.dataset.tab === "compare" && S.lastCompare) renderCompareBars(S.lastCompare);
      if (b.dataset.tab === "reqs") loadRequirements();
      if (b.dataset.tab === "demo" && window.VTDemo) window.VTDemo.refresh();
      if (b.dataset.tab === "sim" && S.lastRun) { renderSankey(S.lastRun); if (window.VT3D && window.VT3D.viewer) updateDash(window.VT3D.viewer.t); }
    }));
    const sizingDeb = debounce(refreshSizing, 200);
    ["cell", "series", "parallel", "layout", "gap", "dcir"].forEach(id => $(id).addEventListener("input", () => {
      if (["series", "parallel", "layout"].includes(id)) S.sensors = null;
      if (id === "cell") renderCellParams();
      sizingDeb();
    }));
    $("run").addEventListener("click", runMission);
    $("layout-rerun").addEventListener("click", runMission);
    $("sensors-reset").addEventListener("click", () => { S.sensors = null; runMission(); });
    $("run-compare").addEventListener("click", runCompare);
    $("run-robust").addEventListener("click", runRobust);
    $("add-custom").addEventListener("click", () => {
      const c = config();
      S.custom.push({ key: `custom_${S.custom.length + 1}`, label: `Custom: ${c.series}S${c.parallel}P ${c.cell}, ${c.cooling}`,
        cell: c.cell, series: c.series, parallel: c.parallel, cooling: c.cooling });
      renderCustom(); toast("Added to the comparison. Press Run comparison.");
    });
    $("export-json").addEventListener("click", exportJSON);
    $("export-csv").addEventListener("click", exportCSV);
    $("export-compare").addEventListener("click", exportCompareCSV);
    $("layout-export").addEventListener("click", exportLayout);
    $("layout-import").addEventListener("change", importLayout);
    window.addEventListener("resize", debounce(() => { if (S.lastRun) renderCharts(S.lastRun); if (S.lastCompare) renderCompareBars(S.lastCompare); }, 150));
  }

  // ------------------------------------------------------------------ sizing
  async function refreshSizing() {
    const c = config();
    try {
      const s = await api("/pack/size", { cell: c.cell, series: c.series, parallel: c.parallel, cell_gap_mm: c.gap_mm,
        layout: c.layout, cell_overrides: c.cell_overrides });
      const rows = [
        ["Nominal / max / min", `${f(s.v_nom.value)} / ${f(s.v_max.value)} / ${f(s.v_min.value)} V`, "derived"],
        ["Capacity", `${f(s.capacity_ah.value)} Ah`, "derived"],
        ["Energy nameplate / usable", `${f(s.energy_nom_wh.value, 0)} / ${f(s.energy_usable_wh.value, 0)} Wh`, "derived"],
        ["Continuous current", `${f(s.i_dis_cont_a.value)} A (${f(s.c_rate_dis_cont.value)}C)`, "derived"],
        ["Max charge", `${f(s.i_charge_max_a.value)} A`, "derived"],
        ["Cell R (eff.) / pack R", `${f(s.r_cell_eff_mohm.value)} / ${f(s.r_pack_mohm.value)} mΩ`, "assumed"],
        ["Joule heat at 1C", `${f(s.joule_heat_1c_w.value, 2)} W`, "derived"],
        ["Cells / pack mass", `${f(s.mass_cells_kg.value, 2)} / ${f(s.mass_pack_kg.value, 2)} kg`, "assumed"],
        ["L × W × H", `${f(s.length_mm.value, 0)} × ${f(s.width_mm.value, 0)} × ${f(s.height_mm.value, 0)} mm`, "derived"],
        ["Core volume", `${f(s.core_volume_l.value, 2)} L`, "derived"],
        ["Busbar (Cu, 3 A/mm²)", `${f(s.busbar_area_mm2.value)} mm²`, "assumed"],
      ];
      $("sizing").innerHTML = rows.map(r => `<dt>${esc(r[0])} ${badge(r[2])}</dt><dd>${esc(r[1])}</dd>`).join("");
    } catch (e) { $("sizing").innerHTML = `<dt class="muted">${esc(e.message)}</dt><dd></dd>`; }
  }

  // ------------------------------------------------------------------ mission
  async function runMission() {
    const btn = $("run"); btn.disabled = true; btn.textContent = "Running…";
    document.body.classList.add("engine-busy");
    try {
      const c = config();
      const body = { ...c, preset: S.preset, thermistors: S.sensors, cost: costPayload() };
      const r = await cachedRun(body);
      S.lastRun = r; S.sensors = r.layout.thermistors.map(t => ({ i: t.i, j: t.j, role: t.role }));
      if (!S.ref || S.ref.forBody !== refBodyKey(r, body)) S.ref = null;
      renderVerdict(r); renderStatus(r); renderCharts(r); renderChecks(r); renderEvents(r); renderLayout(r.layout);
      refreshSizing();
      await loadContext(r, body);
    } catch (e) { toast("Run failed: " + e.message); }
    finally { btn.disabled = false; btn.textContent = "Run mission"; if (!(window.VTDemo && window.VTDemo.state.busy)) document.body.classList.remove("engine-busy"); }
  }

  function stopChip(reason) {
    const [cls, txt] = STOP_INFO[reason] || ["warn", reason];
    return { html: chip(cls === "ok" ? "ok" : cls, reason), text: txt, cls };
  }

  function renderStatus(r) {
    const sm = r.sim.summary, k = r.kpi, st = stopChip(r.sim.stop_reason);
    const dur = r.sim.stop_time_s;
    const durTxt = dur > 3 * 3600 ? `${f(dur / 3600, 1)} h` : `${f(dur / 60, 1)} min`;
    const ck = r.checks;
    const ckCls = ck.status === "REJECTED" ? "fail" : ck.status === "PASS" ? "pass" : "warn";
    let kpis = "";
    if (r.preset.mission === "e2w") {
      kpis = `<div class="stat"><b>${f(k.delivered_wh, 0)} Wh</b><span>delivered</span></div>
              <div class="stat"><b>~${f(k.indicative_range_km, 0)} km</b><span>range at 30 Wh/km (assumed)</span></div>
              <div class="stat"><b>${k.regen_or_charge_blocked}</b><span>regen blocked (hot)</span></div>`;
    } else {
      kpis = `<div class="stat"><b>${f(k.load_served_ah, 1)} / ${f(k.load_demand_ah, 1)} Ah</b><span>load served / demand</span></div>
              <div class="stat"><b>${k.curtailed_intervals}</b><span>solar curtailed (15-min slots)</span></div>
              <div class="stat"><b>${k.load_shed_events}</b><span>load-shed events</span></div>`;
    }
    $("statusbar").innerHTML = `
      <div class="stat"><b>${st.html}</b><span>${esc(st.text)}</span></div>
      <div class="stat"><b>${durTxt}</b><span>run length</span></div>
      ${kpis}
      <div class="stat"><b>${f(sm.t_cell_peak_c)} °C</b><span>peak cell, lumped</span></div>
      <div class="stat"><b>${f(r.layout.t_hottest_c)} °C</b><span>hottest cell, 2D screen</span></div>
      <div class="stat"><b>${f(sm.soc_end * 100, 0)} %</b><span>SOC at end</span></div>
      <div class="stat"><b>${k.charge_time_std_min ? f(k.charge_time_std_min, 0) + " min" : chip("fail", r.charge.standard_0p5c.stop_reason)}</b><span>0.5C charge 10→100 %</span></div>
      <div class="stat"><b>${k.charge_time_fast_min ? f(k.charge_time_fast_min, 0) + " min" : chip("warn", r.charge.fast_1c.stop_reason)}</b><span>1C fast charge</span></div>
      <div class="stat"><b id="compute-ms">${f(r.compute_ms, 0)} ms</b><span>engine compute time</span></div>
      <div class="stat"><b>${chip(ckCls, ck.status)}</b><span>${ck.n_fail} failed · ${ck.n_warn} warning${ck.n_warn === 1 ? "" : "s"}</span></div>`;
  }

  // Inline sparkline (shape only, no numbers): current design in colour, reference in grey.
  function spark(cur, refs, label) {
    const all = cur.concat(refs); if (!all.length) return "";
    const W = 120, H = 24, xs = all.flatMap(a => [a[0][0], a[0][a[0].length - 1]]), ys = all.flatMap(a => a[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const path = ([tx, ty]) => { const n = tx.length, st = Math.max(1, Math.floor(n / 60)); let d = "";
      for (let i = 0; i < n; i += st) d += `${d ? "L" : "M"}${((tx[i] - x0) / ((x1 - x0) || 1) * W).toFixed(1)},${(H - 2 - (ty[i] - y0) / ((y1 - y0) || 1) * (H - 4)).toFixed(1)}`;
      return d; };
    return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}"><title>${esc(label)}${refs.length ? " (grey: reference)" : ""}</title>`
      + refs.map(a => `<path d="${path(a)}" fill="none" stroke="var(--muted)" stroke-width="1.2" stroke-dasharray="3 2" vector-effect="non-scaling-stroke"/>`).join("")
      + cur.map(a => `<path d="${path(a)}" fill="none" stroke="var(--accent)" stroke-width="1.8" vector-effect="non-scaling-stroke"/>`).join("") + "</svg>";
  }

  // Plain-language verdict and four headline numbers, each next to its limit.
  function renderVerdict(r) {
    const sm = r.sim.summary, k = r.kpi, ck = r.checks, st = stopChip(r.sim.stop_reason);
    const e2w = r.preset.mission === "e2w", nm = designName(r);
    const dur = r.sim.stop_time_s, durTxt = dur > 3 * 3600 ? `${f(dur / 3600, 0)}-hour` : `${f(dur / 60, 0)}-minute`;
    const ckCls = ck.status === "REJECTED" ? "fail" : ck.status === "PASS" ? "pass" : "warn";
    const fails = ck.findings.filter(x => x.severity === "fail"), warns = ck.findings.filter(x => x.severity === "warn");
    const shortMsg = x => FAIL_SHORT[x.id] || x.message.split(/ \(|\. /)[0];
    let cls, badgeTxt, head;
    if (ck.status === "REJECTED") {
      cls = "fail"; badgeTxt = "✗ Fails the brief";
      head = `${nm.short} does not meet the brief: ${fails.length} check${fails.length === 1 ? "" : "s"} failed.`;
    } else if (st.cls === "safety") {
      cls = "fail"; badgeTxt = "✗ Safety stop";
      head = `${nm.short} stopped early after ${f(dur / 60, 0)} minutes: ${st.text.toLowerCase()}.`;
    } else {
      cls = "ok"; badgeTxt = "✓ Meets the brief";
      head = e2w ? `${nm.short} completes the ${durTxt} ride with no failed checks.`
                 : `${nm.short} runs the full ${durTxt} solar day with no failed checks.`;
    }
    // Headline built only from this run and the reference run (same inputs): peak delta, check result, range.
    const ref = S.ref && S.lastRun === r ? S.ref : null;
    if (ref) {
      const dT = (Math.round(sm.t_cell_peak_c * 10) - Math.round(ref.run.sim.summary.t_cell_peak_c * 10)) / 10;
      const rn = `${dn(ref.key).name} (${dn(ref.key).tag})`;
      const dTxt = dT === 0 ? `same peak temperature as ${rn}` : `${Math.abs(dT).toFixed(1)} K ${dT < 0 ? "cooler" : "hotter"} than ${rn} at peak`;
      const [rc] = resultOf(r);
      const cTxt = fails.length ? `fails ${fails.length} check${fails.length === 1 ? "" : "s"}` : rc === "warn" ? "passes with warnings" : st.cls === "safety" ? "safety stop" : warns.length ? "no failed checks" : "passes all checks";
      const tail = e2w ? `~${f(k.indicative_range_km, 0)} km range` : `${f(k.load_served_ah, 0)} of ${f(k.load_demand_ah, 0)} Ah load served`;
      head = `${nm.name}: ${dTxt} · ${cTxt} · ${tail}`;
    }
    const sub = [];
    if (st.cls !== "safety") sub.push(`Stopped normally: ${st.text.charAt(0).toLowerCase() + st.text.slice(1)}.`);
    if (fails.length) sub.push(`Failed: ${fails.map(shortMsg).join("; ")}.`);
    if (e2w && k.regen_or_charge_blocked > 0) {
      sub.push(`The BMS blocked regen ${k.regen_or_charge_blocked} times because the cells were above the ${S.cells[r.design.cell].params.t_charge_max_c.value} °C charge limit.`);
      if (cls === "ok") cls = "warn";
    }
    if (warns.length) sub.push(`${warns.length} advisory warning${warns.length === 1 ? "" : "s"}: ${warns.map(shortMsg).join("; ")}.`);
    const el = $("verdict"); el.className = "verdict " + cls;
    el.innerHTML = `${chip(cls === "fail" ? "fail" : "pass", badgeTxt).replace('class="chip', 'class="chip vbadge')}
      <div><p class="vhead" id="headline">${esc(head)}</p><p class="vsub">${esc(sub.join(" "))}</p>
      <div class="codes">${nm.full ? esc(nm.full) + " · " : ""}${nm.tag ? `<span class="tag">${esc(nm.tag)}</span> · ` : ""}engine codes:
        <span id="stop-reason" data-reason="${esc(r.sim.stop_reason)}">${st.html}</span>
        <span id="check-status" data-status="${esc(ck.status)}">${chip(ckCls, ck.status)}</span></div></div>`;

    const p = S.cells[r.design.cell].params, tDis = p.t_dis_max_c.value, tChg = p.t_charge_max_c.value;
    const peak = sm.t_cell_peak_c, hot = r.layout.t_hottest_c;
    const tCls = peak >= tDis ? "fail" : peak >= tChg ? "warn" : "ok";
    const tLim = tCls === "ok" ? `Limit ${tDis} °C ✓ · ${f(tDis - peak, 0)} K margin · hotspot ${f(hot)} °C`
      : `Above the ${tChg} °C charge limit${e2w ? `: regen blocked ${k.regen_or_charge_blocked}×` : ""} · 2D hotspot ${f(hot)} °C`;
    const rk = ref ? ref.run.kpi : null, rName = ref ? dn(ref.key).name.toLowerCase() : "";
    // difference of the two displayed (rounded) values; lowerBetter flips the colour
    const delta = (a, b, d, unit, lowerBetter) => {
      if (!ref || a === null || b === null || a === undefined || b === undefined || !isFinite(a) || !isFinite(b)) return "";
      const m = Math.pow(10, d), dv = (Math.round(a * m) - Math.round(b * m)) / m;
      if (dv === 0) return `<span class="dl same" data-delta="0">same as ${esc(rName)}</span>`;
      const better = lowerBetter ? dv < 0 : dv > 0;
      return `<span class="dl ${better ? "better" : "worse"}" data-delta="${dv.toFixed(d)}">${dv > 0 ? "+" : "−"}${Math.abs(dv).toFixed(d)} ${unit} vs ${esc(rName)}</span>`;
    };
    const tile = (v, label, lim, lc = "", dl = "", sp = "") => `<div class="kpi"><b>${v}</b>${dl}<span class="kl">${esc(label)}</span><span class="lim ${lc}">${esc(lim)}</span>${sp}</div>`;
    const usable = r.sizing && r.sizing.energy_usable_wh ? r.sizing.energy_usable_wh.value : null;
    const ss = r.sim.series, rs = ref ? ref.run.sim.series : null;
    const cumWh = se => { const o = [0]; for (let i = 1; i < se.t_s.length; i++) o.push(o[i - 1] + Math.max(0, se.v_pack_v[i] * se.i_pack_a[i]) * (se.t_s[i] - se.t_s[i - 1]) / 3600); return o; };
    let html;
    if (e2w) {
      const fc = r.charge.fast_1c, rPeak = ref ? ref.run.sim.summary.t_cell_peak_c : null;
      html = tile(`~${f(k.indicative_range_km, 0)} km`, "Range per charge", "at 30 Wh/km (assumed)", "", delta(k.indicative_range_km, rk && rk.indicative_range_km, 0, "km"),
          spark([[ss.t_s, ss.soc]], rs ? [[rs.t_s, rs.soc]] : [], "SOC over the ride"))
        + tile(`${f(peak)} °C`, "Peak cell temperature", tLim, tCls, delta(peak, rPeak, 1, "K", true),
          spark([[ss.t_s, ss.t_cell_c]], rs ? [[rs.t_s, rs.t_cell_c]] : [], "Cell temperature over the ride"))
        + tile(`${Number(f(k.delivered_wh, 0)).toLocaleString("en-IN")} Wh`, "Energy delivered", usable ? `of ${Number(f(usable, 0)).toLocaleString("en-IN")} Wh usable (90 % window)` : "", "",
          delta(k.delivered_wh, rk && rk.delivered_wh, 0, "Wh"), spark([[ss.t_s, cumWh(ss)]], rs ? [[rs.t_s, cumWh(rs)]] : [], "Discharge energy over the ride"))
        + (k.charge_time_fast_min
          ? tile(`${f(k.charge_time_fast_min, 0)} min`, "1C fast charge 10→100 %", `Peak ${f(fc.t_peak_c)} °C ${fc.t_peak_c < tChg ? "✓" : "(above charge limit)"}`, fc.t_peak_c < tChg ? "ok" : "warn",
            delta(k.charge_time_fast_min, rk && rk.charge_time_fast_min, 0, "min", true))
          : tile("Stopped", "1C fast charge 10→100 %", (STOP_INFO[fc.stop_reason] || ["", fc.stop_reason])[1], "fail"));
    } else {
      const unserved = Math.max(0, k.load_demand_ah - k.load_served_ah);
      html = tile(`${f(k.load_served_ah, 0)} / ${f(k.load_demand_ah, 0)} Ah`, "Load served / demand", unserved < 0.05 ? "Whole load served ✓" : `${f(unserved, 1)} Ah not served`, unserved < 0.05 ? "ok" : "warn")
        + tile(`${f(peak)} °C`, "Peak cell temperature", tLim, tCls, delta(peak, ref ? ref.run.sim.summary.t_cell_peak_c : null, 1, "K", true),
          spark([[ss.t_s, ss.t_cell_c]], rs ? [[rs.t_s, rs.t_cell_c]] : [], "Cell temperature over the day"))
        + tile(`${k.curtailed_intervals}`, "Solar slots curtailed (15 min)", "BMS holds back charge when full or hot")
        + (k.charge_time_std_min ? tile(`${f(k.charge_time_std_min, 0)} min`, "0.5C charge 10→100 %", "Standard charge", "ok")
          : tile("Stopped", "0.5C charge 10→100 %", (STOP_INFO[r.charge.standard_0p5c.stop_reason] || ["", r.charge.standard_0p5c.stop_reason])[1], "fail"));
    }
    $("kpis").innerHTML = html;
  }

  // ------------------------------------------------------------------ 3D playback
  const COOL_SHORT = { sealed_plate: "sealed aluminium plate, no fan", passive: "sealed, natural convection",
    forced_air: "open forced air (fan)", forced_air_high: "open forced air, high flow" };
  const runCache = new Map();
  async function cachedRun(body) {
    const k = JSON.stringify(body); let rr = runCache.get(k);
    if (!rr) { rr = await api("/mission/run", body); runCache.set(k, rr); if (runCache.size > 40) runCache.delete(runCache.keys().next().value); }
    return rr;
  }
  const designBody = (body, d) => ({ ...body, cell: d.cell, series: d.series, parallel: d.parallel, cooling: d.cooling, thermistors: null });
  function refKeyFor(r) { const cur = designName(r); return cur.key === "baseline" ? recoKey(r.preset.mission) : "baseline"; }
  function refBodyKey(r, body) { return JSON.stringify(designBody(body, S.designs.designs[refKeyFor(r)])); }
  // Reference run (Baseline, or the recommended design when Baseline is current) and every listed design under the
  // same inputs, so the headline, strip, chart overlay and 3D view all compare like with like.
  async function loadContext(r, body) {
    const refKey = refKeyFor(r), cur = designName(r);
    try {
      $("v3-status").textContent = "loading reference run…";
      const keys = Object.keys(S.designs.designs);
      const runs = await Promise.all(keys.map(k => k === cur.key ? Promise.resolve(r) : cachedRun(designBody(body, S.designs.designs[k]))));
      if (S.lastRun !== r) return;  // a newer run started meanwhile
      S.others = Object.fromEntries(keys.map((k, i) => [k, runs[i]]));
      S.ref = { key: refKey, run: S.others[refKey], forBody: refBodyKey(r, body) };
      renderVerdict(r); renderCharts(r); renderStrip(r); render3D(r); renderSankey(r);
      if (!S.countedUp) { S.countedUp = true; countUp(); } else window.VoltTwin.countupDone = true;
    } catch (e) { $("v3-status").textContent = "reference run unavailable: " + e.message; }
  }

  function stopText(run) { const t = (STOP_INFO[run.sim.stop_reason] || ["", run.sim.stop_reason])[1]; return `${t.charAt(0).toLowerCase() + t.slice(1)} (${run.sim.stop_reason})`; }
  function render3D(r) {
    const st = $("v3-status");
    if (!window.VT3D || !window.VT3D.supported()) {
      $("v3d").innerHTML = '<p class="hint">3D view needs WebGL, which this browser has turned off. Every number above is unaffected.</p>';
      return;
    }
    if (!S.ref) return;
    const cur = designName(r), mission = r.preset.mission, rr = S.ref.run, rk = S.ref.key;
    const side = (run, name, tag) => ({ run, name, tag, sub: COOL_SHORT[run.design.cooling] || run.design.cooling, stopText: stopText(run),
      cellH: S.cells[run.design.cell].params.height_mm.value, tChg: S.cells[run.design.cell].params.t_charge_max_c.value });
    const v = window.VT3D.show($("v3d"), { e2w: mission === "e2w", ambient: r.preset.ambient_c,
      current: side(r, cur.name, cur.tag), reference: side(rr, dn(rk).name, dn(rk).tag) });
    v.onTime = syncCursors;
    st.textContent = `reference: ${dn(rk).name} (${dn(rk).tag}) · ${configOf(S.designs.designs[rk])}`;
  }
  // Vertical cursor on every chart at the 3D playhead (run time in minutes).
  function syncCursors(tMin) {
    const r = S.lastRun; if (!r) return;
    updateDash(tMin);
    const xv = r.sim.stop_time_s > 3 * 3600 ? tMin / 60 : tMin;
    ["c-t", "c-soc", "c-v", "c-i"].forEach(id => C.cursor($(id), xv));
  }

  // Short reason for a design's result, from its checks and events.
  function reasonOf(run) {
    const ck = run.checks, fails = ck.findings.filter(x => x.severity === "fail");
    const tChg = S.cells[run.design.cell].params.t_charge_max_c.value;
    if (fails.length) {
      const m = fails.find(x => x.id === "MASS_PACK") || fails.find(x => x.id === "MASS_CELLS_ONLY");
      if (m) return `Too heavy: ${f(m.value, 1)} kg vs the ${f(m.limit, 0)} kg target`;
      if (fails.some(x => x.id === "AIS156_IPX7_COOLING")) return "Open air over the cells cannot be sealed to IPX7";
      return fails.map(x => FAIL_SHORT[x.id] || x.message.split(/ \(|\. /)[0]).join("; ");
    }
    const t45 = firstAbove(run, tChg), nb = run.kpi.regen_or_charge_blocked;
    if (t45 !== null) return `Above the ${tChg} °C charge limit from ${fmtMin(run, t45)}${nb ? `, ${run.preset.mission === "e2w" ? "regen" : "charge"} blocked ${nb}×` : ""}`;
    return `Stays below the ${tChg} °C charge limit all run`;
  }
  // First time (s) the displayed (0.1 °C) cell temperature reads above the limit, from the engine series.
  function firstAbove(run, lim) {
    const s = run.sim.series; for (let k = 0; k < s.t_s.length; k++) if (Math.round(s.t_cell_c[k] * 10) / 10 > lim) return s.t_s[k];
    return null;
  }
  const fmtMin = (run, ts) => run.sim.stop_time_s > 3 * 3600 ? `${f(ts / 3600, 1)} h` : `${f(ts / 60, 0)} min`;
  function resultOf(run) {
    const st = run.checks.status, safety = (STOP_INFO[run.sim.stop_reason] || [""])[0] === "safety";
    if (st === "REJECTED") return ["fail", "✗ Fails"];
    if (safety) return ["fail", "✗ Safety stop"];
    if (run.kpi.regen_or_charge_blocked > 0 || firstAbove(run, S.cells[run.design.cell].params.t_charge_max_c.value) !== null) return ["warn", "⚠ Passes with warnings"];
    return ["pass", "✓ Passes"];
  }
  function renderStrip(r) {
    const el = $("cstrip"); if (!el) return;
    const cur = designName(r).key;
    el.innerHTML = Object.keys(S.designs.designs).map(k => {
      const run = S.others[k]; if (!run) return "";
      const [cls, txt] = resultOf(run);
      return `<button type="button" class="cs ${k === cur ? "cur" : ""}" data-design="${esc(k)}" title="Show this design">
        ${k === cur ? '<span class="cur-tag">showing</span>' : ""}<div class="nm">${nameTag(k)}</div>
        <div class="sub">${esc(COOL_SHORT[run.design.cooling] || run.design.cooling)} · ${esc(configOf(S.designs.designs[k]))}</div>
        <div class="pk">${f(run.sim.summary.t_cell_peak_c)} °C <span class="sub">peak</span></div>
        <div class="res ${cls}" data-result="${cls}">${txt}</div><div class="why">${esc(reasonOf(run))}</div></button>`;
    }).join("");
    el.querySelectorAll(".cs").forEach(b => b.addEventListener("click", async () => {
      const k = b.dataset.design; if (k === cur) return;
      $("design").value = k; $("design").dispatchEvent(new Event("change"));
    }));
  }

  function renderCharts(r) {
    const s = r.sim.series, cell = S.cells[r.design.cell];
    const hours = r.sim.stop_time_s > 3 * 3600;
    const x = s.t_s.map(t => hours ? t / 3600 : t / 60);
    const xl = hours ? "time (h)" : "time (min)";
    const mk = groupEvents(r.sim.events).map(g => ({ x: hours ? g.t0 / 3600 : g.t0 / 60, color: C.cssVar("--warn") }));
    const p = cell.params, Sn = r.design.series;
    C.lineChart($("c-v"), { x, xLabel: xl, markers: mk, series: [{ y: s.v_pack_v, color: C.cssVar("--s1"), label: "V pack" }],
      limits: [{ y: Sn * p.v_max.value, label: `max ${f(Sn * p.v_max.value)} V` }, { y: Sn * p.v_min.value, label: `min ${f(Sn * p.v_min.value)} V` }] });
    C.lineChart($("c-i"), { x, xLabel: xl, markers: mk, series: [{ y: s.i_pack_a, color: C.cssVar("--s2"), label: "I pack" }],
      limits: [{ y: 0, label: "", color: C.cssVar("--muted") }] });
    C.lineChart($("c-soc"), { x, xLabel: xl, markers: mk, yMin: 0, yMax: 100, series: [{ y: s.soc.map(v => v * 100), color: C.cssVar("--s3"), label: "SOC" }] });
    const tSeries = [{ y: s.t_cell_c, color: C.cssVar("--s4"), label: `${designName(r).name} (current)`, width: 2 }];
    const tOpts = { x, xLabel: xl, markers: mk, series: tSeries, fills: [], points: [],
      limits: [{ y: p.t_dis_max_c.value, label: `discharge limit ${p.t_dis_max_c.value} °C` },
               { y: p.t_charge_max_c.value, label: `charge limit ${p.t_charge_max_c.value} °C`, color: C.cssVar("--warn") }] };
    const ref = S.ref && S.lastRun === r ? S.ref : null;
    if (ref) {
      const rs = ref.run.sim.series, rx = rs.t_s.map(t => hours ? t / 3600 : t / 60), grey = C.cssVar("--muted");
      tSeries.push({ y: rs.t_cell_c, x: rx, color: grey, label: `${dn(ref.key).name} (reference)`, dash: [5, 3] });
      tOpts.fills.push({ a: 0, b: 1, color: "rgba(20,184,166,.16)" });
      [[ref.run, rx, rs, grey, dn(ref.key).name], [r, x, s, C.cssVar("--s4"), designName(r).name]].forEach(([run, xx, ss, col, nm]) => {
        const lim = S.cells[run.design.cell].params.t_charge_max_c.value, t0 = firstAbove(run, lim);
        if (t0 === null) return;
        const k = ss.t_s.indexOf(t0);
        tOpts.points.push({ x: xx[k], y: ss.t_cell_c[k], color: C.cssVar("--warn"), label: `${nm} above ${lim} °C at ${fmtMin(run, t0)}` });
      });
    }
    C.lineChart($("c-t"), tOpts);
  }

  // Constraint checks: a computed summary, then rows grouped by result. Every status pairs an icon with text.
  const CK_GROUPS = [
    ["fail", "✗", "Fail", "fail"], ["warn", "⚠", "Warning", "warn"], ["pass", "✓", "Pass", "pass"],
    ["not_verifiable", "⚑", "Needs physical test", "nv"],
  ];
  function findingsTable(findings) {
    const n = sev => findings.filter(x => x.severity === sev).length;
    const sum = `<p class="cksum" id="ck-summary">${CK_GROUPS.map(([sev, ic, lab]) => {
      const c = n(sev), word = sev === "not_verifiable" ? "need physical test" : sev === "warn" ? (c === 1 ? "warning" : "warnings") : lab.toLowerCase();
      return `<span data-sev="${sev}" data-n="${c}">${ic} ${c} ${word}</span>`; }).join("")}</p>`;
    const groups = CK_GROUPS.map(([sev, ic, lab, cls]) => {
      const rows = findings.filter(x => x.severity === sev); if (!rows.length) return "";
      return `<div class="ckgroup ${cls}">${ic} ${esc(lab)} (${rows.length})</div><table><thead><tr><th>Result</th><th>Check</th><th>Basis</th><th>Detail</th></tr></thead><tbody>${
        rows.map(x => `<tr data-check="${esc(x.id)}" data-severity="${esc(x.severity)}"><td>${chip(x.severity, `${ic} ${lab}`)}</td><td>${esc(x.id)}</td><td><span class="badge ${BASIS_CLS[x.basis] || "assumed"}">${esc(x.basis.replace("_", " "))}</span></td><td>${esc(x.message)}</td></tr>`).join("")
      }</tbody></table>`;
    }).join("");
    return sum + groups + `<p class="hint">${esc(S.lastRun ? S.lastRun.checks.disclaimer : "")}</p>`;
  }
  function renderChecks(r) { $("checks").innerHTML = findingsTable(r.checks.findings); }

  function renderEvents(r) {
    const ev = r.sim.events, vio = r.sim.violations;
    const fmtT = t => r.sim.stop_time_s > 3 * 3600 ? `${f(t / 3600, 2)} h` : `${f(t / 60, 1)} min`;
    let html = "";
    html += `<p><b>Stop reason:</b> ${stopChip(r.sim.stop_reason).html} at ${fmtT(r.sim.stop_time_s)}</p>`;
    if (vio.length) html += `<table><thead><tr><th>Limit hit</th><th>Time</th><th>Detail</th></tr></thead><tbody>${vio.map(v => `<tr><td>${chip(STOP_INFO[v.reason] && STOP_INFO[v.reason][0] === "safety" ? "fail" : "warn", v.reason)}</td><td class="num">${fmtT(v.t_s)}</td><td>${esc(v.detail)}</td></tr>`).join("")}</tbody></table>`;
    if (ev.length) {
      const groups = groupEvents(ev);
      html += `<p class="hint">${ev.length} BMS events in ${groups.length} episode(s). The run continued after each one: the BMS disconnects only that segment (regen blocked, solar curtailed or load shed).</p>`;
      html += `<table><thead><tr><th>Event</th><th class="num">Count</th><th>From – to</th><th>First detail</th></tr></thead><tbody>${groups.map(g => `<tr><td>${chip("warn", g.event)}</td><td class="num">${g.n}</td><td class="num">${fmtT(g.t0)}${g.n > 1 ? " – " + fmtT(g.t1) : ""}</td><td>${esc(g.detail)}</td></tr>`).join("")}</tbody></table>`;
    } else if (!vio.length) html += `<p class="hint">No BMS events during this run.</p>`;
    $("events").innerHTML = html;
  }

  function groupEvents(ev) {
    // merge consecutive events of the same type that are less than 30 min apart
    const out = [];
    ev.forEach(e => {
      const g = out[out.length - 1];
      if (g && g.event === e.event && e.t_s - g.t1 < 1800) { g.n++; g.t1 = e.t_s; }
      else out.push({ event: e.event, n: 1, t0: e.t_s, t1: e.t_s, detail: e.detail });
    });
    return out;
  }

  // ------------------------------------------------------------------ layout
  function tempColor(t, lo, hi) {
    const stops = [[43, 108, 176], [56, 161, 105], [236, 201, 75], [221, 107, 32], [197, 48, 48]];
    const u = hi - lo < 1e-6 ? 0.5 : Math.min(1, Math.max(0, (t - lo) / (hi - lo)));
    const k = Math.min(stops.length - 2, Math.floor(u * (stops.length - 1)));
    const a = stops[k], b = stops[k + 1], v = u * (stops.length - 1) - k;
    return `rgb(${a.map((x, i) => Math.round(x + (b[i] - x) * v)).join(",")})`;
  }

  function renderLayout(lay) {
    const d = lay.cell_diameter_mm, L = lay.bbox_mm.length, W = lay.bbox_mm.width;
    const lo = lay.t_coolest_c, hi = lay.t_hottest_c;
    const sens = new Map(lay.thermistors.map((t, k) => [`${t.i},${t.j}`, k + 1]));
    const P = Math.max(...lay.cells.map(c => c.j)) + 1;
    const margin = 14;
    let svg = `<svg viewBox="${-margin} ${-margin - 10} ${L + 2 * margin} ${W + 2 * margin + 22}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Module top view">`;
    svg += `<rect x="0" y="0" width="${L}" height="${W}" rx="4" fill="none" stroke="currentColor" stroke-opacity=".35" stroke-dasharray="4 3"/>`;
    lay.busbar_groups.forEach(g => {
      svg += `<rect x="${g.x_mm - d * 0.12}" y="${-6}" width="${d * 0.24}" height="${W + 12}" fill="#b87333" opacity=".35"><title>Series group ${g.series_group + 1} busbar</title></rect>`;
    });
    lay.cells.forEach(c => {
      const key = `${c.i},${c.j}`, n = sens.get(key);
      svg += `<circle class="cell" data-i="${c.i}" data-j="${c.j}" cx="${c.x}" cy="${c.y}" r="${d / 2 - 0.4}" fill="${tempColor(c.t_c, lo, hi)}"><title>Group ${c.i + 1}, cell ${c.j + 1}: ${f(c.t_c, 1)} °C${n ? " · thermistor S" + n : ""}</title></circle>`;
      if (n) svg += `<g pointer-events="none"><circle cx="${c.x}" cy="${c.y}" r="${d * 0.28}" fill="#fff" stroke="#111" stroke-width="1.2"/><text x="${c.x}" y="${c.y + d * 0.12}" text-anchor="middle" font-size="${d * 0.32}" font-weight="700" fill="#111">${n}</text></g>`;
    });
    const xs = lay.busbar_groups;
    svg += `<text x="${xs[0].x_mm}" y="${W + 18}" font-size="10" text-anchor="middle" fill="currentColor">− terminal</text>`;
    svg += `<text x="${xs[xs.length - 1].x_mm}" y="${W + 18}" font-size="10" text-anchor="middle" fill="currentColor">+ terminal</text>`;
    svg += `<text x="${L / 2}" y="-8" font-size="10" text-anchor="middle" fill="currentColor">${f(L, 0)} mm × ${f(W, 0)} mm · ${xs.length} series groups × ${P} parallel</text>`;
    svg += `</svg>`;
    $("layout-svg").innerHTML = svg;
    $("layout-legend").innerHTML = `<span>${f(lo)} °C</span><span class="ramp"></span><span>${f(hi)} °C</span><span>· numbered circles are thermistors · copper bars are series busbars</span>`;
    $("layout-svg").querySelectorAll("circle.cell").forEach(el => el.addEventListener("click", () => toggleSensor(+el.dataset.i, +el.dataset.j)));
    $("layout-kpi").innerHTML = [
      ["Hottest cell (2D screen)", `${f(lay.t_hottest_c)} °C`], ["Coolest cell", `${f(lay.t_coolest_c)} °C`],
      ["Module spread", `${f(lay.spread_k, 2)} K`], ["Hottest cell − hottest sensor", `${f(lay.sensor_gap_k, 2)} K`],
      ["Sensor ΔT (max − min)", `${f(lay.sensor_dT_k, 2)} K`], ["Thermistors", `${lay.thermistors.length}`],
    ].map(r => `<dt>${esc(r[0])}</dt><dd>${esc(r[1])}</dd>`).join("");
    $("layout-findings").innerHTML = lay.findings.map(x => `<div class="finding" data-check="${esc(x.id)}" data-severity="${esc(x.severity)}">${chip(x.severity, x.severity)}<span>${esc(x.message)}</span></div>`).join("");
    $("sensor-list").innerHTML = `<table><thead><tr><th>#</th><th>Group, cell</th><th class="num">Reading</th><th>Role</th></tr></thead><tbody>${
      lay.thermistors.map((t, k) => `<tr><td>S${k + 1}</td><td>${t.i + 1}, ${t.j + 1}</td><td class="num">${f(t.t_c)} °C</td><td>${esc(t.role)}</td></tr>`).join("")}</tbody></table>`;
    $("layout-note").textContent = lay.note;
  }

  async function toggleSensor(i, j) {
    if (!S.lastRun) return;
    const list = (S.sensors || []).slice();
    const k = list.findIndex(t => t.i === i && t.j === j);
    if (k >= 0) list.splice(k, 1); else list.push({ i, j, role: "user placed" });
    S.sensors = list;
    await reevaluateLayout();
  }

  async function reevaluateLayout() {
    const r = S.lastRun, c = config(), sm = r.sim.summary;
    const N = r.design.series * r.design.parallel;
    const q = (sm.heat_ohmic_j + sm.heat_polarization_j + sm.heat_reversible_j) / N / Math.max(r.sim.stop_time_s, 1);
    try {
      const lay = await api("/layout", { cell: r.design.cell, series: r.design.series, parallel: r.design.parallel,
        gap_mm: r.design.gap_mm, layout: r.design.layout, thermistors: S.sensors, cooling: r.design.cooling,
        ambient_c: r.preset.ambient_c, q_cell_w: Math.max(0, q), t_peak_0d_c: sm.t_cell_peak_c });
      S.lastRun.layout = lay; renderLayout(lay);
      toast("Sensor layout updated. Re-run to refresh the constraint checks.");
    } catch (e) { toast(e.message); }
    void c;
  }

  function exportLayout() {
    if (!S.lastRun) return;
    const r = S.lastRun;
    download("volttwin_layout.json", JSON.stringify({
      format: "volttwin-layout/1", cell: r.design.cell, series: r.design.series, parallel: r.design.parallel,
      layout: r.design.layout, gap_mm: r.design.gap_mm, thermistors: S.sensors,
      cells: r.layout.cells.map(c => ({ i: c.i, j: c.j, x_mm: +c.x.toFixed(3), y_mm: +c.y.toFixed(3) })),
    }, null, 2), "application/json");
  }
  function importLayout(ev) {
    const file = ev.target.files[0]; if (!file) return;
    file.text().then(async txt => {
      const o = JSON.parse(txt);
      if (o.format !== "volttwin-layout/1") throw new Error("Not a VoltTwin layout file");
      $("cell").value = o.cell; $("series").value = o.series; $("parallel").value = o.parallel;
      $("layout").value = o.layout; $("gap").value = o.gap_mm; S.sensors = o.thermistors;
      await runMission(); toast("Layout imported and re-run.");
    }).catch(e => toast("Import failed: " + e.message)).finally(() => { ev.target.value = ""; });
  }

  // ------------------------------------------------------------------ compare
  function renderWeights() {
    $("weights").innerHTML = Object.entries(S.weights).map(([k, v]) =>
      `<div class="wrow"><span>${esc(WEIGHT_LABELS[k] || k)}</span><input type="range" min="0" max="1" step="0.05" value="${v}" data-w="${k}"><span id="wv-${k}">${f(v, 2)}</span></div>`).join("");
    $("weights").querySelectorAll("input").forEach(el => el.addEventListener("input", () => {
      S.weights[el.dataset.w] = +el.value; $("wv-" + el.dataset.w).textContent = f(+el.value, 2);
    }));
  }
  function renderCosts() {
    const c = S.cost;
    const rows = Object.entries(c.cell_price_inr).map(([k, v]) => [`Cell price ${k} (₹/cell)`, `cell:${k}`, v]);
    rows.push(["BoP + BMS + enclosure (₹/pack)", "bop", c.bop_bms_enclosure_inr]);
    ["forced_air", "sealed_plate"].forEach(k => rows.push([`Cooling extra: ${k} (₹)`, `cool:${k}`, c.cooling_extra_inr[k]]));
    rows.push(["Fan power, forced air (W)", "fan:forced_air", c.fan_power_w.forced_air]);
    $("costs").innerHTML = rows.map(r => `<div class="crow"><span>${esc(r[0])}</span><input type="number" min="0" step="any" value="${r[2]}" data-c="${r[1]}"></div>`).join("")
      + `<p class="hint">${esc(c.note)}</p>`;
    $("costs").querySelectorAll("input").forEach(el => el.addEventListener("input", () => {
      const [kind, key] = el.dataset.c.split(":"), v = +el.value;
      if (kind === "cell") c.cell_price_inr[key] = v;
      else if (kind === "bop") c.bop_bms_enclosure_inr = v;
      else if (kind === "cool") c.cooling_extra_inr[key] = v;
      else if (kind === "fan") c.fan_power_w[key] = v;
    }));
  }
  function costPayload() {
    const c = S.cost; if (!c) return null;
    return { cell_price_inr: c.cell_price_inr, bop_bms_enclosure_inr: c.bop_bms_enclosure_inr,
      cooling_extra_inr: c.cooling_extra_inr, fan_power_w: c.fan_power_w, round_trip_eff: c.round_trip_eff };
  }
  function renderCustom() {
    $("custom-list").innerHTML = S.custom.length ? "Custom designs: " + S.custom.map(c => esc(c.label)).join("; ") +
      ` <a href="#" id="clear-custom">clear</a>` : "";
    const el = $("clear-custom"); if (el) el.addEventListener("click", e => { e.preventDefault(); S.custom = []; renderCustom(); });
  }

  async function runCompare() {
    const btn = $("run-compare"); btn.disabled = true; btn.textContent = "Comparing…";
    try {
      const amb = $("ambient").value.trim();
      const r = await api("/compare", { preset: S.preset, custom: S.custom, cost: costPayload(), weights: S.weights,
        ambient_c: amb === "" ? null : +amb, active_parallel_protection: $("app").checked });
      S.lastCompare = r; renderCompare(r);
    } catch (e) { toast("Comparison failed: " + e.message); }
    finally { btn.disabled = false; btn.textContent = "Run comparison"; }
  }

  function renderCompare(r) {
    const rec = r.recommendation;
    const el = $("recommendation");
    el.className = "reco " + (rec.key ? "has" : "none");
    el.innerHTML = rec.key ? `<b>Recommended for ${r.mission === "e2w" ? "the two-wheeler" : "solar storage"}:</b> ${DESIGN_NAMES[rec.key] ? nameTag(rec.key) + " · " : ""}${esc(rec.label)}<br><span class="small">${esc(rec.basis)}. ${esc(r.note)}</span><br><span class="small"><b>Next step:</b> ${esc(rec.next_step || "")}</span>`
      : `<b>${esc(rec.label)}</b><br><span class="small">${esc(rec.basis)}</span>`;
    el.dataset.reco = rec.key || "";
    const e2w = r.mission === "e2w";
    const cols = [
      ["Design", x => DESIGN_NAMES[x.key] ? `<b>${nameTag(x.key)}</b><br><span class="muted small">${esc(configOf(x))} · ${esc(x.origin)}</span>` : `<b>${esc(x.label)}</b><br><span class="muted small">${esc(x.origin)}</span>`],
      ["Status", x => chip(x.status === "REJECTED" ? "fail" : x.status === "PASS" ? "pass" : "warn", x.status)],
      ["Failed constraints", x => x.failed.length ? x.failed.map(i => chip("fail", i)).join(" ") : '<span class="muted">none</span>'],
      ["Score", x => x.score === null ? '<span class="muted">not ranked</span>' : f(x.score, 2), "num"],
      ["Stop reason", x => stopChip(x.stop_reason).html],
      ["Cooling", x => `<span title="${esc(x.cooling)}">${esc(x.cooling_short)}</span>` + (x.open_air ? ' <span class="badge assumed">open air</span>' : "")],
      ["L × W × H (mm)", x => `${f(x.length_mm, 0)} × ${f(x.width_mm, 0)} × ${f(x.height_mm, 0)}`, "num"],
      ["Volume (L)", x => f(x.core_volume_l, 2), "num"],
      ["Cells / pack mass (kg)", x => `${f(x.mass_cells_kg, 2)} / ${f(x.mass_pack_kg, 2)}`, "num"],
      ["Usable (Wh)", x => f(x.energy_usable_wh, 0), "num"],
      [e2w ? "Delivered (Wh)" : "Unserved (Ah)", x => e2w ? f(x.kpi.delivered_wh, 0) : f(x.kpi.unserved_ah, 2), "num"],
      ["Peak / hotspot (°C)", x => `${f(x.t_peak_c)} / ${f(x.t_hotspot_est_c)}`, "num"],
      ["Thermistors / gap (K)", x => `${x.thermistors} / ${f(x.sensor_gap_k, 2)}`, "num"],
      ["Charge 0.5C / 1C (min)", x => `${x.charge_time_std_min ? f(x.charge_time_std_min, 0) : "stopped"} / ${x.charge_time_fast_min ? f(x.charge_time_fast_min, 0) : esc(x.charge_fast_stop)}`, "num"],
      ["EFC to 80 %", x => f(x.efc_to_eol, 0), "num"],
      ["Years (cycling)", x => f(x.years_to_eol, 1), "num"],
      ["Ageing model", x => esc(x.ageing_status.replace(/_/g, " "))],
      ["Pack cost (₹)", x => f(x.pack_cost_inr, 0), "num"],
      ["₹ per kWh delivered", x => f(x.inr_per_kwh_delivered, 1), "num"],
    ];
    $("compare-table").innerHTML = `<table id="cmp"><thead><tr>${cols.map(c => `<th class="${c[2] || ""}">${esc(c[0])}</th>`).join("")}</tr></thead><tbody>${
      r.rows.map(x => `<tr data-design="${esc(x.key)}" class="${x.key === rec.key ? "reco-row" : ""} ${x.status === "REJECTED" ? "rejected" : ""}">${cols.map(c => `<td class="${c[2] || ""}">${c[1](x)}</td>`).join("")}</tr>`).join("")
    }</tbody></table><p class="hint">Mass includes an assumed BoP factor and cooling hardware. Hotspot is from the 2D screen. Life uses the mean cell temperature during the mission. Weights used: ${esc(Object.entries(r.weights).map(([k, v]) => `${WEIGHT_LABELS[k] || k} ${v}`).join(", "))}.</p>`;
    renderCompareBars(r);
  }

  function renderCompareBars(r) {
    const labels = r.rows.map(x => DESIGN_NAMES[x.key] ? `${dn(x.key).short}\n(${dn(x.key).tag})` : x.key.replace("custom_", "Custom "));
    const colors = r.rows.map(x => x.status === "REJECTED" ? C.cssVar("--fail") : x.key === r.recommendation.key ? C.cssVar("--ok") : C.cssVar("--accent"));
    const specs = [
      ["Pack mass incl. cooling (kg)", r.rows.map(x => x.mass_pack_kg), r.mission === "e2w" ? { y: 15, label: "15 kg target" } : null],
      ["Hotspot estimate (°C)", r.rows.map(x => x.t_hotspot_est_c), { y: 60, label: "60 °C" }],
      ["Years to 80 % (cycling)", r.rows.map(x => x.years_to_eol), null],
      ["₹ per kWh delivered", r.rows.map(x => x.inr_per_kwh_delivered || 0), null],
    ];
    $("compare-bars").innerHTML = specs.map((s, k) => `<figure><figcaption>${esc(s[0])}</figcaption><canvas id="bar-${k}"></canvas></figure>`).join("")
      + `<div class="bar-legend"><span><i style="background:${C.cssVar("--ok")}"></i>Recommended</span><span><i style="background:${C.cssVar("--accent")}"></i>Feasible, not chosen</span><span><i style="background:${C.cssVar("--fail")}"></i>Rejected (fails a constraint)</span></div>`;
    specs.forEach((s, k) => C.barChart($("bar-" + k), { labels, values: s[1], colors, limit: s[2] }));
  }

  // ------------------------------------------------------------------ robustness
  async function runRobust() {
    const btn = $("run-robust"); btn.disabled = true; btn.textContent = "Running… (a few seconds)";
    try {
      if (S.presets[S.preset].mission === "e2w") {
        const amb = $("robust-amb").value;
        renderRobustE2W(await api(`/sensitivity/e2w?ambient_c=${amb}`));
      } else {
        renderRobustSolar(await api("/sensitivity/solar"));
      }
      $("robust").dataset.done = S.preset;
    } catch (e) { toast("Robustness check failed: " + e.message); }
    finally { btn.disabled = false; btn.textContent = "Run robustness check"; }
  }

  function renderRobustE2W(r) {
    const g = r.grid;
    const table = k => {
      let h = `<table class="mtx"><thead><tr><th>DCIR ↓ / h<sub>eff</sub> →</th>${g.h_eff.map(x => `<th>${x} W/m²K${x === 20 ? " (nominal)" : ""}</th>`).join("")}</tr></thead><tbody>`;
      g.dcir_mohm.forEach(d => {
        h += `<tr><th>${d} mΩ${d === 25 ? " (nominal)" : d === 31 ? " (Phase 1)" : ""}</th>`;
        g.h_eff.forEach(hh => {
          const c = r.rows.find(x => x.dcir_mohm === d && x.h_eff === hh && x.dudt_scale === k);
          const cls = !c.feasible ? "bad" : c.preferred_vs_baseline !== "option_c" ? "mid" : "ok";
          const txt = !c.feasible ? `✗ ${c.failed.map(x => FAIL_SHORT[x] || x).join(", ")}` : `${f(c.t_hotspot_c)} °C${c.preferred_vs_baseline !== "option_c" ? " · baseline preferred" : ""}`;
          h += `<td class="${cls}" title="peak ${f(c.t_peak_c)} °C, regen blocked ${c.regen_blocked}x, 0.5C charge ${c.charge_std_stop}, 1C charge ${c.charge_fast_stop}">${esc(txt)}<br><span class="small">regen blocked ${c.regen_blocked}× · 1C ${c.charge_fast_ok ? "ok" : "stopped"}</span></td>`;
        });
        h += "</tr>";
      });
      return h + "</tbody></table>";
    };
    $("robust").innerHTML = `<p id="robust-summary" data-feasible="${r.n_feasible}" data-cases="${r.n_cases}"><b>Ambient ${g.ambient_c.join(", ")} °C:</b> ${esc(r.summary)}</p>
      ${r.design_limits.length ? `<ul class="expl">${r.design_limits.map(t => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}
      <div class="mtx-wrap"><div><h4>Entropic heat as assumed (dU/dT × 1)</h4>${table(1)}</div><div><h4>No entropic heat (dU/dT × 0)</h4>${table(0)}</div></div>
      <p class="hint">Green: Option C feasible and preferred over the baseline. Amber: feasible but the baseline scores higher. Red: a constraint fails. Cells show the 2D hotspot estimate. ${esc(r.note)}</p>`;
  }

  function renderRobustSolar(r) {
    const nm = r.factors.nmc_life_x, lf = r.factors.lfp_life_x;
    let h = `<table class="mtx"><thead><tr><th>NMC life ↓ / LFP life →</th>${lf.map(x => `<th>× ${x}${x === 1 ? " (model)" : ""}</th>`).join("")}</tr></thead><tbody>`;
    nm.forEach(n => {
      h += `<tr><th>× ${n}${n === 1 ? " (model)" : ""}</th>`;
      lf.forEach(l => {
        const m = r.reversal_matrix.find(x => x.nmc_life_x === n && x.lfp_life_x === l);
        const cls = m.lfp_wins === m.cases ? "ok" : m.lfp_wins === 0 ? "bad" : "mid";
        h += `<td class="${cls}">LFP wins ${m.lfp_wins}/${m.cases}</td>`;
      });
      h += "</tr>";
    });
    h += "</tbody></table>";
    $("robust").innerHTML = `<p id="robust-summary" data-reversals="${r.n_reversals}" data-cases="${r.n_cases}">${esc(r.summary)}</p>${h}
      <p class="hint">Each cell covers ${r.factors.ambient_c.length} ambients × ${r.factors.lfp_price_inr.length} LFP prices (${r.factors.lfp_price_inr.join(", ")} ₹) × ${r.factors.nmc_price_inr.length} NMC prices (${r.factors.nmc_price_inr.join(", ")} ₹). Winner counts: ${esc(Object.entries(r.winner_counts).map(([k, v]) => `${k} ${v}`).join(", "))}. ${esc(r.note)}</p>`;
  }

  // ------------------------------------------------------------------ requirements
  async function loadRequirements() {
    if ($("req-table").dataset.loaded) return;
    try {
      const r = await api("/requirements");
      const st = s => chip(s === "met" ? "pass" : s === "partial" ? "warn" : "fail", s);
      $("req-table").innerHTML = `<table><thead><tr><th>#</th><th>Brief asks for</th><th>Status</th><th>Where a judge sees it</th><th>Evidence</th><th>Gap</th></tr></thead><tbody>${
        r.case_brief.map(x => `<tr data-req="${esc(x.id)}"><td>${esc(x.id)}</td><td>${esc(x.brief)}</td><td>${st(x.status)}</td><td>${esc(x.where)}</td><td><code>${esc(x.evidence)}</code></td><td>${esc(x.gap || "")}</td></tr>`).join("")}</tbody></table>`;
      $("r1-table").innerHTML = `<table><thead><tr><th>Round 1 promise</th><th>Status</th><th>Note</th></tr></thead><tbody>${
        r.round1_promises.map(x => `<tr><td>${esc(x.promise)}</td><td>${st(x.status)}</td><td>${esc(x.note)}</td></tr>`).join("")}</tbody></table>`;
      $("req-table").dataset.loaded = "1";
    } catch (e) { toast(e.message); }
  }

  // ------------------------------------------------------------------ assumptions & reconciliation
  function renderCellParams() {
    const c = S.cells[$("cell").value]; if (!c) return;
    $("cell-params").innerHTML = `<p class="note">${esc(c.name)} · ${esc(c.chemistry)}. ${c.notes.map(esc).join(" ")}</p>
      <table><thead><tr><th>Parameter</th><th class="num">Value</th><th>Unit</th><th>Kind</th><th>Source</th></tr></thead><tbody>${
      Object.entries(c.params).map(([k, p]) => `<tr><td>${esc(k)}</td><td class="num">${esc(p.value)}</td><td>${esc(p.unit)}</td><td>${badge(p.kind)}</td><td>${esc(p.source)}</td></tr>`).join("")
    }<tr><td>OCV(SOC) curve</td><td class="num">table</td><td>V</td><td>${badge("assumed")}</td><td>${esc(c.ocv_curve.source)}</td></tr></tbody></table>`;
  }

  async function loadReconciliation() {
    try {
      const r = await api("/reconcile");
      $("lfp-recon").innerHTML = `<table><thead><tr><th>Cell</th><th class="num">Ah</th><th class="num">g</th><th class="num">Wh</th><th class="num">Cells kg</th><th>Data</th><th>Used by</th></tr></thead><tbody>${
        r.lfp_cells.map(x => `<tr><td>${esc(x.cell)}</td><td class="num">${f(x.q_ah, 2)}</td><td class="num">${f(x.mass_g, 1)}</td><td class="num">${f(x.energy_15s13p_wh, 0)}</td><td class="num">${f(x.mass_cells_15s13p_kg, 2)}</td><td>${badge(x.source_quality)}</td><td>${esc(x.used_by)}</td></tr>`).join("")
      }</tbody></table><p class="hint">The blueprint's "LFP is 20 % short of 2 kWh" applies only to the A123 2.5 Ah cell. The Round 1 deck uses the 3.3 Ah PLB 33A (2.06 kWh). Every LFP option at 15S13P is over the 15 kg two-wheeler target on cell mass alone.</p>`;
      $("cool-recon").innerHTML = `<table><thead><tr><th>Pack</th><th>Scenario</th><th class="num">Pack R<sub>th</sub> (K/W)</th><th class="num">Equivalent h (W/m²K)</th><th>Source</th></tr></thead><tbody>${
        r.cooling.map(x => `<tr><td>${esc(x.pack)}</td><td>${esc(x.scenario)}</td><td class="num">${f(x.rth_pack_k_w, 3)}</td><td class="num">${f(x.equivalent_h_w_m2k, 1)}</td><td>${esc(x.source)}</td></tr>`).join("")
      }</tbody></table><p class="hint">R<sub>th</sub> = 1 / (N·h·A). The deck's "forced air" 0.12 K/W on 13S9P equals only h ≈ 15 W/m²K, which is closer to a sealed conduction plate than to the blueprint's 45 W/m²K forced air. The deck's passive 0.35 K/W (h ≈ 5) is more pessimistic than the blueprint's natural convection (h = 8).</p>`;
      const hb = r.heat_benchmark;
      $("heat-bench").innerHTML = `<table><thead><tr><th>Case</th><th class="num">R cell (mΩ)</th><th class="num">R pack (mΩ)</th><th class="num">I (A)</th><th class="num">Heat (W)</th></tr></thead><tbody>${
        hb.rows.map(x => `<tr><td>${esc(x.case)}</td><td class="num">${f(x.r_cell_mohm, 1)}</td><td class="num">${f(x.r_pack_mohm, 2)}</td><td class="num">${f(x.i_pack_a, 1)}</td><td class="num"><b>${f(x.heat_w, 3)}</b></td></tr>`).join("")
      }</tbody></table>
      <ul class="expl">${hb.explanation.map(t => `<li>${esc(t)}</li>`).join("")}</ul>
      <p class="note">${esc(hb.rounding_note)} ${esc(hb.current_note)} ${esc(hb.ratio_note)}</p>
      <table><thead><tr><th>What a pulse DCIR test would read with Stage 1 parameters</th><th class="num">mΩ</th></tr></thead><tbody>${
        Object.entries(hb.stage1_dcir_equivalent_mohm).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${f(v, 1)}</td></tr>`).join("")}</tbody></table>
      <table><thead><tr><th>Dynamic model, 1C discharge at 25 °C (mean over the run)</th><th class="num">W</th></tr></thead><tbody>${
        Object.entries(hb.dynamic_1c_25c).map(([k, v]) => `<tr><td>${esc(k.replace(/_/g, " "))}</td><td class="num">${f(v, 1)}</td></tr>`).join("")}</tbody></table>`;
    } catch (e) { toast("Could not load reconciliation: " + e.message); }
  }

  // ------------------------------------------------------------------ export
  function exportJSON() {
    if (!S.lastRun) return toast("Run a mission first.");
    download(`volttwin_${S.preset}_results.json`, JSON.stringify({
      exported_at: new Date().toISOString(), config: config(), preset: S.preset, thermistors: S.sensors,
      mission_result: S.lastRun, comparison: S.lastCompare,
    }, null, 2), "application/json");
  }
  function exportCSV() {
    if (!S.lastRun) return toast("Run a mission first.");
    const s = S.lastRun.sim.series, keys = Object.keys(s);
    const lines = [`# VoltTwin ${S.preset} | ${S.lastRun.design.series}S${S.lastRun.design.parallel}P ${S.lastRun.design.cell} | cooling ${S.lastRun.design.cooling} | stop_reason ${S.lastRun.sim.stop_reason}`, keys.join(",")];
    for (let k = 0; k < s.t_s.length; k++) lines.push(keys.map(c => s[c][k]).join(","));
    download(`volttwin_${S.preset}_timeseries.csv`, lines.join("\n"), "text/csv");
  }
  function exportCompareCSV() {
    if (!S.lastCompare) return toast("Run the comparison first.");
    const cols = ["key", "label", "config", "cell", "cooling", "status", "failed", "score", "stop_reason", "length_mm", "width_mm", "height_mm",
      "core_volume_l", "mass_cells_kg", "mass_pack_kg", "energy_usable_wh", "t_peak_c", "t_hotspot_est_c", "thermistors", "sensor_gap_k",
      "efc_to_eol", "years_to_eol", "ageing_status", "pack_cost_inr", "inr_per_kwh_delivered"];
    const q = v => { const s = Array.isArray(v) ? v.join(" ") : (v ?? ""); return /[",]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : s; };
    const lines = [cols.join(",")].concat(S.lastCompare.rows.map(r => cols.map(c => q(r[c])).join(",")));
    download(`volttwin_${S.preset}_comparison.csv`, lines.join("\n"), "text/csv");
  }

  // ------------------------------------------------------------------ WP5: dashboard, heat map, scooter, Sankey, what-if
  const sampleAt = (s, tS) => {  // linear interpolation of every series at run time tS (seconds)
    const t = s.t_s; let lo = 0, hi = t.length - 1;
    if (tS <= t[0]) hi = 0; else if (tS >= t[hi]) lo = hi; else { while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] < tS) lo = m; else hi = m; } }
    const fr = hi === lo ? 0 : (tS - t[lo]) / (t[hi] - t[lo]), o = {};
    for (const k of Object.keys(s)) o[k] = s[k][lo] + (s[k][hi] - s[k][lo]) * fr;
    return o;
  };
  const cumCache = new WeakMap();
  function cumEnergyWh(s) {  // cumulative |pack power| in Wh, for the illustrative road motion
    let c = cumCache.get(s); if (c) return c;
    c = [0]; for (let i = 1; i < s.t_s.length; i++) c.push(c[i - 1] + Math.abs(s.v_pack_v[i] * s.i_pack_a[i]) * (s.t_s[i] - s.t_s[i - 1]) / 3600);
    cumCache.set(s, c); return c;
  }
  function updateDash(tMin) {
    const r = S.lastRun; if (!r || !window.VTVis || $("panel-sim").offsetParent === null) return;
    const s = r.sim.series, tS = Math.min(tMin * 60, r.sim.stop_time_s), x = sampleAt(s, tS);
    const p = S.cells[r.design.cell].params, Sn = r.design.series, tChg = p.t_charge_max_c.value;
    const tl = Math.round(x.t_cell_c * 10) / 10, imax = Math.max(...s.i_pack_a.map(Math.abs));
    const pw = x.v_pack_v * x.i_pack_a, pmax = Math.max(...s.i_pack_a.map((v, i) => Math.abs(v * s.v_pack_v[i])));
    const rampCss = window.VT3D ? window.VT3D.rampCss : () => "#888", tmin = Math.min(35, Math.floor(r.preset.ambient_c));
    VTVis.gauge($("g-soc"), { label: "State of charge", unit: "%", min: 0, max: 100, value: x.soc * 100, digits: 0, marks: [{ v: 10, label: "10 % DoD floor" }] });
    VTVis.gauge($("g-temp"), { label: "Cell temperature", unit: "°C", min: tmin, max: tmin + 25, value: tl, color: rampCss((tl - tmin) / 15), marks: [{ v: tChg, label: `${tChg} °C charge limit` }, { v: p.t_dis_max_c.value, label: "discharge limit" }] });
    VTVis.gauge($("g-cur"), { label: x.i_pack_a < 0 ? "Pack current (regen)" : "Pack current", unit: "A", min: -imax * 0.4, max: imax, value: x.i_pack_a, color: x.i_pack_a < 0 ? "var(--ok)" : undefined, marks: [{ v: 0, label: "0 A" }] });
    VTVis.gauge($("g-pow"), { label: "Pack power", unit: "kW", min: -pmax * 0.4 / 1000, max: pmax / 1000, value: pw / 1000, digits: 2, color: pw < 0 ? "var(--ok)" : undefined, marks: [{ v: 0, label: "0 kW" }] });
    VTVis.gauge($("g-volt"), { label: "Pack voltage", unit: "V", min: Sn * p.v_min.value, max: Sn * p.v_max.value, value: x.v_pack_v, marks: [] });
    $("dash-t").textContent = `t = ${r.sim.stop_time_s > 3 * 3600 ? f(tS / 3600, 2) + " h" : f(tS / 60, 1) + " min"}`;
    // heat map: the same scaling the 3D view uses (engine 2D-screen end temperatures along the lumped curve)
    const amb = r.preset.ambient_c, den = r.sim.summary.t_cell_peak_c - amb, frac = Math.abs(den) < 0.05 ? 1 : (tl - amb) / den;
    const cells = r.layout.cells.map(c => ({ i: c.i, j: c.j, t: amb + (c.t_c - amb) * frac }));
    const hot = VTVis.heatmap($("heatmap"), cells, tmin, tChg, rampCss);
    $("hm-hot").textContent = `hotspot ${hot.t.toFixed(1)} °C · group ${hot.i + 1}, cell ${hot.j + 1}`;
    $("heatmap").dataset.hot = hot.t.toFixed(1);
    const cum = cumEnergyWh(s), ci = sampleAt({ t_s: s.t_s, c: cum }, tS).c;
    VTVis.scooter($("scooter"), { roadOffset: ci * 40, powerW: pw, packColor: rampCss((tl - tmin) / 15), regen: x.i_pack_a < 0 });
  }
  function renderSankey(r) { if (window.VTVis && r.energy) VTVis.sankey($("sankey"), r.energy, v => Number(v).toLocaleString("en-IN", { maximumFractionDigits: v < 100 ? 1 : 0 })); }
  function syncWhatIf() {
    if (!S.preset || !S.presets[S.preset]) return;
    const a = $("ambient").value.trim() === "" ? S.presets[S.preset].ambient_c : +$("ambient").value;
    $("whatif").value = Math.max(25, Math.min(45, a)); $("whatif-v").textContent = `${a} °C`;
  }
  const whatIfRun = debounce(() => runMission(), 400);
  $("whatif").addEventListener("input", e => { $("ambient").value = e.target.value; $("whatif-v").textContent = `${e.target.value} °C`; whatIfRun(); });
  $("ambient").addEventListener("change", syncWhatIf);
  // KPI count-up on first load: the final text is exactly the engine value
  function countUp() {
    const els = [...document.querySelectorAll("#kpis .kpi > b")], t0 = performance.now(), D = 700;
    const parts = els.map(el => { const txt = el.textContent, m = txt.match(/-?[\d,]+(\.\d+)?/); return { el, txt, m }; }).filter(p => p.m);
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) { window.VoltTwin.countupDone = true; return; }
    const step = now => {
      const u = Math.min(1, (now - t0) / D), e = 1 - Math.pow(1 - u, 3);
      parts.forEach(({ el, txt, m }) => {
        if (!el.isConnected) return;
        const v = parseFloat(m[0].replace(/,/g, "")), dec = (m[1] || "").length ? m[1].length - 1 : 0;
        const cur = u >= 1 ? m[0] : (v * e).toLocaleString(m[0].includes(",") ? "en-IN" : "en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec, useGrouping: m[0].includes(",") });
        el.textContent = txt.slice(0, m.index) + cur + txt.slice(m.index + m[0].length);
      });
      if (u < 1) requestAnimationFrame(step); else window.VoltTwin.countupDone = true;
    };
    requestAnimationFrame(step);
  }

  // Demo Lab -> sidebar configurator: the case's inputs and its recommended (or last) design, then run
  async function openConfigurator(c, designKey) {
    const D = window.VTDemo && window.VTDemo.state, params = (D && D.result && D.result.case.id === c.id) ? D.result.params : c.params;
    if (c.preset !== S.preset) applyPreset(c.preset);
    const k = (designKey || c.designs[c.designs.length - 1]).split("@")[0], d = S.designs.designs[k];
    $("cell").value = d.cell; $("series").value = d.series; $("parallel").value = d.parallel; $("cooling").value = d.cooling;
    $("ambient").value = params.ambient_c ?? ""; $("dcir").value = params.dcir_mohm ?? ""; $("app").checked = !!params.active_parallel_protection;
    $("adv").open = true; $("auto-note").hidden = true; S.sensors = null;
    syncDesignSelect(); syncWhatIf(); renderCellParams(); refreshSizing();
    document.querySelector('.tab[data-tab="sim"]').click();
    await runMission();
  }

  window.VoltTwin = { state: S, runMission, runCompare, api, esc, f, toast, download, openConfigurator, stopText,
    coolShort: k => COOL_SHORT[k] || k, updateDash, countupDone: false };
  init().catch(e => toast("Startup failed: " + e.message));
})();
