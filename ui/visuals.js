/* VoltTwin data visuals (dependency-free, offline): radar, dashboard gauges, scooter context view,
 * 2D heat map, energy Sankey. Every value drawn comes from engine results passed in by the caller. */
(function () {
  "use strict";
  const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || "#888";
  function setup(canvas) {
    const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth || 300, h = canvas.clientHeight || 200;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  /** Radar: axes [{label, hint}], series [{label, color, values: 0..1 per axis, raw: [text per axis]}]. */
  function radar(canvas, axes, series) {
    const { ctx, w, h } = setup(canvas), cx = w / 2, cy = h / 2 + 16, R = Math.min(w, h - 30) / 2 - 48, n = axes.length;
    const ink = cssVar("--muted"), grid = cssVar("--grid"), ang = k => -Math.PI / 2 + k * 2 * Math.PI / n;
    ctx.font = "11px system-ui"; ctx.lineWidth = 1;
    [0.25, 0.5, 0.75, 1].forEach(r => {
      ctx.strokeStyle = grid; ctx.beginPath();
      for (let k = 0; k <= n; k++) { const a = ang(k % n), x = cx + Math.cos(a) * R * r, y = cy + Math.sin(a) * R * r; k ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      ctx.stroke();
    });
    axes.forEach((ax, k) => {
      const a = ang(k); ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); ctx.stroke();
      const lx = cx + Math.cos(a) * (R + 14), ly = cy + Math.sin(a) * (R + 14);
      ctx.fillStyle = cssVar("--ink"); ctx.textAlign = Math.abs(Math.cos(a)) < 0.2 ? "center" : Math.cos(a) > 0 ? "left" : "right";
      ctx.font = "600 11px system-ui"; ctx.fillText(ax.label, lx, ly + (Math.sin(a) > 0.5 ? 10 : Math.sin(a) < -0.5 ? -4 : 4));
      if (ax.hint) { ctx.font = "10px system-ui"; ctx.fillStyle = ink; ctx.fillText(ax.hint, lx, ly + (Math.sin(a) > 0.5 ? 22 : Math.sin(a) < -0.5 ? -16 : 16)); }
    });
    series.forEach(s => {
      ctx.strokeStyle = s.color; ctx.fillStyle = s.color; ctx.lineWidth = 2; ctx.setLineDash(s.dash || []);
      ctx.beginPath();
      s.values.forEach((v, k) => { const a = ang(k), r = R * Math.max(0.02, Math.min(1, v)); const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r; k ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
      ctx.closePath(); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 0.12; ctx.fill(); ctx.globalAlpha = 1;
    });
    let lx = 8; ctx.font = "11px system-ui"; ctx.textAlign = "left";
    series.forEach(s => { ctx.fillStyle = s.color; ctx.fillRect(lx, 8, 10, 10); ctx.fillStyle = cssVar("--ink"); ctx.fillText(s.label, lx + 14, 17); lx += ctx.measureText(s.label).width + 30; });
  }

  /** Semicircle gauge (SVG). */
  function gauge(el, { label, unit, min, max, value, digits = 1, marks = [], color }) {
    const u = Math.max(0, Math.min(1, (value - min) / ((max - min) || 1))), R = 46, cx = 60, cy = 58;
    const pt = f => [cx + Math.cos(Math.PI * (1 - f)) * R, cy - Math.sin(Math.PI * (1 - f)) * R];
    const arc = (f0, f1) => { const [x0, y0] = pt(f0), [x1, y1] = pt(f1); return `M${x0.toFixed(1)},${y0.toFixed(1)} A${R},${R} 0 0 1 ${x1.toFixed(1)},${y1.toFixed(1)}`; };
    const [nx, ny] = pt(u);
    el.innerHTML = `<svg viewBox="0 0 120 78" role="img" aria-label="${esc(label)} ${value.toFixed(digits)} ${esc(unit)}">
      <path d="${arc(0, 1)}" class="g-track"/>${u > 0.001 ? `<path d="${arc(0, u)}" class="g-val" style="stroke:${color || "var(--accent)"}"/>` : ""}
      ${marks.map(m => { const f = (m.v - min) / ((max - min) || 1); if (f < 0 || f > 1) return ""; const [a, b] = pt(f), [c, d] = [cx + (a - cx) * 0.78, cy + (b - cy) * 0.78]; return `<line x1="${a.toFixed(1)}" y1="${b.toFixed(1)}" x2="${c.toFixed(1)}" y2="${d.toFixed(1)}" class="g-mark"><title>${esc(m.label)}</title></line>`; }).join("")}
      <line x1="${cx}" y1="${cy}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" class="g-needle"/><circle cx="${cx}" cy="${cy}" r="3.5" class="g-hub"/>
      <text x="${cx}" y="${cy + 17}" class="g-num">${value.toFixed(digits)}<tspan class="g-unit"> ${esc(unit)}</tspan></text></svg><span class="g-lab">${esc(label)}</span>`;
    el.dataset.value = value.toFixed(digits);
  }

  /** 2D heat map of the cell grid (S x P), colours from the shared legend ramp. cells: [{i,j,t}] */
  function heatmap(canvas, cells, tmin, tChg, rampCss) {
    const { ctx, w, h } = setup(canvas);
    const S = 1 + Math.max(...cells.map(c => c.i)), P = 1 + Math.max(...cells.map(c => c.j));
    const pad = 22, cw = (w - pad - 8) / S, ch = (h - pad - 8) / P;
    let hot = cells[0];
    cells.forEach(c => { if (c.t > hot.t) hot = c; });
    cells.forEach(c => {
      const x = pad + c.i * cw, y = 6 + c.j * ch;
      ctx.fillStyle = rampCss((c.t - tmin) / 15); ctx.fillRect(x + 1, y + 1, cw - 2, ch - 2);
      if (c.t > tChg) { ctx.strokeStyle = "#fde68a"; ctx.lineWidth = 1; ctx.strokeRect(x + 1.5, y + 1.5, cw - 3, ch - 3); }
    });
    ctx.strokeStyle = cssVar("--ink"); ctx.lineWidth = 2; ctx.strokeRect(pad + hot.i * cw + 1, 6 + hot.j * ch + 1, cw - 2, ch - 2);
    ctx.fillStyle = cssVar("--muted"); ctx.font = "10px system-ui"; ctx.textAlign = "center";
    for (let i = 0; i < S; i++) if (i % 2 === 0 || S < 14) ctx.fillText(String(i + 1), pad + (i + 0.5) * cw, h - 4);
    ctx.textAlign = "right"; for (let j = 0; j < P; j++) ctx.fillText(String(j + 1), pad - 4, 6 + (j + 0.6) * ch);
    return hot;
  }

  /** Energy Sankey (SVG) from engine totals. Left: chemical (OCV) energy -> delivered + I2R losses (one scale).
   *  Right: heat generated (incl. entropic) -> to ambient + stored in the cells (its own scale, labelled). */
  function sankey(el, e, fmt) {
    const W = 820, H = 236, y0 = 34, k = 130 / Math.max(e.chemical_wh, 1), kh = 130 / Math.max(e.heat_generated_wh, 1);
    const th = v => Math.max(2, v);
    const band = (x0, ya, x1, yb, t, cls, title) => `<path d="M${x0},${ya} C${(x0 + x1) / 2},${ya} ${(x0 + x1) / 2},${yb} ${x1},${yb} L${x1},${yb + t} C${(x0 + x1) / 2},${yb + t} ${(x0 + x1) / 2},${ya + t} ${x0},${ya + t} Z" class="${cls}"><title>${esc(title)}</title></path>`;
    const tChem = th(e.chemical_wh * k), tDel = th(e.delivered_wh * k), tOhm = th(e.ohmic_loss_wh * k), tPol = th(e.polarization_loss_wh * k);
    const xa = 150, xb = 360;
    let svg = `<svg viewBox="0 0 ${W} ${H}" class="sankey" role="img" aria-label="Energy flow from engine totals">`;
    svg += `<text x="${xa - 10}" y="${y0 - 14}" class="sk-s" text-anchor="end">electrical energy (Wh)</text>`;
    svg += `<rect x="${xa - 10}" y="${y0}" width="10" height="${tChem}" class="sk-node"/>`;
    svg += `<text x="${xa - 16}" y="${y0 + 14}" class="sk-l" text-anchor="end">Chemical energy drawn</text><text x="${xa - 16}" y="${y0 + 30}" class="sk-v" text-anchor="end">${fmt(e.chemical_wh)} Wh</text>`;
    svg += `<text x="${xa - 16}" y="${y0 + 46}" class="sk-s" text-anchor="end">usable rating ${fmt(e.usable_wh)} Wh</text>`;
    svg += band(xa, y0, xb, y0, tDel, "sk-del", `Delivered ${fmt(e.delivered_wh)} Wh`);
    const yO = y0 + tDel + 22, yP = yO + tOhm + 20;
    svg += band(xa, y0 + tDel, xb, yO, tOhm, "sk-loss", `Ohmic loss ${fmt(e.ohmic_loss_wh)} Wh`);
    svg += band(xa, y0 + tDel + tOhm, xb, yP, tPol, "sk-loss2", `Polarization loss ${fmt(e.polarization_loss_wh)} Wh`);
    svg += `<text x="${xb + 8}" y="${y0 + 16}" class="sk-l">Delivered to the load</text><text x="${xb + 8}" y="${y0 + 32}" class="sk-v">${fmt(e.delivered_wh)} Wh</text>`;
    svg += `<text x="${xb + 8}" y="${yO + tOhm / 2 + 4}" class="sk-l">I²R ohmic heat ${fmt(e.ohmic_loss_wh)} Wh</text>`;
    svg += `<text x="${xb + 8}" y="${yP + tPol / 2 + 4}" class="sk-l">Polarization heat ${fmt(e.polarization_loss_wh)} Wh</text>`;
    // heat balance, own scale
    const xc = 600, xd = 690, tGen = th(e.heat_generated_wh * kh), tAmb = th(Math.max(0, e.heat_to_ambient_wh) * kh), tSto = th(Math.max(0, e.heat_stored_wh) * kh);
    svg += `<line x1="560" x2="560" y1="${y0 - 20}" y2="${H - 6}" class="sk-sep"/>`;
    svg += `<text x="${xc - 10}" y="${y0 - 14}" class="sk-s" text-anchor="middle">heat (own scale)</text>`;
    svg += `<rect x="${xc - 10}" y="${y0}" width="10" height="${tGen}" class="sk-heat"/>`;
    svg += band(xc, y0, xd, y0, tAmb, "sk-ambb", `To ambient ${fmt(e.heat_to_ambient_wh)} Wh`);
    svg += band(xc, y0 + tAmb, xd, y0 + tAmb + 14, tSto, "sk-stob", `Stored in the cells ${fmt(e.heat_stored_wh)} Wh`);
    const yG = Math.max(y0 + tGen, y0 + tAmb + 14 + tSto) + 20;
    svg += `<text x="${xc - 14}" y="${yG}" class="sk-l" text-anchor="start">Heat generated ${fmt(e.heat_generated_wh)} Wh</text>`;
    svg += `<text x="${xc - 14}" y="${yG + 14}" class="sk-s">incl. entropic ${fmt(e.reversible_heat_wh)} Wh</text>`;
    svg += `<text x="${xd + 6}" y="${y0 + 14}" class="sk-l">To ambient</text><text x="${xd + 6}" y="${y0 + 28}" class="sk-v">${fmt(e.heat_to_ambient_wh)} Wh</text>`;
    svg += `<text x="${xd + 6}" y="${y0 + tAmb + 14 + tSto / 2 + 4}" class="sk-l">Stored in cells ${fmt(e.heat_stored_wh)} Wh</text>`;
    svg += `</svg>`;
    el.innerHTML = svg;
    el.dataset.delivered = String(e.delivered_wh);
  }

  /** Scooter context view: a small scooter on a looping road. Road offset = cumulative pack energy at time t
   *  (illustrative motion that follows pack power); the pack under the floorboard takes the cell colour. */
  function scooter(canvas, { roadOffset, powerW, packColor, regen }) {
    const { ctx, w, h } = setup(canvas), ground = h - 22, ink = cssVar("--ink"), muted = cssVar("--muted");
    ctx.fillStyle = cssVar("--grid"); ctx.fillRect(0, ground, w, 22);
    ctx.strokeStyle = muted; ctx.setLineDash([22, 18]); ctx.lineDashOffset = -roadOffset; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(0, ground + 11); ctx.lineTo(w, ground + 11); ctx.stroke(); ctx.setLineDash([]);
    // trees/posts scroll at half the road speed for depth
    ctx.fillStyle = muted; ctx.globalAlpha = 0.35;
    for (let k = -1; k < w / 90 + 2; k++) { const x = ((k * 90 - roadOffset * 0.5) % (w + 90) + w + 90) % (w + 90) - 45; ctx.fillRect(x, ground - 34, 3, 34); ctx.beginPath(); ctx.arc(x + 1.5, ground - 38, 9, 0, Math.PI * 2); ctx.fill(); }
    ctx.globalAlpha = 1;
    const cx = w / 2 - 50, wy = ground - 12, rot = roadOffset / 12;
    const wheel = x => { ctx.strokeStyle = ink; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(x, wy, 12, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = 1.5; for (let s = 0; s < 3; s++) { const a = rot + s * 2.094; ctx.beginPath(); ctx.moveTo(x, wy); ctx.lineTo(x + Math.cos(a) * 11, wy + Math.sin(a) * 11); ctx.stroke(); } };
    wheel(cx); wheel(cx + 96);
    ctx.fillStyle = cssVar("--panel"); ctx.strokeStyle = ink; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(cx - 6, wy - 14); ctx.lineTo(cx + 18, wy - 22); ctx.lineTo(cx + 74, wy - 22); ctx.lineTo(cx + 84, wy - 46); ctx.lineTo(cx + 92, wy - 46); ctx.lineTo(cx + 104, wy - 12); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx + 84, wy - 46); ctx.lineTo(cx + 78, wy - 66); ctx.lineTo(cx + 66, wy - 66); ctx.stroke();  // handlebar
    ctx.beginPath(); ctx.moveTo(cx + 2, wy - 30); ctx.lineTo(cx + 34, wy - 30); ctx.stroke();  // seat
    // battery pack under the floorboard
    ctx.fillStyle = packColor; ctx.fillRect(cx + 22, wy - 20, 48, 9); ctx.strokeStyle = ink; ctx.lineWidth = 1; ctx.strokeRect(cx + 22, wy - 20, 48, 9);
    ctx.fillStyle = muted; ctx.font = "10px system-ui"; ctx.textAlign = "center";
    ctx.fillText("pack", cx + 46, wy + 4);
    ctx.textAlign = "right"; ctx.fillStyle = regen ? cssVar("--ok") : ink; ctx.font = "600 11px system-ui";
    ctx.fillText(`${regen ? "regen " : ""}${Math.abs(powerW) >= 1000 ? (powerW / 1000).toFixed(2) + " kW" : powerW.toFixed(0) + " W"} pack power`, w - 8, 16);
    ctx.font = "10px system-ui"; ctx.fillStyle = muted; ctx.fillText("motion is illustrative (follows pack power; the engine has no speed trace)", w - 8, 30);
  }

  window.VTVis = { radar, gauge, heatmap, sankey, scooter, setup };
})();
