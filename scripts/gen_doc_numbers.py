"""Fill every engine-derived number in the docs from the engine itself.

Docs mark a number as  <!--n:key-->value<!--/n-->  (the markers do not render in Markdown).
  python3 scripts/gen_doc_numbers.py           # recompute, rewrite the marked values + docs/generated/engine_numbers.*
  python3 scripts/gen_doc_numbers.py --check   # exit 1 and list the drift if any marked value no longer matches
tests/test_doc_numbers.py runs the check, so the suite fails when the docs and the engine disagree.
"""
from __future__ import annotations

import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from volttwin.compare import compare, run_mission  # noqa: E402
from volttwin.compare import DESIGNS  # noqa: E402
from volttwin.sensitivity import e2w_option_c, solar_ranking  # noqa: E402

DOCS = ["docs/judge_demo_script.md", "docs/stage3_handoff.md", "docs/stage2.md"]
MARK = re.compile(r"<!--n:([a-z0-9_]+)-->(.*?)<!--/n-->", re.S)


def _run(key: str, preset: str = "e2w_discharge") -> dict:
    d = DESIGNS[key]
    return run_mission(d["cell"], d["series"], d["parallel"], preset, cooling=d["cooling"])


def _span(vals, unit="") -> str:
    vals = sorted(set(vals))
    f = lambda v: f"{v:g}"  # noqa: E731
    return f"{f(vals[0])}{unit}" if len(vals) == 1 else f"{f(vals[0])}–{f(vals[-1])}{unit}"


def compute() -> dict:
    n = {}
    # ---- two-wheeler mission, Option C (selected) vs Baseline, nominal settings
    c, b = _run("option_c"), _run("baseline")
    n["ride_min"] = f"{c['sim']['stop_time_s'] / 60:.0f}"
    n["c_range_km"] = f"{c['kpi']['indicative_range_km']:.0f}"
    n["c_peak_c"] = f"{c['sim']['summary']['t_cell_peak_c']:.1f}"
    n["c_hotspot_c"] = f"{c['layout']['t_hottest_c']:.1f}"
    n["c_delivered_wh"] = f"{c['kpi']['delivered_wh']:,.0f}"
    n["c_fast_min"] = f"{c['kpi']['charge_time_fast_min']:.0f}"
    n["b_peak_c"] = f"{b['sim']['summary']['t_cell_peak_c']:.1f}"
    n["b_regen_blocked"] = f"{b['kpi']['regen_or_charge_blocked']}"
    ts, tc = b["sim"]["series"]["t_s"], b["sim"]["series"]["t_cell_c"]
    first = next((t for t, x in zip(ts, tc) if round(x, 1) > 45.0), None)
    n["b_first_above_45_min"] = "never" if first is None else f"{first / 60:.0f}"
    n["end_delta_k"] = f"{round(b['sim']['summary']['t_cell_end_c'], 1) - round(c['sim']['summary']['t_cell_end_c'], 1):.1f}"
    n["peak_delta_k"] = f"{round(b['sim']['summary']['t_cell_peak_c'], 1) - round(c['sim']['summary']['t_cell_peak_c'], 1):.1f}"

    # ---- solar comparison
    s = {x["key"]: x for x in compare("solar_storage")["rows"]}
    nmc = [s[k] for k in ("baseline", "option_a", "option_c")]
    n["lfp_years"] = f"{s['option_b']['years_to_eol']:.1f}"
    n["nmc_years"] = f"{s['baseline']['years_to_eol']:.1f}"
    n["lfp_inr_kwh"] = f"{s['option_b']['inr_per_kwh_delivered']:.0f}"
    n["nmc_inr_kwh"] = _span([round(x["inr_per_kwh_delivered"]) for x in nmc])
    n["nmc_efc"] = f"{s['baseline']['efc_to_eol']:.0f}"

    # ---- solar robustness
    r = solar_ranking()
    wc = r["winner_counts"]
    n["solar_cases"] = f"{r['n_cases']}"
    n["lfp_wins"] = f"{wc.get('option_b', 0)}"
    n["solar_other_winners"] = "; ".join(f"{k.replace('option_', 'option ').replace('option a', 'option A').replace('option c', 'option C')} {v}"
                                         for k, v in sorted(wc.items(), key=lambda kv: -kv[1]) if k != "option_b")
    mtx = {(m["nmc_life_x"], m["lfp_life_x"]): m for m in r["reversal_matrix"]}
    for x in (2.0, 4.0):
        cells = [mtx[(x, l)] for l in sorted({k[1] for k in mtx})]
        n[f"lfp_wins_at_nmc_x{int(x)}"] = ", ".join(str(m["lfp_wins"]) for m in cells) + f" of {cells[0]['cases']}"

    # ---- two-wheeler robustness (Option C over DCIR x h_eff x ambient x entropic term)
    e = e2w_option_c()
    rows = e["rows"]
    n["e2w_cases"] = f"{e['n_cases']}"
    n["e2w_feasible"] = f"{e['n_feasible']}"
    n["e2w_infeasible"] = f"{e['n_cases'] - e['n_feasible']}"
    bw = [x for x in e["ranking_reversals"] if x["preferred_vs_baseline"] == "baseline"]
    if bw:
        ent = sorted({"on" if x["dudt_scale"] else "off" for x in bw})
        n["e2w_baseline_wins"] = (f"{len(bw)} cases, all with weak plate cooling (h_eff {_span([x['h_eff'] for x in bw], ' W/m²K')}), "
                                  f"entropic term {' or '.join(ent)}, DCIR {_span([x['dcir_mohm'] for x in bw], ' mΩ')}, "
                                  f"at {_span([x['ambient_c'] for x in bw], ' °C')}")
    else:
        n["e2w_baseline_wins"] = "0 cases"
    ff = [x for x in rows if not x["charge_fast_ok"]]
    per = ", ".join(f"{sum(1 for x in ff if x['ambient_c'] == a)} at {a:g} °C" for a in sorted({x["ambient_c"] for x in rows}))
    n["e2w_fast_fail"] = f"{len(ff)} of {len(rows)} cases ({per})"
    nom = [x for x in rows if x["ambient_c"] == 35.0 and x["dcir_mohm"] == 25.0 and x["h_eff"] == 20.0 and x["dudt_scale"] == 1.0]
    n["e2w_hotspot_nominal_c"] = f"{nom[0]['t_hotspot_c']:.1f}" if nom else "n/a"
    w = max(rows, key=lambda x: x["t_hotspot_c"])
    n["e2w_hotspot_worst"] = (f"{w['t_hotspot_c']:.1f} °C worst case ({w['ambient_c']:g} °C, {w['dcir_mohm']:g} mΩ, h {w['h_eff']:g})")
    return n


def apply(n: dict, write: bool) -> list:
    drift = []
    for rel in DOCS:
        p = ROOT / rel
        txt = p.read_text(encoding="utf-8")

        def sub(m):
            k, old = m.group(1), m.group(2)
            if k not in n:
                drift.append(f"{rel}: unknown key {k}")
                return m.group(0)
            if old != n[k]:
                drift.append(f"{rel}: {k} says {old!r}, engine gives {n[k]!r}")
            return f"<!--n:{k}-->{n[k]}<!--/n-->"

        new = MARK.sub(sub, txt)
        if write and new != txt:
            p.write_text(new, encoding="utf-8")
    gen = ROOT / "docs/generated/engine_numbers.json"
    current = json.loads(gen.read_text()) if gen.exists() else None
    if current != n:
        drift.append("docs/generated/engine_numbers.json is out of date")
        if write:
            gen.write_text(json.dumps(n, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            md = ["# Engine numbers used in the docs", "",
                  "Generated by `scripts/gen_doc_numbers.py` from live engine runs. Do not edit by hand.", "",
                  "| Key | Value |", "|---|---|"] + [f"| `{k}` | {v} |" for k, v in n.items()]
            (ROOT / "docs/generated/engine_numbers.md").write_text("\n".join(md) + "\n", encoding="utf-8")
    return drift


if __name__ == "__main__":
    check = "--check" in sys.argv
    d = apply(compute(), write=not check)
    if check:
        print("\n".join(d) if d else "docs match the engine")
        sys.exit(1 if d else 0)
    print("updated:" if d else "already up to date", *d, sep="\n  ")
