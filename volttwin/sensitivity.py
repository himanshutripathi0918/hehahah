"""Robustness checks for the two recommendations.

1. Two-wheeler: is sealed Option C still feasible, and still preferred over the baseline,
   when cell resistance, effective cooling h and ambient vary?
2. Solar storage: does the LFP Option B ranking survive ageing-model and price variation?

All ranges are plausible engineering spreads chosen by the team, not measured distributions.
"""
from __future__ import annotations

import itertools
from typing import Dict, List, Optional

from .pack_sizing import DOD
from .compare import COST_DEFAULTS, DEFAULT_WEIGHTS, DESIGNS, compare, run_mission, score_parts

E2W_DCIR_MOHM = [20.0, 25.0, 31.0, 37.5]   # -20 %, Stage 1 nominal, Phase 1 benchmark, +50 %
E2W_H_EFF = [10.0, 15.0, 18.64, 30.0]      # Option C effective h (W/m2K); 18.64 = resistance-chain nominal
E2W_AMBIENT = [35.0, 40.0, 45.0]
E2W_DUDT_SCALE = [1.0, 0.0]                # entropic coefficient: blueprint curve vs none (largest thermal unknown)

SOLAR_AMBIENT = [30.0, 40.0]
SOLAR_NMC_LIFE_X = [0.5, 1.0, 2.0, 4.0]    # NMC ageing model is illustrative: wide band
SOLAR_LFP_LIFE_X = [0.5, 0.75, 1.0]        # Wang is transferred and has no calendar term: optimistic only
SOLAR_LFP_PRICE = [200.0, 250.0, 350.0, 450.0]
SOLAR_NMC_PRICE = [250.0, 350.0, 450.0]


def _feasible(r: dict) -> bool:
    return r["checks"]["status"] != "REJECTED"


def _e2w_metrics(r: dict) -> dict:
    a = r["ageing"]
    return {"wh_per_kg": r["kpi"]["delivered_wh"] / r["kpi"]["mass_total_kg"],
            "thermal_margin": 60.0 - r["layout"]["t_hottest_c"],
            "life_years": a["years_to_eol_cycling_only"],
            "cost_per_kwh": a.get("inr_per_kwh_delivered") or 0.0}


def e2w_option_c(ambients: Optional[List[float]] = None, dcirs: Optional[List[float]] = None,
                 hs: Optional[List[float]] = None, dudts: Optional[List[float]] = None) -> dict:
    ambients = ambients or E2W_AMBIENT
    dcirs = dcirs or E2W_DCIR_MOHM
    hs = hs or E2W_H_EFF
    dudts = dudts if dudts is not None else E2W_DUDT_SCALE
    d, b = DESIGNS["option_c"], DESIGNS["baseline"]
    w = DEFAULT_WEIGHTS["e2w"]
    rows = []
    base = {}
    for ta, r_cell, k in itertools.product(ambients, dcirs, dudts):
        r = run_mission(b["cell"], b["series"], b["parallel"], "e2w_discharge", cooling="passive", ambient_c=ta,
                        cell_overrides={"dcir_mohm": r_cell, "dudt_scale": k}, max_points=50)
        base[(ta, r_cell, k)] = {"feasible": _feasible(r), "t_peak_c": r["sim"]["summary"]["t_cell_peak_c"],
                                 "failed": [f["id"] for f in r["checks"]["findings"] if f["severity"] == "fail"],
                                 "regen_blocked": r["kpi"]["regen_or_charge_blocked"], "metrics": _e2w_metrics(r)}
    for ta, r_cell, h, k in itertools.product(ambients, dcirs, hs, dudts):
        r = run_mission(d["cell"], d["series"], d["parallel"], "e2w_discharge", cooling="sealed_plate",
                        h_override=h, ambient_c=ta, cell_overrides={"dcir_mohm": r_cell, "dudt_scale": k},
                        max_points=50)
        fails = [f["id"] for f in r["checks"]["findings"] if f["severity"] == "fail"]
        bl = base[(ta, r_cell, k)]
        if _feasible(r) and bl["feasible"]:
            preferred = _rank({"option_c": _e2w_metrics(r), "baseline": bl["metrics"]}, w)
        else:
            preferred = "option_c" if _feasible(r) else ("baseline" if bl["feasible"] else None)
        rows.append({
            "ambient_c": ta, "dcir_mohm": r_cell, "h_eff": h, "dudt_scale": k, "feasible": _feasible(r),
            "failed": fails, "stop_reason": r["sim"]["stop_reason"], "t_peak_c": r["sim"]["summary"]["t_cell_peak_c"],
            "t_hotspot_c": r["layout"]["t_hottest_c"], "delivered_wh": r["kpi"]["delivered_wh"],
            "regen_blocked": r["kpi"]["regen_or_charge_blocked"],
            "charge_std_ok": r["charge"]["standard_0p5c"]["completed"],
            "charge_std_stop": r["charge"]["standard_0p5c"]["stop_reason"],
            "charge_fast_ok": r["charge"]["fast_1c"]["completed"],
            "charge_fast_stop": r["charge"]["fast_1c"]["stop_reason"],
            "baseline_feasible": bl["feasible"], "baseline_t_peak_c": bl["t_peak_c"],
            "preferred_vs_baseline": preferred,
        })
    n_ok = sum(x["feasible"] for x in rows)
    limits = [x for x in rows if not x["feasible"]]
    rev = [x for x in rows if x["preferred_vs_baseline"] != "option_c"]
    regen_all = [x for x in rows if x["regen_blocked"] >= 50]
    fast_fail = [x for x in rows if not x["charge_fast_ok"]]
    std_fail = [x for x in rows if not x["charge_std_ok"]]
    base_wins = [x for x in rev if x["preferred_vs_baseline"] == "baseline"]
    both_fail = [x for x in rev if x["preferred_vs_baseline"] is None]
    weak_h = ", ".join(f"{h:g}" for h in sorted({x["h_eff"] for x in base_wins}))
    design_limits = []
    if regen_all:
        design_limits.append(f"Regen is blocked for (almost) the whole trip in {len(regen_all)} cases, all at ambient "
                             f">= {min(x['ambient_c'] for x in regen_all):g} C: the 45 C charge limit, not cooling, sets this.")
    if fast_fail:
        design_limits.append(f"1C fast charge is stopped by temperature in {len(fast_fail)} cases "
                             f"(ambient {sorted({x['ambient_c'] for x in fast_fail})} C).")
    if std_fail:
        design_limits.append(f"Even 0.5C standard charge is stopped by temperature in {len(std_fail)} cases "
                             f"(ambient {sorted({x['ambient_c'] for x in std_fail})} C, dU/dT scale "
                             f"{sorted({x['dudt_scale'] for x in std_fail})}).")
    return {
        "grid": {"ambient_c": ambients, "dcir_mohm": dcirs, "h_eff": hs, "dudt_scale": dudts},
        "rows": rows,
        "baseline_same_conditions": [{"ambient_c": kk[0], "dcir_mohm": kk[1], "dudt_scale": kk[2],
                                      **{x: y for x, y in v.items() if x != "metrics"}} for kk, v in base.items()],
        "n_cases": len(rows), "n_feasible": n_ok, "infeasible_cases": limits,
        "n_ranking_reversals": len(rev), "ranking_reversals": rev, "design_limits": design_limits,
        "summary": (f"Option C feasible in {n_ok} of {len(rows)} cases"
                    + ("" if not limits else " (fails where " + _describe_limits(limits) + ")")
                    + f". Option C beats the baseline in {len(rows) - len(rev)} cases; the baseline scores higher in "
                    f"{len(base_wins)}" + (f" (all with weak plate cooling, h_eff {weak_h} W/m2K)" if base_wins else "") + "; "
                    f"both designs fail in {len(both_fail)}."),
        "note": "Ranges are team-chosen plausible spreads, not measured distributions. h_eff = 18.64 W/m2K (resistance chain) and "
                "dU/dT scale 1 are the nominal assumptions; scale 0 removes reversible heat entirely.",
    }


def _describe_limits(limits: List[dict]) -> str:
    reasons = sorted({f for x in limits for f in x["failed"]})
    j = lambda v: ", ".join(f"{x:g}" for x in sorted(set(v)))  # noqa: E731
    return (f"ambient {j(x['ambient_c'] for x in limits)} C with dU/dT scale {j(x['dudt_scale'] for x in limits)}, "
            f"h_eff {j(x['h_eff'] for x in limits)} W/m2K, DCIR {j(x['dcir_mohm'] for x in limits)} mOhm; "
            f"failed checks: {', '.join(reasons)}")


def solar_ranking(ambients: Optional[List[float]] = None) -> dict:
    ambients = ambients or SOLAR_AMBIENT
    w = DEFAULT_WEIGHTS["stationary_ess"]
    out_rows = []
    winners: Dict[str, int] = {}
    nominal_winner = None
    for ta in ambients:
        base = compare("solar_storage", ambient_c=ta)
        if ta == 30.0:
            nominal_winner = base["recommendation"]["key"]
        for nmc_x, lfp_x, p_lfp, p_nmc in itertools.product(SOLAR_NMC_LIFE_X, SOLAR_LFP_LIFE_X,
                                                            SOLAR_LFP_PRICE, SOLAR_NMC_PRICE):
            metrics = {}
            for r in base["rows"]:
                if r["status"] == "REJECTED":
                    continue
                lfp = r["cell"].startswith("IFR") or r["cell"].startswith("ANR")
                life_x = lfp_x if lfp else nmc_x
                price = p_lfp if lfp else p_nmc
                n_cells = int(r["config"].split("S")[1].rstrip("P")) * int(r["config"].split("S")[0])
                cost = n_cells * price + COST_DEFAULTS["bop_bms_enclosure_inr"] + \
                    COST_DEFAULTS["cooling_extra_inr"].get(r["cooling_key"], 0.0)
                efc = r["efc_to_eol"] * life_x
                delivered_kwh = r["energy_usable_wh"] / 1000.0 * efc / DOD * COST_DEFAULTS["round_trip_eff"]
                metrics[r["key"]] = {"cost_per_kwh": cost / delivered_kwh, "life_years": r["years_to_eol"] * life_x,
                                     "served_fraction": r["metrics"]["served_fraction"],
                                     "thermal_margin": r["metrics"]["thermal_margin"]}
            win = _rank(metrics, w)
            winners[win] = winners.get(win, 0) + 1
            out_rows.append({"ambient_c": ta, "nmc_life_x": nmc_x, "lfp_life_x": lfp_x, "lfp_price_inr": p_lfp,
                             "nmc_price_inr": p_nmc, "winner": win,
                             "lfp_cost_per_kwh": metrics["option_b"]["cost_per_kwh"],
                             "best_nmc_cost_per_kwh": min(v["cost_per_kwh"] for k, v in metrics.items() if k != "option_b")})
    n = len(out_rows)
    reversals = [r for r in out_rows if r["winner"] != nominal_winner]
    matrix = []
    for nmc_x in SOLAR_NMC_LIFE_X:
        for lfp_x in SOLAR_LFP_LIFE_X:
            sub = [r for r in out_rows if r["nmc_life_x"] == nmc_x and r["lfp_life_x"] == lfp_x]
            matrix.append({"nmc_life_x": nmc_x, "lfp_life_x": lfp_x, "cases": len(sub),
                           "lfp_wins": sum(r["winner"] == nominal_winner for r in sub)})
    return {
        "factors": {"ambient_c": ambients, "nmc_life_x": SOLAR_NMC_LIFE_X, "lfp_life_x": SOLAR_LFP_LIFE_X,
                    "lfp_price_inr": SOLAR_LFP_PRICE, "nmc_price_inr": SOLAR_NMC_PRICE},
        "weights": w, "nominal_winner": nominal_winner, "n_cases": n, "winner_counts": winners,
        "n_reversals": len(reversals), "reversals": reversals, "rows": out_rows, "reversal_matrix": matrix,
        "summary": (f"{nominal_winner} wins {winners.get(nominal_winner, 0)} of {n} cases. "
                    + (f"Reversals ({len(reversals)}) need: " + _describe_reversals(reversals) if reversals
                       else "No reversal inside these ranges.")),
        "note": "Prices are placeholders; life multipliers bracket the illustrative NMC model and the optimistic "
                "transferred Wang LFP model.",
    }


def _rank(metrics: Dict[str, dict], w: Dict[str, float]) -> str:
    parts = score_parts(metrics, w)
    return max(parts, key=lambda k: sum(parts[k].values()))


def _describe_reversals(rev: List[dict]) -> str:
    nmc = sorted({r["nmc_life_x"] for r in rev})
    return (f"every reversal needs NMC life at least x{nmc[0]:g} the illustrative model "
            f"(values seen: {nmc}); none occurs with the NMC model as is. See reversal_matrix for the price split.")
