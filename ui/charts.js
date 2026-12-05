/* Minimal dependency-free canvas charts (works offline). */
(function () {
  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#888";
  }
  function niceTicks(lo, hi, n) {
    if (!isFinite(lo) || !isFinite(hi)) return [0, 1];
    if (hi - lo < 1e-9) { hi = lo + 1; lo = lo - 1; }
    const span = hi - lo;
    const step0 = span / Math.max(1, n);
    const mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const err = step0 / mag;
    const step = (err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1) * mag;
    const t0 = Math.ceil(lo / step) * step;
    const out = [];
    for (let t = t0; t <= hi + step * 1e-6; t += step) out.push(+t.toFixed(10));
    return out;
  }
  function fmt(v) {
    const a = Math.abs(v);
    if (a >= 1000) return v.toFixed(0);
    if (a >= 100) return v.toFixed(0);
    if (a >= 10) return v.toFixed(1).replace(/\.0$/, "");
    return v.toFixed(2).replace(/0$/, "").replace(/\.0$/, "");
  }
  function setup(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 400, h = canvas.clientHeight || 200;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  /**
   * opts: { x: [], series: [{y: [], x?: [], color, label, dash?, width?}], limits: [{y, label, color}],
   *         markers: [{x, color}], fills: [{a, b, color}] (shade between series a and b),
   *         points: [{x, y, label, color}] (annotated dot), xLabel, yMin, yMax }
   * A series may carry its own x (another run on a different time base).
   * Returns the scale so callers can place a synced cursor (see cursor()).
   */
  function lineChart(canvas, opts) {
    const { ctx, w, h } = setup(canvas);
    const ink = cssVar("--muted"), grid = cssVar("--grid");
    const pad = { l: 46, r: 12, t: 10, b: 26 };
    const x = opts.x || [];
    if (!x.length) { ctx.fillStyle = ink; ctx.font = "12px system-ui"; ctx.fillText("No data", w / 2 - 20, h / 2); return; }
    let ylo = Infinity, yhi = -Infinity;
    opts.series.forEach(s => s.y.forEach(v => { if (isFinite(v)) { ylo = Math.min(ylo, v); yhi = Math.max(yhi, v); } }));
    let xEnd = x[x.length - 1];
    opts.series.forEach(s => { if (s.x && s.x.length) xEnd = Math.max(xEnd, s.x[s.x.length - 1]); });
    (opts.limits || []).forEach(l => { if (l.include !== false) { ylo = Math.min(ylo, l.y); yhi = Math.max(yhi, l.y); } });
    if (opts.yMin !== undefined) ylo = Math.min(ylo, opts.yMin);
    if (opts.yMax !== undefined) yhi = Math.max(yhi, opts.yMax);
    const m = (yhi - ylo) * 0.06 || 1; ylo -= m; yhi += m;
    const xlo = x[0], xhi = xEnd > xlo ? xEnd : xlo + 1;
    const X = v => pad.l + (v - xlo) / (xhi - xlo) * (w - pad.l - pad.r);
    const Y = v => pad.t + (1 - (v - ylo) / (yhi - ylo)) * (h - pad.t - pad.b);
    ctx.font = "11px system-ui"; ctx.lineWidth = 1;
    niceTicks(ylo, yhi, 4).forEach(t => {
      ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(pad.l, Y(t)); ctx.lineTo(w - pad.r, Y(t)); ctx.stroke();
      ctx.fillStyle = ink; ctx.textAlign = "right"; ctx.fillText(fmt(t), pad.l - 6, Y(t) + 4);
    });
    const xs = niceTicks(xlo, xhi, 6);
    xs.forEach(t => {
      ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(X(t), pad.t); ctx.lineTo(X(t), h - pad.b); ctx.stroke();
      ctx.fillStyle = ink; ctx.textAlign = "center"; ctx.fillText(fmt(t), X(t), h - pad.b + 14);
    });
    if (opts.xLabel) { ctx.textAlign = "right"; ctx.fillStyle = ink; ctx.fillText(opts.xLabel, w - pad.r, h - 2); }
    (opts.markers || []).forEach(mk => {
      ctx.strokeStyle = mk.color || ink; ctx.setLineDash([2, 3]); ctx.globalAlpha = .55;
      ctx.beginPath(); ctx.moveTo(X(mk.x), pad.t); ctx.lineTo(X(mk.x), h - pad.b); ctx.stroke();
      ctx.setLineDash([]); ctx.globalAlpha = 1;
    });
    (opts.limits || []).forEach(l => {
      ctx.strokeStyle = l.color || cssVar("--fail"); ctx.setLineDash([6, 4]); ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(pad.l, Y(l.y)); ctx.lineTo(w - pad.r, Y(l.y)); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = l.color || cssVar("--fail"); ctx.textAlign = "left"; ctx.fillText(l.label, pad.l + 4, Y(l.y) - 3);
    });
    const pts = s => { const sx = s.x || x, out = []; for (let k = 0; k < sx.length; k++) if (isFinite(s.y[k])) out.push([X(sx[k]), Y(s.y[k])]); return out; };
    (opts.fills || []).forEach(fl => {  // shade the gap between two series over their common time span
      const a = opts.series[fl.a], b = opts.series[fl.b]; if (!a || !b) return;
      const xa = a.x || x, xb = b.x || x, x0 = Math.max(xa[0], xb[0]), x1 = Math.min(xa[xa.length - 1], xb[xb.length - 1]);
      const pa = pts(a), pb = pts(b);
      const inA = pa.filter(p => p[0] >= X(x0) - 0.01 && p[0] <= X(x1) + 0.01), inB = pb.filter(p => p[0] >= X(x0) - 0.01 && p[0] <= X(x1) + 0.01);
      if (inA.length < 2 || inB.length < 2) return;
      ctx.beginPath(); inA.forEach((p, k) => k ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]));
      inB.slice().reverse().forEach(p => ctx.lineTo(p[0], p[1])); ctx.closePath();
      ctx.fillStyle = fl.color; ctx.fill();
    });
    opts.series.forEach(s => {
      ctx.strokeStyle = s.color; ctx.lineWidth = s.width || 1.6; ctx.setLineDash(s.dash || []); ctx.beginPath();
      pts(s).forEach((p, k) => k ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]));
      ctx.stroke(); ctx.setLineDash([]);
    });
    (opts.points || []).forEach(pt => {
      const px = X(pt.x), py = Y(pt.y), col = pt.color || ink;
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(px, py, 3.5, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = col; ctx.setLineDash([2, 2]); ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px, h - pad.b); ctx.stroke(); ctx.setLineDash([]);
      if (pt.label) {
        ctx.font = "600 11px system-ui"; const tw = ctx.measureText(pt.label).width;
        const right = px + 6 + tw < w - pad.r; ctx.textAlign = right ? "left" : "right";
        ctx.fillText(pt.label, right ? px + 6 : px - 6, Math.max(pad.t + 22, py - 8)); ctx.font = "11px system-ui";
      }
    });
    if (opts.series.length > 1) {
      let lx = w - pad.r - 4; ctx.textAlign = "right";
      opts.series.slice().reverse().forEach(s => {
        const tw = ctx.measureText(s.label).width;
        ctx.fillStyle = cssVar("--panel"); ctx.globalAlpha = .85; ctx.fillRect(lx - tw - 3, pad.t, tw + 6, 14); ctx.globalAlpha = 1;
        ctx.fillStyle = s.color; ctx.fillText(s.label, lx, pad.t + 10); lx -= tw + 12;
      });
    }
    const scale = { xlo, xhi, l: pad.l, r: w - pad.r, t: pad.t, b: h - pad.b };
    canvas._vtScale = scale;
    if (canvas._vtCursorX !== undefined) cursor(canvas, canvas._vtCursorX);
    return scale;
  }

  /** Vertical cursor over a line chart at data x (kept in sync with the 3D playback). */
  function cursor(canvas, xv) {
    canvas._vtCursorX = xv;
    const sc = canvas._vtScale, host = canvas.parentElement; if (!sc || !host) return;
    let el = host.querySelector(":scope > .ccursor");
    if (!el) { el = document.createElement("i"); el.className = "ccursor"; el.setAttribute("aria-hidden", "true"); host.appendChild(el); }
    const u = Math.max(0, Math.min(1, (xv - sc.xlo) / (sc.xhi - sc.xlo)));
    el.style.left = (canvas.offsetLeft + sc.l + u * (sc.r - sc.l)) + "px";
    el.style.top = (canvas.offsetTop + sc.t) + "px"; el.style.height = (sc.b - sc.t) + "px";
    el.dataset.x = String(xv);
  }

  /** opts: { labels: [], values: [], colors: [], unit, limit: {y,label} } */
  function barChart(canvas, opts) {
    const { ctx, w, h } = setup(canvas);
    const ink = cssVar("--muted"), grid = cssVar("--grid");
    const pad = { l: 40, r: 8, t: 14, b: 40 };
    const vals = opts.values.map(v => (isFinite(v) ? v : 0));
    let hi = Math.max(...vals, opts.limit ? opts.limit.y : 0) * 1.12 || 1;
    const Y = v => pad.t + (1 - v / hi) * (h - pad.t - pad.b);
    ctx.font = "11px system-ui";
    niceTicks(0, hi, 3).forEach(t => {
      ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(pad.l, Y(t)); ctx.lineTo(w - pad.r, Y(t)); ctx.stroke();
      ctx.fillStyle = ink; ctx.textAlign = "right"; ctx.fillText(fmt(t), pad.l - 5, Y(t) + 4);
    });
    const n = vals.length, bw = (w - pad.l - pad.r) / n;
    vals.forEach((v, k) => {
      const x0 = pad.l + k * bw + bw * 0.18, ww = bw * 0.64;
      ctx.fillStyle = opts.colors[k]; ctx.fillRect(x0, Y(v), ww, Y(0) - Y(v));
      ctx.fillStyle = cssVar("--ink"); ctx.textAlign = "center"; ctx.fillText(fmt(v), x0 + ww / 2, Y(v) - 3);
      ctx.fillStyle = ink; String(opts.labels[k]).split("\n").forEach((ln, i) => ctx.fillText(ln, x0 + ww / 2, h - pad.b + 14 + i * 12));
    });
    if (opts.limit) {
      ctx.strokeStyle = cssVar("--fail"); ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(pad.l, Y(opts.limit.y)); ctx.lineTo(w - pad.r, Y(opts.limit.y)); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = cssVar("--fail"); ctx.textAlign = "left"; ctx.fillText(opts.limit.label, pad.l + 3, Y(opts.limit.y) - 3);
    }
  }

  window.VTCharts = { lineChart, barChart, cursor, cssVar };
})();
