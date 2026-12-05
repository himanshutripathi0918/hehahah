/* VoltTwin Demo Lab (tab 6): registered cases from the backend, parallel runs with live progress, three-pack 3D,
 * synced charts, comparison, radar, rule-based decision, exports. Every number shown comes from /demo/run. */
(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const C = window.VTCharts, V = window.VTVis;
  const VT = () => window.VoltTwin;
  const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const f = (v, d = 1) => (v === null || v === undefined || !isFinite(v)) ? "–" : Number(v).toFixed(d);
  const inr = v => "₹" + Math.round(v).toLocaleString("en-IN");
  const COLORS = { baseline: "#94a3b8", option_a: "#4D9BE0", option_b: "#a78bfa", option_c: "#14b8a6" };
  const colorOf = (k, i) => COLORS[k.split("@")[0]] || ["#f59e0b", "#ef4444", "#22c55e"][i % 3];
  const CLASS_UI = { pass: ["✓", "Passes"], warn: ["⚠", "Passes with warnings"], fail: ["✗", "Fails"] };
  const D = { cases: [], caseId: null, result: null, viewer: null, busy: false, ambient: null, seq: 0 };

  async function init() {
    try { D.cases = await VT().api("/cases"); } catch (e) { $("case-card").textContent = "Could not load cases: " + e.message; return; }
    $("case-picker").innerHTML = D.cases.map(c => `<button type="button" class="seg case-btn" data-case="${esc(c.id)}" role="tab">${c.featured ? "★ " : ""}${esc(c.title.replace(/^Featured: /, ""))}</button>`).join("");
    $("case-picker").querySelectorAll(".case-btn").forEach(b => b.addEventListener("click", () => selectCase(b.dataset.case)));
    $("demo-run").addEventListener("click", () => runDemo());
    $("demo-reset").addEventListener("click", resetDemo);
    $("demo-open").addEventListener("click", () => { const c = curCase(); VT().openConfigurator(c, D.result ? D.result.decision.recommended : null); });
    $("demo-shot").addEventListener("click", screenshot);
    $("demo-rec").addEventListener("click", recordClip);
    $("demo-json").addEventListener("click", exportJSON);
    $("demo-csv").addEventListener("click", exportCSV);
    $("demo-pdf").addEventListener("click", exportPDF);
    $("demo-full").addEventListener("click", () => { try { if (document.fullscreenElement) document.exitFullscreen(); else $("demo-stage").requestFullscreen(); } catch (e) { /* not allowed */ } });
    let deb;
    $("demo-amb").addEventListener("input", e => {
      $("demo-amb-v").textContent = `${e.target.value} °C`;
      clearTimeout(deb); deb = setTimeout(() => { D.ambient = +e.target.value; if (D.result) runDemo(); }, 450);
    });
    window.addEventListener("resize", () => { if (D.result) renderCharts(); });
    selectCase(D.cases[0].id);
  }
  const curCase = () => D.cases.find(c => c.id === D.caseId);

  function selectCase(id) {
    D.caseId = id; D.ambient = null;
    document.querySelectorAll(".case-btn").forEach(b => b.classList.toggle("active", b.dataset.case === id));
    const c = curCase();
    $("demo-amb").value = c.params.ambient_c; $("demo-amb-v").textContent = `${c.params.ambient_c} °C`;
    renderCaseCard(c);
    clearResult();
  }

  function renderCaseCard(c, params) {
    const S = VT().state, p = params || c.params, pr = S.presets[c.preset], d0 = S.designs.designs[c.designs[0]];
    const cell = S.cells[d0.cell];
    const rows = [
      ["Mission", `${pr.label}`],
      ["Drive / load profile", pr.description],
      ["Pack", c.designs.map(k => { const d = S.designs.designs[k]; return `${d.name} (${d.tag}): ${d.series}S${d.parallel}P ${S.cells[d.cell].name}`; }).join(" · ")],
      ["Nominal energy", `${f(d0.series * d0.parallel * cell.params.q_ah.value * cell.params.v_nom.value / 1000, 2)} kWh (${d0.series}S${d0.parallel}P, ${S.cells[d0.cell].chemistry})`],
      ["Ambient", `${f(p.ambient_c, 0)} °C${params && params.ambient_c !== c.params.ambient_c ? ` (case: ${c.params.ambient_c} °C, overridden)` : ""}`],
      ["Cell DCIR", p.dcir_mohm ? `${f(p.dcir_mohm, 0)} mΩ (R0/R1 split 60/40)` : `library value (R0 + R1 = ${f(cell.params.r0_mohm.value + cell.params.r1_mohm.value, 0)} mΩ)`],
      ["Depth of discharge", `${f(c.dod * 100, 0)} %`],
      ["Parallel protection declared", p.active_parallel_protection ? "Yes" : "No (AIS 156 advisory stays open)"],
    ];
    if (c.kind === "sweep") rows.push([c.sweep.label, c.sweep.values.join(", ")]);
    $("case-card").innerHTML = `<h3>${esc(c.title)}</h3><p class="hint">${esc(c.description)}</p>
      <dl class="kv case-kv">${rows.map(r => `<dt>${esc(r[0])}</dt><dd>${esc(r[1])}</dd>`).join("")}</dl>`;
  }

  function clearResult() {
    D.result = null;
    ["demo-progress", "demo-headline", "demo-table", "demo-decision", "demo-events", "demo-bom", "demo-meta", "demo-sweep"].forEach(id => { $(id).innerHTML = ""; });
    $("demo-results").hidden = true;
    $("demo-sweep-wrap").hidden = true;
    if (D.viewer) { D.viewer.clear(); D.viewer.root.hidden = true; }
    $("demo-empty").hidden = false;
  }
  function resetDemo() {
    const c = curCase(); D.ambient = null;
    $("demo-amb").value = c.params.ambient_c; $("demo-amb-v").textContent = `${c.params.ambient_c} °C`;
    if (D.viewer) D.viewer.reset();
    clearResult(); renderCaseCard(c);
  }

  // ------------------------------------------------------------------ run with live progress (NDJSON stream)
  async function runDemo() {
    const c = curCase(), my = ++D.seq;
    D.busy = true; $("demo-run").disabled = true; $("demo-run").textContent = "Running…";
    document.body.classList.add("engine-busy");
    const body = { case_id: c.id, stream: true };
    if (D.ambient !== null && D.ambient !== c.params.ambient_c) body.ambient_c = D.ambient;
    const prog = {};
    const drawProg = () => {
      $("demo-progress").innerHTML = Object.entries(prog).map(([k, st]) => {
        const ic = st.state === "done" ? "✓" : st.state === "computing" ? "◐" : "○";
        return `<li class="pg ${st.state}" data-key="${esc(k)}"><span class="ic">${ic}</span>${esc(st.label)} <span class="muted">${st.state}${st.ms ? ` · ${f(st.ms, 0)} ms` : ""}</span></li>`;
      }).join("");
    };
    try {
      const res = await fetch("/demo/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.detail || res.statusText); }
      const reader = res.body.getReader(), dec = new TextDecoder(); let buf = "", result = null;
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1); if (!line.trim()) continue;
          const m = JSON.parse(line);
          if (m.type === "plan") m.jobs.forEach(j => { prog[j.key] = { state: "queued", label: jobLabel(j.key) }; });
          else if (m.type === "status") { prog[m.key].state = m.state; if (m.compute_ms) prog[m.key].ms = m.compute_ms; }
          else if (m.type === "result") result = m;
          if (my === D.seq) drawProg();
        }
      }
      if (my !== D.seq || !result) return;
      D.result = result; renderResult();
    } catch (e) { VT().toast("Demo run failed: " + e.message); }
    finally {
      if (my === D.seq) { D.busy = false; $("demo-run").disabled = false; $("demo-run").textContent = "▶ Run demo"; document.body.classList.remove("engine-busy"); }
    }
  }
  function jobLabel(key) {
    const [k, v] = key.split("@"), d = VT().state.designs.designs[k];
    return `${d.name} (${d.tag})${v ? ` · ${v} mΩ` : ""}`;
  }

  // ------------------------------------------------------------------ render
  function packsFor(r) {
    const c = r.case, res = r.results;
    if (c.kind === "sweep") {
      const k = r.decision.recommended, xs = res.filter(x => x.design === k);
      return [xs[0], xs[xs.length - 1]];
    }
    return res;
  }
  function pairFor(r, packs) {
    const rec = r.decision.recommended, b = packs.findIndex(x => x.design === "baseline");
    if (r.case.kind === "sweep") return [0, packs.length - 1];
    const cur = Math.max(0, packs.findIndex(x => x.key === rec));
    const ref = b >= 0 && b !== cur ? b : (cur === 0 ? 1 : 0);
    return [ref, cur];
  }
  function renderResult() {
    const r = D.result, c = r.case, S = VT().state;
    $("demo-empty").hidden = true; $("demo-results").hidden = false;
    renderCaseCard(c, r.params);
    $("demo-meta").innerHTML = `Run <code id="demo-runid">${esc(r.run_id)}</code> · ${esc(new Date(r.timestamp).toLocaleString())} · engine ${f(r.compute_ms, 0)} ms for ${r.results.length} run${r.results.length === 1 ? "" : "s"} (in parallel)`;
    const packs = packsFor(r), pair = pairFor(r, packs);
    // headline from the decision and the engine numbers
    const best = r.results.find(x => x.key === r.decision.recommended) || (c.kind === "sweep" ? packs[1] : null);
    $("demo-headline").innerHTML = `<p class="dh-main" id="demo-head">${esc(r.decision.lines[0])}</p>`;
    // 3D
    if (window.VT3D && window.VT3D.supported()) {
      if (!D.viewer) { D.viewer = window.VT3D.create($("d3d"), { fullscreenEl: $("demo-stage") }); D.viewer.onTime = syncCursors; }
      D.viewer.root.hidden = false;
      const side = (x, i) => ({ run: x.run, name: c.kind === "sweep" ? `${x.name} · ${x.sweep_value} mΩ` : x.name, tag: x.tag,
        sub: VT().coolShort(x.run.design.cooling), stopText: VT().stopText(x.run), role: i === pair[1] ? (c.kind === "sweep" ? "Highest DCIR" : "Recommended") : (c.kind === "sweep" && i === 0 ? "Lowest DCIR" : x.class === "fail" ? "Fails" : "Compared"),
        cellH: S.cells[x.run.design.cell].params.height_mm.value, tChg: x.t_charge_max_c });
      D.viewer.show({ e2w: c.preset === "e2w_discharge", ambient: r.params.ambient_c, packs: packs.map(side), pair });
    } else $("d3d").innerHTML = '<p class="hint">3D view needs WebGL. Every number below is unaffected.</p>';
    renderCharts();
    renderTable();
    renderRadar();
    renderDecision();
    renderEvents();
    renderBom();
    if (c.kind === "sweep") renderSweep();
  }

  function renderCharts() {
    const r = D.result; if (!r) return;
    const c = r.case, list = c.kind === "sweep" ? packsFor(r) : r.results;
    const hours = Math.max(...list.map(x => x.run.sim.stop_time_s)) > 3 * 3600, xs = t => hours ? t / 3600 : t / 60, xl = hours ? "time (h)" : "time (min)";
    const ser = (fn, x) => ({ x: x.run.sim.series.t_s.map(xs), y: fn(x.run.sim.series), color: colorOf(x.key, 0), label: c.kind === "sweep" ? `${x.sweep_value} mΩ` : `${x.short || x.name} (${x.tag})` });
    const base = { x: list[0].run.sim.series.t_s.map(xs), xLabel: xl };
    const lim = list[0].t_charge_max_c;
    const tser = list.map(x => ({ ...ser(s => s.t_cell_c, x), dash: x.design === "baseline" ? [5, 3] : undefined }));
    if (c.kind === "sweep") tser.forEach((s, i) => { s.color = i === 0 ? "#14b8a6" : "#ef4444"; });
    C.lineChart($("dc-t"), { ...base, series: tser, limits: [{ y: lim, label: `charge limit ${lim} °C`, color: C.cssVar("--warn") }] });
    C.lineChart($("dc-soc"), { ...base, yMin: 0, yMax: 100, series: list.map((x, i) => ({ ...ser(s => s.soc.map(v => v * 100), x), color: tser[i].color })) });
    C.lineChart($("dc-i"), { ...base, series: list.map((x, i) => ({ ...ser(s => s.i_pack_a, x), color: tser[i].color })), limits: [{ y: 0, label: "", color: C.cssVar("--muted") }] });
    if (D.viewer && D.viewer.mods.length) syncCursors(D.viewer.t);
  }
  function syncCursors(tMin) {
    const r = D.result; if (!r) return;
    const hours = Math.max(...r.results.map(x => x.run.sim.stop_time_s)) > 3 * 3600;
    ["dc-t", "dc-soc", "dc-i"].forEach(id => C.cursor($(id), hours ? tMin / 60 : tMin));
  }

  // one row per metric, one column per design; best value per row highlighted
  function metricRows(r) {
    const e2w = r.case.preset === "e2w_discharge";
    const evText = x => x.events.length ? x.events.map(g => `${g.event === "CHARGE_BLOCKED_TEMPERATURE" ? (e2w ? "regen blocked" : "charge blocked") : g.event} ${g.count}× (${g.times_min.slice(0, 3).map(t => f(t, 0)).join(", ")}${g.count > 3 ? " … " + f(g.last_min, 0) : ""} min)`).join("; ") : "none";
    const rows = [
      { id: "energy", label: "Energy delivered (Wh)", v: x => x.run.energy.delivered_wh, d: 0, better: "max" },
      e2w ? { id: "range", label: "Range (km, at 30 Wh/km assumed)", v: x => x.run.kpi.indicative_range_km, d: 1, better: "max" }
        : { id: "served", label: "Load served (Ah of demand)", v: x => x.run.kpi.load_served_ah, d: 1, better: "max", fmt: x => `${f(x.run.kpi.load_served_ah, 1)} / ${f(x.run.kpi.load_demand_ah, 1)}` },
      { id: "peak", label: "Peak cell (°C, lumped)", v: x => x.peak_c, d: 1, better: "min" },
      { id: "hotspot", label: "Hotspot (°C, 2D screen)", v: x => x.hotspot_c, d: 1, better: "min" },
      { id: "above", label: `Minutes above ${r.results[0].t_charge_max_c} °C`, v: x => x.minutes_above_charge_limit, d: 1, better: "min" },
      { id: "events", label: "BMS events (with times)", v: x => x.events.reduce((a, g) => a + g.count, 0), d: 0, better: "min", fmt: evText },
      { id: "stop", label: "Run end", v: () => null, fmt: x => `${f(x.run.sim.stop_time_s / 60, 1)} min · ${x.run.sim.stop_reason}` },
      { id: "mass", label: "Mass (kg)", v: x => x.mass_kg, d: 2, better: "min" },
      { id: "cost", label: "Cost (₹ assumed, BoM)", v: x => x.bom.total_inr, d: 0, better: "min", fmt: x => inr(x.bom.total_inr) },
    ];
    if (e2w) rows.push({ id: "charge", label: "1C fast charge 10→100 % (min)", v: x => x.run.kpi.charge_time_fast_min, d: 0, better: "min", fmt: x => x.run.kpi.charge_time_fast_min ? f(x.run.kpi.charge_time_fast_min, 0) : `stopped (${x.run.charge.fast_1c.stop_reason})` });
    else rows.push({ id: "life", label: "Years to 80 % (cycling)", v: x => x.run.ageing.years_to_eol_cycling_only, d: 1, better: "max" },
      { id: "inrkwh", label: "₹ per kWh delivered (assumed prices)", v: x => x.run.ageing.inr_per_kwh_delivered, d: 1, better: "min" });
    rows.push({ id: "feas", label: "Feasibility", v: () => null, fmt: x => `<span class="res ${x.class}">${CLASS_UI[x.class][0]} ${CLASS_UI[x.class][1]}</span>`, html: true });
    return rows;
  }
  function renderTable() {
    const r = D.result, list = r.results, rows = metricRows(r);
    const head = `<tr><th>Metric</th>${list.map(x => `<th data-design="${esc(x.key)}">${esc(x.name)} <span class="tag">${esc(x.tag)}</span>${x.sweep_value ? `<br><span class="muted small">${x.sweep_value} mΩ</span>` : ""}${x.key === r.decision.recommended ? '<br><span class="reco-tag">★ recommended</span>' : ""}</th>`).join("")}</tr>`;
    const body = rows.map(row => {
      const vals = list.map(x => row.v(x));
      // a run cut short by a safety stop is never "best" (fewer minutes or events only because it stopped early)
      const elig = list.map(x => !/^T_|OVERCURRENT/.test(x.run.sim.stop_reason));
      const ok = vals.filter((v, i) => elig[i] && v !== null && v !== undefined && isFinite(v));
      const best = row.better && ok.length > 1 ? (row.better === "max" ? Math.max(...ok) : Math.min(...ok)) : null;
      const allSame = ok.length > 1 && ok.every(v => Math.abs(v - ok[0]) < Math.pow(10, -(row.d ?? 1)) / 2);
      return `<tr data-metric="${row.id}"><th>${esc(row.label)}</th>${list.map((x, i) => {
        const v = vals[i], isBest = elig[i] && best !== null && !allSame && v !== null && isFinite(v) && Math.abs(v - best) < 1e-9;
        const txt = row.fmt ? row.fmt(x) : f(v, row.d);
        return `<td class="num ${isBest ? "best" : ""}" ${isBest ? 'data-best="1"' : ""}>${row.html ? txt : esc(txt)}${isBest ? ' <span class="best-ic" title="best in this row">▲ best</span>' : ""}</td>`;
      }).join("")}</tr>`;
    }).join("");
    $("demo-table").innerHTML = `<table id="demo-cmp"><thead>${head}</thead><tbody>${body}</tbody></table><p class="hint">Best value per row is highlighted (▲); a run cut short by a BMS safety stop is not eligible. Cost is the assumed bill of materials below, not supplier quotes.</p>`;
  }

  function radarData(r) {
    const list = D.result.case.kind === "sweep" ? packsFor(r) : r.results, e2w = r.case.preset === "e2w_discharge";
    const ratioMax = vals => vals.map(v => (v > 0 ? v / Math.max(...vals) : 0));
    const ratioMin = vals => vals.map(v => (v > 0 ? Math.min(...vals.filter(x => x > 0)) / v : 0));
    const rng = list.map(x => e2w ? x.run.kpi.indicative_range_km : x.run.kpi.load_served_ah);
    const marg = list.map(x => x.margin_k), lo = Math.min(...marg) - 2, hi = Math.max(...marg);
    const ch = list.map(x => e2w ? (x.run.kpi.charge_time_fast_min || 0) : (x.run.kpi.charge_time_std_min || 0));
    const comp = list.map(x => { const fs = x.run.checks.findings.filter(g => g.severity !== "not_verifiable"); return fs.filter(g => g.severity === "pass").length / fs.length; });
    const axes = [
      { label: e2w ? "Range" : "Load served", hint: "higher = better" }, { label: "Temp. margin", hint: "to charge limit" },
      { label: "Mass", hint: "lighter = better" }, { label: "Cost", hint: "₹ assumed" },
      { label: "Charge time", hint: e2w ? "1C, shorter = better" : "0.5C, shorter" }, { label: "Compliance", hint: "checks passed" },
    ];
    const norm = [ratioMax(rng), marg.map(m => (m - lo) / ((hi - lo) || 1)), ratioMin(list.map(x => x.mass_kg)), ratioMin(list.map(x => x.bom.total_inr)), ratioMin(ch), comp];
    const series = list.map((x, i) => ({ label: `${x.name} (${x.tag})${x.sweep_value ? " " + x.sweep_value + " mΩ" : ""}`, color: colorOf(x.key, i), dash: x.design === "baseline" ? [5, 3] : undefined,
      values: norm.map(a => a[i]) }));
    return { axes, series };
  }
  function renderRadar() {
    const d = radarData(D.result);
    V.radar($("demo-radar"), d.axes, d.series);
    $("demo-radar").dataset.values = JSON.stringify(d.series.map(s => s.values.map(v => +v.toFixed(3))));
  }

  function renderDecision() {
    const d = D.result.decision;
    $("demo-decision").innerHTML = `<h3>Engineering decision <span class="muted small">rule-based, deterministic</span></h3>
      <ol class="dec">${d.lines.map((l, i) => `<li class="${i === 0 ? "lead" : ""}">${esc(l)}</li>`).join("")}</ol>
      <p class="hint">Rule: ${esc(d.rule)}. The same inputs always give the same text.</p>`;
    $("demo-decision").dataset.text = d.text;
  }

  // events timeline: one lane per design, a tick at every logged BMS event and the run end; table below
  function renderEvents() {
    const r = D.result, list = r.results, e2w = r.case.preset === "e2w_discharge";
    const tmax = Math.max(...list.map(x => x.run.sim.stop_time_s / 60)), W = 760, lane = 26;
    let svg = `<svg viewBox="0 0 ${W} ${list.length * lane + 24}" class="evtl" role="img" aria-label="BMS events timeline">`;
    list.forEach((x, i) => {
      const y = 8 + i * lane, X = t => 170 + t / tmax * (W - 190);
      svg += `<text x="4" y="${y + 13}" class="ev-l">${esc(x.name)} (${esc(x.tag)})${x.sweep_value ? " " + x.sweep_value + " mΩ" : ""}</text><line x1="170" x2="${W - 20}" y1="${y + 9}" y2="${y + 9}" class="ev-axis"/>`;
      x.run.sim.events.forEach(e => { svg += `<line x1="${X(e.t_s / 60).toFixed(1)}" x2="${X(e.t_s / 60).toFixed(1)}" y1="${y + 2}" y2="${y + 16}" class="ev-tick" data-t="${(e.t_s / 60).toFixed(3)}" data-design="${esc(x.key)}"><title>${esc(e.event)} at ${f(e.t_s / 60, 1)} min: ${esc(e.detail)}</title></line>`; });
      const st = x.run.sim.stop_time_s / 60, safety = /^T_|OVERCURRENT/.test(x.run.sim.stop_reason);
      svg += `<path d="M${X(st)},${y + 1} l6,8 l-6,8 l-6,-8 z" class="ev-stop ${safety ? "safety" : ""}"><title>${esc(x.run.sim.stop_reason)} at ${f(st, 1)} min</title></path>`;
    });
    svg += `<text x="170" y="${list.length * lane + 20}" class="ev-l">0</text><text x="${W - 20}" y="${list.length * lane + 20}" class="ev-l" text-anchor="end">${f(tmax, 0)} min</text></svg>`;
    const rows = list.flatMap(x => x.events.map(g => `<tr data-design="${esc(x.key)}" data-first="${g.first_min.toFixed(3)}"><td>${esc(x.name)} (${esc(x.tag)})${x.sweep_value ? " " + x.sweep_value + " mΩ" : ""}</td><td><span class="chip warn">⚠ ${esc(g.event === "CHARGE_BLOCKED_TEMPERATURE" ? (e2w ? "regen blocked" : "charge blocked") : g.event)}</span></td><td class="num">${g.count}</td><td class="num">${f(g.first_min, 1)} – ${f(g.last_min, 1)} min</td></tr>`))
      .concat(list.map(x => `<tr data-design="${esc(x.key)}" data-stop="${(x.run.sim.stop_time_s / 60).toFixed(3)}"><td>${esc(x.name)} (${esc(x.tag)})${x.sweep_value ? " " + x.sweep_value + " mΩ" : ""}</td><td>${/^T_|OVERCURRENT/.test(x.run.sim.stop_reason) ? '<span class="chip fail">✗ ' : '<span class="chip ok">■ '}${esc(x.run.sim.stop_reason)}</span></td><td class="num">1</td><td class="num">${f(x.run.sim.stop_time_s / 60, 1)} min</td></tr>`));
    $("demo-events").innerHTML = `<h3>BMS events timeline ${r.case.focus === "events" ? '<span class="chip warn">highlighted for this case</span>' : ""}</h3>${svg}
      <table id="demo-evtable"><thead><tr><th>Design</th><th>Event</th><th class="num">Count</th><th class="num">Time</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
    $("demo-events").classList.toggle("focus", r.case.focus === "events");
  }

  function renderBom() {
    const r = D.result, list = r.case.kind === "sweep" ? r.results.filter((x, i, a) => a.findIndex(y => y.design === x.design) === i) : r.results;
    $("demo-bom").innerHTML = `<h3>Cost model <span class="muted small">${esc(r.cost_assumptions.label)} · placeholders, not quotes</span></h3>
      <table><thead><tr><th>Item</th>${list.map(x => `<th class="num">${esc(x.name)} <span class="tag">${esc(x.tag)}</span></th>`).join("")}</tr></thead><tbody>
      ${list[0].bom.items.map((it, k) => `<tr><td>${esc(it.item.replace(/\(.*\)/, "").replace(/^Cooling: .*/, "Cooling hardware"))}</td>${list.map(x => `<td class="num">${inr(x.bom.items[k].inr)}<br><span class="muted small">${esc(x.bom.items[k].item.replace(/^Cooling: /, ""))}</span></td>`).join("")}</tr>`).join("")}
      <tr class="tot"><th>Total (₹ assumed)</th>${list.map(x => `<th class="num">${inr(x.bom.total_inr)}</th>`).join("")}</tr></tbody></table>
      <p class="hint">${esc(r.cost_assumptions._note)}</p>`;
  }

  function renderSweep() {
    const r = D.result, sw = r.sweep; $("demo-sweep-wrap").hidden = false;
    const ser = (key, fn) => Object.entries(sw.series).map(([d, pts], i) => ({ x: pts.map(p => p.value), y: pts.map(fn), color: colorOf(d, i), label: VT().state.designs.designs[d].name, dash: d === "baseline" ? [5, 3] : undefined }));
    $("demo-sweep").innerHTML = `<figure class="chart"><figcaption>Peak cell temperature vs DCIR (°C)</figcaption><canvas id="ds-peak"></canvas></figure>
      <figure class="chart"><figcaption>Range vs DCIR (km, at 30 Wh/km assumed)</figcaption><canvas id="ds-range"></canvas></figure>`;
    const xs = sw.values, lim = r.results[0].t_charge_max_c;
    C.lineChart($("ds-peak"), { x: xs, xLabel: sw.label, series: ser("peak", p => p.peak_c), limits: [{ y: lim, label: `charge limit ${lim} °C`, color: C.cssVar("--warn") }] });
    C.lineChart($("ds-range"), { x: xs, xLabel: sw.label, series: ser("range", p => p.range_km) });
  }

  // ------------------------------------------------------------------ presentation controls and exports
  function stamp() { const r = D.result; return `${r.case.id}_${r.run_id}`; }
  function screenshot() {
    if (!D.viewer || !D.result) return VT().toast("Run the demo first.");
    const a = document.createElement("a"); a.href = D.viewer.snapshot(); a.download = `volttwin_demo_${stamp()}.png`; document.body.appendChild(a); a.click(); a.remove();
  }
  async function recordClip() {
    if (!D.viewer || !D.result) return VT().toast("Run the demo first.");
    const b = $("demo-rec"); b.disabled = true; b.textContent = "● Recording 6 s…";
    try { const blob = await D.viewer.record(6); VT().download(`volttwin_demo_${stamp()}.webm`, blob, "video/webm"); D.lastClip = blob.size; }
    catch (e) { VT().toast("Recording failed: " + e.message); }
    finally { b.disabled = false; b.textContent = "● Record clip"; }
  }
  function exportJSON() {
    if (!D.result) return VT().toast("Run the demo first.");
    VT().download(`volttwin_demo_${stamp()}.json`, JSON.stringify(D.result, null, 2), "application/json");
  }
  function exportCSV() {
    if (!D.result) return VT().toast("Run the demo first.");
    const lines = [`# VoltTwin Demo Lab | case ${D.result.case.id} | run ${D.result.run_id} | ${D.result.timestamp} | ambient ${D.result.params.ambient_c} C`,
      "design,sweep_value,t_s,i_pack_a,v_pack_v,soc,t_cell_c,q_removed_w"];
    D.result.results.forEach(x => { const s = x.run.sim.series, q = x.run.derived.q_removed_w; s.t_s.forEach((t, k) => lines.push([x.design, x.sweep_value ?? "", t, s.i_pack_a[k], s.v_pack_v[k], s.soc[k], s.t_cell_c[k], q[k]].join(","))); });
    VT().download(`volttwin_demo_${stamp()}.csv`, lines.join("\n"), "text/csv");
  }
  // one-page PDF summary: fill the print sheet, then the browser's print dialog (save as PDF); print.css styles it
  function fillPrintSheet() {
    const r = D.result, img = D.viewer ? D.viewer.snapshot() : "";
    $("print-sheet").innerHTML = `<header class="ps-head"><div><b>VoltTwin</b> · TELIPORT Season 4 — Team OceanX</div><div>${esc(r.case.title)} · run ${esc(r.run_id)} · ${esc(new Date(r.timestamp).toLocaleString())}</div></header>
      <h1 class="ps-h">${esc(r.decision.lines[0])}</h1>
      ${img ? `<img class="ps-img" src="${img}" alt="3D view with legend">` : ""}
      <div class="ps-cols"><div>${$("demo-table").querySelector("table").outerHTML}</div></div>
      <h2>Decision</h2><ol class="dec">${r.decision.lines.map(l => `<li>${esc(l)}</li>`).join("")}</ol>
      <p class="ps-foot">Every number from the VoltTwin engine (/demo/run). Ambient ${f(r.params.ambient_c, 0)} °C${r.params.dcir_mohm ? `, DCIR ${f(r.params.dcir_mohm, 0)} mΩ` : ""}. Lumped thermal model, cooling values assumed; costs ₹ (assumed). Rule: ${esc(r.decision.rule)}.</p>`;
  }
  function exportPDF() {
    if (!D.result) return VT().toast("Run the demo first.");
    fillPrintSheet(); document.body.classList.add("print-demo");
    const done = () => { document.body.classList.remove("print-demo"); window.removeEventListener("afterprint", done); };
    window.addEventListener("afterprint", done);
    window.print();
  }

  function refresh() { if (D.result) { renderCharts(); renderRadar(); if (D.result.case.kind === "sweep") renderSweep(); } }
  window.VTDemo = { refresh, init, runDemo, resetDemo, selectCase, state: D, fillPrintSheet, metricRows, radarData };
})();
