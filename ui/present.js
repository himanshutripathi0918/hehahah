/* VoltTwin presentation helpers: 60-second guided demo, projector mode, engine-busy indicator. */
(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const VT = () => window.VoltTwin;

  // ---------------------------------------------------------------- projector mode (remembered)
  function setProjector(on) {
    document.body.classList.toggle("projector", on);
    $("projector").setAttribute("aria-pressed", String(on));
    try { localStorage.setItem("vt-projector", on ? "1" : "0"); } catch (e) { /* storage blocked: still works for this visit */ }
    window.dispatchEvent(new Event("resize"));
  }
  let saved = false;
  try { saved = localStorage.getItem("vt-projector") === "1"; } catch (e) { saved = false; }
  setProjector(saved);
  $("projector").addEventListener("click", () => setProjector(!document.body.classList.contains("projector")));

  // ---------------------------------------------------------------- engine-busy indicator
  const busy = $("busy");
  new MutationObserver(() => { busy.classList.toggle("on", document.body.classList.contains("engine-busy")); })
    .observe(document.body, { attributes: true, attributeFilter: ["class"] });

  // ---------------------------------------------------------------- guided demo (about 60 s)
  const tab = name => document.querySelector(`.tab[data-tab="${name}"]`).click();
  const focus = el => {
    document.querySelectorAll(".tour-focus").forEach(e => e.classList.remove("tour-focus"));
    if (!el) return; el.classList.add("tour-focus"); el.scrollIntoView({ behavior: "smooth", block: "center" });
  };
  const STEPS = [
    { s: 9, run: () => { tab("sim"); focus($("verdict")); return `The answer first: ${$("headline").textContent}`; } },
    { s: 15, run: () => {
      focus($("v3-card")); const v = window.VT3D && window.VT3D.viewer;
      if (v) { v.setSpeed(3); v.seek(0, true); }
      return "3D playback of this run: colours follow each pack's temperature on one shared scale. Diamonds on the timeline are engine events; the caption names each one as playback passes it.";
    } },
    { s: 14, run: async () => {
      const v = window.VT3D && window.VT3D.viewer; if (v) v.setSpeed(0.5);
      tab("demo"); window.VTDemo.selectCase("featured"); focus($("panel-demo"));
      setText("Demo Lab: the featured case runs three cooling concepts in parallel on the engine…");
      await window.VTDemo.runDemo();
      if (window.VTDemo.state.viewer) window.VTDemo.state.viewer.setSpeed(3);
      focus($("demo-stage"));
      return `Three packs, same inputs, synced playback. ${$("demo-head") ? $("demo-head").textContent : ""}`;
    } },
    { s: 11, run: () => { focus($("demo-table")); return "Comparison: one row per metric, best value highlighted; the radar shows the trade-offs at a glance."; } },
    { s: 11, run: () => { focus($("demo-decision")); const d = window.VTDemo.state.result; return d ? d.decision.lines.slice(0, 2).join(" ") : ""; } },
  ];
  const T = { k: -1, timer: null, prog: null, on: false, t0: 0 };
  function setText(t) { $("tour-text").textContent = t; }
  async function go(k) {
    clearTimeout(T.timer);
    if (!T.on) return;
    if (k >= STEPS.length) return stop();
    T.k = k; $("tour-step").textContent = `${k + 1} / ${STEPS.length}`;
    const total = STEPS.reduce((a, s) => a + s.s, 0), before = STEPS.slice(0, k).reduce((a, s) => a + s.s, 0);
    $("tour-prog").style.setProperty("--p", `${(before / total) * 100}%`);
    $("tour").dataset.step = String(k + 1);
    const txt = await STEPS[k].run();
    if (!T.on || T.k !== k) return;
    setText(txt);
    $("tour-prog").style.setProperty("--p", `${((before + STEPS[k].s) / total) * 100}%`);
    T.timer = setTimeout(() => go(k + 1), STEPS[k].s * 1000);
  }
  function start() { T.on = true; $("tour").hidden = false; document.body.classList.add("touring"); go(0); }
  function stop() {
    T.on = false; clearTimeout(T.timer); $("tour").hidden = true; document.body.classList.remove("touring"); focus(null);
    const v = window.VT3D && window.VT3D.viewer; if (v) v.setSpeed(0.5);
    const dv = window.VTDemo && window.VTDemo.state.viewer; if (dv) dv.setSpeed(0.5);
  }
  $("guided").addEventListener("click", () => (T.on ? stop() : start()));
  $("tour-skip").addEventListener("click", () => go(T.k + 1));
  $("tour-exit").addEventListener("click", stop);
  document.addEventListener("keydown", e => { if (T.on && e.key === "Escape") stop(); });

  window.VTPresent = { start, stop, setProjector, tour: T, steps: STEPS.length, totalSeconds: STEPS.reduce((a, s) => a + s.s, 0) };
})();
