"""Mission runs, design comparison, cost assumptions, and source reconciliation."""
from __future__ import annotations

import math
import time
from typing import Dict, List, Optional

from . import ageing
from .bms_rules import DesignContext, check_design
from .cells import CELLS, Cell, cell_with_overrides
from .ecm_thermal import COOLING_PRESETS, Segment, ThermalConfig, constant_current, simulate
from .layout import evaluate_layout
from .pack_sizing import DOD, PackDesign, flat, size_pack
from .presets import E2W_WH_PER_KM, PRESETS, build

# Option C: cells sealed in an IPX7 housing on an aluminium conduction plate (no fan). The effective
# h = 20 W/m2K is an ASSUMED, UNVALIDATED concept value (not derived, not measured); it is swept 10-30 in
# the robustness grid. A resistance-chain check (scripts/thermal_chain_option_c.py) is kept as a caveat.
SEALED_PLATE_H = 20.0
COOLING_PRESETS.setdefault("sealed_plate", ThermalConfig(
    "cell_h", SEALED_PLATE_H, open_air_cooling=False,
    label="sealed IPX7 housing + aluminium conduction plate, effective h = 20 W/m2K (assumed, unvalidated, needs test)"))

# Placeholder prices: NOT market data. Shown as editable inputs in the UI.
COST_DEFAULTS = {
    "cell_price_inr": {"INR21700-50E": 350.0, "IFR26650-33A": 250.0, "ANR26650M1-B": 600.0, "IFR26650-3200": 220.0},
    "bop_bms_enclosure_inr": 6000.0,
    "cooling_extra_inr": {"passive": 0.0, "forced_air": 1500.0, "forced_air_high": 2500.0, "sealed_plate": 2500.0,
                          "round1_passive": 0.0, "round1_forced": 1500.0},
    "fan_power_w": {"forced_air": 6.0, "forced_air_high": 15.0, "round1_forced": 6.0},
    "round_trip_eff": 0.95,
    "note": "Placeholder assumptions for illustration. Replace with supplier quotes before any cost claim.",
}

from .designs import DESIGNS  # noqa: E402  (single source: volttwin/designs.py)

COOLING_MASS_KG = {"passive": 0.0, "forced_air": 0.6, "forced_air_high": 0.9, "sealed_plate": 0.9,
                   "round1_passive": 0.0, "round1_forced": 1.0}  # assumed hardware mass (fan/duct, plate/fins)

DEFAULT_WEIGHTS = {
    "e2w": {"wh_per_kg": 0.35, "thermal_margin": 0.25, "life_years": 0.20, "cost_per_kwh": 0.20},
    "stationary_ess": {"cost_per_kwh": 0.40, "life_years": 0.30, "served_fraction": 0.20, "thermal_margin": 0.10},
}
HIGHER_IS_BETTER = {"wh_per_kg": True, "thermal_margin": True, "life_years": True, "cost_per_kwh": False,
                    "served_fraction": True}

NEXT_STEP = {
    ("e2w", "option_c"): "Bench next: HPPC on the 50E to replace assumed R0/R1, then measure the effective h of a "
                         "sealed plate housing on a 1S9P sub-block at 35 and 45 C before any 13S9P build.",
    ("e2w", "baseline"): "Bench next: HPPC on the 50E and a passive 1S9P thermal test; confirm regen blocking above 45 C.",
    ("stationary_ess", "option_b"): "Bench next: obtain the PLB IFR26650-33A OEM datasheet, run HPPC and a 25/45 C "
                                    "cycle-ageing check, and replace placeholder prices with quotes.",
}
NEXT_STEP_DEFAULT = "Bench next: HPPC on the selected cell to replace assumed ECM parameters, then a sub-block thermal test."

MISSION_DUTY = {  # for ageing / cost; assumed
    "e2w": {"cycles_per_day": 1.0, "dod": DOD},
    "stationary_ess": {"cycles_per_day": 1.0, "dod": DOD},
}


def make_cell(cell_key: str, overrides: Optional[dict] = None) -> Cell:
    ov = dict(overrides or {})
    dcir = ov.pop("dcir_mohm", None)
    r0_frac = ov.pop("r0_fraction", 0.6)
    if dcir is not None:
        ov["r0_mohm"] = dcir * r0_frac
        ov["r1_mohm"] = dcir * (1 - r0_frac)
    return cell_with_overrides(cell_key, **ov)


def run_mission(cell_key: str, series: int, parallel: int, preset: str, *, cooling: str = "passive",
                ambient_c: Optional[float] = None, gap_mm: float = 2.0, layout: str = "staggered",
                thermistors: Optional[List[dict]] = None, cell_overrides: Optional[dict] = None,
                h_override: Optional[float] = None, mass_limit_kg: Optional[float] = 15.0,
                cost: Optional[dict] = None, max_points: int = 1500, active_parallel_protection: bool = False) -> dict:
    if preset not in PRESETS:
        raise KeyError(f"preset must be one of {sorted(PRESETS)}")
    if cooling not in COOLING_PRESETS:
        raise KeyError(f"cooling must be one of {sorted(COOLING_PRESETS)}")
    t_start = time.perf_counter()
    pr = PRESETS[preset]
    mission = pr["mission"]
    ta = pr["ambient_c"] if ambient_c is None else ambient_c
    cell = make_cell(cell_key, cell_overrides)
    duty = MISSION_DUTY[mission]
    sizing = size_pack(PackDesign(cell, series, parallel, cell_gap_mm=gap_mm, layout=layout, dod=duty["dod"]))
    fs = flat(sizing)
    base = COOLING_PRESETS[cooling]
    th = ThermalConfig(base.mode, h_override if h_override is not None else base.h_w_m2k, base.rth_k_per_w,
                       base.include_radiation, base.open_air_cooling, base.label)
    segs = build(preset, fs["capacity_ah"])
    soc_floor = 1.0 - duty["dod"]  # DoD enforced: usable window is SOC 100 % -> (1 - DoD)
    sim = simulate(cell, series, parallel, segs, ambient_c=ta, soc0=pr["soc0"], thermal=th, dt=pr["dt"],
                   max_points=max_points, soc_min=soc_floor)
    s = sim.summary
    N = series * parallel
    # mission KPIs
    kpi = {}
    kpi["regen_or_charge_blocked"] = sum(1 for e in sim.events if e["event"] == "CHARGE_BLOCKED_TEMPERATURE")
    if mission == "e2w":
        kpi["delivered_wh"] = s["energy_terminal_wh"]
        kpi["drive_time_min"] = sim.stop_time_s / 60.0
        kpi["indicative_range_km"] = s["energy_terminal_wh"] / E2W_WH_PER_KM
        kpi["range_basis"] = f"delivered Wh / {E2W_WH_PER_KM} Wh/km (assumed)"
    else:
        demand_ah = sum(max(seg.current_a, 0) * seg.duration_s for seg in segs) / 3600.0
        kpi["load_demand_ah"] = demand_ah
        kpi["load_served_ah"] = s["ah_discharged"]
        kpi["unserved_ah"] = round(max(0.0, demand_ah - s["ah_discharged"]), 3)
        kpi["curtailed_intervals"] = sum(1 for e in sim.events if e["event"] == "CV_TAPER_COMPLETE")
        kpi["load_shed_events"] = sum(1 for e in sim.events if e["event"] in ("V_MIN_CUTOFF", "SOC_EMPTY", "DOD_LIMIT"))
        kpi["soc_end"] = s["soc_end"]
    # mean cell temperature for ageing
    ts = sim.series["t_cell_c"]
    t_mean = sum(ts) / len(ts) if ts else ta
    c_eff = max(0.1, s["cell_ah_throughput"] / max(sim.stop_time_s / 3600.0, 1e-6) / cell.v("q_ah"))
    cst = _cost(cell_key, cooling, N, cost)
    age = ageing.scenario_ageing(cell, cell_temp_c=t_mean, c_rate=max(0.5, min(c_eff, 10.0)), dod=duty["dod"],
                                 cycles_per_day=duty["cycles_per_day"], usable_energy_wh=fs["energy_usable_wh"],
                                 pack_cost_inr=cst["pack_cost_inr"], round_trip_eff=cst["round_trip_eff"])
    # layout + sensors (mean generated heat over the run)
    dur = max(sim.stop_time_s, 1.0)
    q_mean = (s["heat_ohmic_j"] + s["heat_polarization_j"] + s["heat_reversible_j"]) / N / dur
    lay = evaluate_layout(cell, series, parallel, gap_mm=gap_mm, layout=layout, thermistors=thermistors,
                          open_air=th.open_air_cooling, q_cell_w=max(q_mean, 0.0),
                          h_w_m2k=th.h_w_m2k if th.mode == "cell_h" else 1.0 / (th.rth_k_per_w * N * cell.surface_area_m2),
                          ambient_c=ta, t_peak_0d_c=s["t_cell_peak_c"])
    i_series = sim.series["i_pack_a"]
    ctx = DesignContext(cell=cell, series=series, parallel=parallel, mission=mission,
                        cooling_open_air=th.open_air_cooling, sensor_count=len(lay["thermistors"]),
                        cell_gap_mm=gap_mm, dis_current_a=max([0.0] + i_series),
                        chg_current_a=max([0.0] + [-x for x in i_series]), ambient_c=ta,
                        pack_mass_kg=fs["mass_pack_kg"] + COOLING_MASS_KG.get(cooling, 0.0),
                        cell_mass_kg=fs["mass_cells_kg"],
                        mass_limit_kg=mass_limit_kg if mission == "e2w" else None,
                        sim_peak_temp_c=s["t_cell_peak_c"], active_parallel_protection=active_parallel_protection)
    checks = check_design(ctx)
    # stop reason as a constraint: a safety stop is a failed constraint
    safety_stops = {"T_MAX_DISCHARGE", "T_MIN_DISCHARGE", "T_MAX_CHARGE", "T_MIN_CHARGE",
                    "OVERCURRENT_DISCHARGE", "OVERCURRENT_CHARGE"}
    if sim.stop_reason.value in safety_stops:
        checks["findings"].insert(0, {"id": "SIM_SAFETY_STOP", "severity": "fail", "basis": "physics",
                                      "message": f"Mission ended on a safety limit: {sim.stop_reason.value}",
                                      "value": sim.stop_time_s, "limit": None})
        checks["n_fail"] += 1
        checks["status"] = "REJECTED"
    for f in lay["findings"]:
        if f["id"] != "SENSOR_COUNT":
            checks["findings"].append(f)
            if f["severity"] == "warn":
                checks["n_warn"] += 1
                if checks["status"] == "PASS":
                    checks["status"] = "PASS_WITH_WARNINGS"
            elif f["severity"] == "fail":
                checks["n_fail"] += 1
                checks["status"] = "REJECTED"
    # ---- charging-time tests (brief indicator): CC-CV from the DoD floor (10 % SOC).
    # standard / fast: cell starts at ambient. post_trip: 0.5C starting at the cell temperature at the end
    # of the mission (informational: logged, not a pass/fail check).
    charge = {}
    t_end_mission = s["t_cell_end_c"]
    for name, c_rate, fail_sev, t0c in [("standard_0p5c", 0.5, "fail", ta), ("fast_1c", 1.0, "warn", ta),
                                            ("post_trip_0p5c", 0.5, None, t_end_mission)]:
        q_pack = fs["capacity_ah"]
        ch = simulate(cell, series, parallel,
                      constant_current(-c_rate * q_pack, 4.0 * 3600.0 / c_rate, cv_hold=True),
                      ambient_c=ta, t0_c=t0c, soc0=soc_floor, thermal=th, dt=2.0, max_points=200)
        ok = ch.stop_reason.value in ("CV_TAPER_COMPLETE", "SOC_FULL")
        charge[name] = {"c_rate": c_rate, "current_a": c_rate * q_pack, "stop_reason": ch.stop_reason.value,
                        "time_min": ch.stop_time_s / 60.0, "soc_start": soc_floor, "soc_end": ch.summary["soc_end"],
                        "t_start_c": t0c, "t_peak_c": ch.summary["t_cell_peak_c"], "completed": ok}
        if fail_sev is None:
            continue
        if ok:
            sev, msg = "pass", (f"{c_rate:g}C CC-CV charge {soc_floor * 100:.0f}->100 % in {ch.stop_time_s / 60:.0f} min, "
                                f"peak {ch.summary['t_cell_peak_c']:.1f} C (start {t0c:.1f} C, ambient {ta:g} C)")
        else:
            sev, msg = fail_sev, (f"{c_rate:g}C charge stopped by {ch.stop_reason.value} after {ch.stop_time_s / 60:.0f} min "
                                  f"at SOC {ch.summary['soc_end'] * 100:.0f} % (ambient {ta:g} C)")
        checks["findings"].append({"id": f"CHARGE_{name.upper()}", "severity": sev, "basis": "physics",
                                   "message": msg, "value": ch.stop_time_s / 60.0, "limit": None})
        if sev == "fail":
            checks["n_fail"] += 1; checks["status"] = "REJECTED"
        elif sev == "warn":
            checks["n_warn"] += 1
            if checks["status"] == "PASS":
                checks["status"] = "PASS_WITH_WARNINGS"
    kpi["charge_time_std_min"] = charge["standard_0p5c"]["time_min"] if charge["standard_0p5c"]["completed"] else None
    kpi["charge_time_fast_min"] = charge["fast_1c"]["time_min"] if charge["fast_1c"]["completed"] else None
    kpi["charge_peak_std_c"] = charge["standard_0p5c"]["t_peak_c"]
    kpi["charge_peak_fast_c"] = charge["fast_1c"]["t_peak_c"]
    kpi["charge_post_trip_start_c"] = charge["post_trip_0p5c"]["t_start_c"]
    kpi["charge_post_trip_peak_c"] = charge["post_trip_0p5c"]["t_peak_c"]
    kpi["charge_post_trip_stop"] = charge["post_trip_0p5c"]["stop_reason"]
    fan_w = cst["fan_power_w"]
    kpi["fan_energy_wh"] = fan_w * sim.stop_time_s / 3600.0
    kpi["cooling_mass_kg"] = COOLING_MASS_KG.get(cooling, 0.0)
    kpi["mass_total_kg"] = fs["mass_pack_kg"] + kpi["cooling_mass_kg"]
    energy = energy_balance(s, fs, kpi["fan_energy_wh"])
    derived = derived_series(sim.series, th, cell, N, ta, cell.v("t_charge_max_c"))
    return {
        "preset": {"key": preset, **{k: v for k, v in pr.items() if k != "builder"}, "ambient_c": ta},
        "design": {"cell": cell.key, "cell_name": cell.name, "chemistry": cell.chemistry, "series": series,
                   "parallel": parallel, "cooling": cooling, "cooling_label": th.label, "gap_mm": gap_mm,
                   "layout": layout, "open_air": th.open_air_cooling},
        "sizing": sizing,
        "sim": sim.as_dict(),
        "kpi": kpi,
        "ageing": {k: v for k, v in age.items()},
        "cost": cst,
        "layout": lay,
        "checks": checks,
        "charge": charge,
        "energy": energy,
        "derived": derived,
        "compute_ms": (time.perf_counter() - t_start) * 1000.0,
    }


def energy_balance(s: dict, fs: dict, fan_wh: float = 0.0) -> dict:
    """Derived from the engine's own integrated totals (no new physics). Wh."""
    j = 1 / 3600.0
    gen = (s["heat_ohmic_j"] + s["heat_polarization_j"] + s["heat_reversible_j"]) * j
    out_amb = (s["heat_to_ambient_conv_j"] + s["heat_to_ambient_rad_j"]) * j
    return {
        "usable_wh": fs["energy_usable_wh"],
        "chemical_wh": s["energy_ocv_wh"],
        "delivered_wh": s["energy_terminal_wh"],
        "ohmic_loss_wh": s["heat_ohmic_j"] * j,
        "polarization_loss_wh": s["heat_polarization_j"] * j,
        "electrical_loss_wh": s["round_trip_loss_j"] * j,
        "reversible_heat_wh": s["heat_reversible_j"] * j,
        "heat_generated_wh": gen,
        "heat_to_ambient_wh": out_amb,
        "heat_stored_wh": gen - out_amb,
        "fan_wh": fan_wh,
        "basis": "engine totals: OCV energy drawn = delivered at terminals + I2R (ohmic + polarization) losses; "
                 "heat generated (incl. reversible/entropic) = heat to ambient + heat stored in the cells",
    }


def derived_series(series: dict, th: ThermalConfig, cell: Cell, n_cells: int, ambient_c: float, t_charge_max: float) -> dict:
    """Per-sample heat removal (from the engine's own cooling model) and time above the charge limit."""
    T, t = series["t_cell_c"], series["t_s"]
    if th.mode == "cell_h":
        k = th.h_w_m2k * n_cells * cell.surface_area_m2  # W/K, same h*A the simulator uses
    else:
        k = 1.0 / th.rth_k_per_w
    q = [k * (x - ambient_c) for x in T]
    above_s, first = 0.0, None
    for i in range(1, len(t)):
        if T[i] > t_charge_max:
            above_s += t[i] - t[i - 1]
            if first is None:
                first = t[i]
    return {"q_removed_w": q, "removal_w_per_k": k, "minutes_above_charge_limit": above_s / 60.0,
            "first_above_charge_limit_s": first, "t_charge_max_c": t_charge_max,
            "basis": "q_removed = h*A*(T_cell - T_ambient) with the cooling preset's h and the cells' surface area "
                     "(pack R_th presets: (T_cell - T_ambient)/R_th)"}


def _cost(cell_key: str, cooling: str, n_cells: int, cost: Optional[dict]) -> dict:
    c = {**COST_DEFAULTS, **(cost or {})}
    cell_price = c["cell_price_inr"].get(cell_key, 300.0) if isinstance(c["cell_price_inr"], dict) else float(c["cell_price_inr"])
    cool = c["cooling_extra_inr"].get(cooling, 0.0) if isinstance(c["cooling_extra_inr"], dict) else float(c["cooling_extra_inr"])
    fan = c["fan_power_w"].get(cooling, 0.0) if isinstance(c["fan_power_w"], dict) else float(c["fan_power_w"])
    total = n_cells * cell_price + c["bop_bms_enclosure_inr"] + cool
    return {"cell_price_inr": cell_price, "n_cells": n_cells, "cells_inr": n_cells * cell_price,
            "bop_bms_enclosure_inr": c["bop_bms_enclosure_inr"], "cooling_extra_inr": cool,
            "pack_cost_inr": total, "fan_power_w": fan, "round_trip_eff": c["round_trip_eff"],
            "kind": "assumed", "note": COST_DEFAULTS["note"]}


def score_parts(metrics: Dict[str, Dict[str, float]], w: Dict[str, float]) -> Dict[str, Dict[str, float]]:
    """Ratio-to-best normalisation: higher-is-better x/max, lower-is-better min/x, clamped to [0, 1].
    Unlike min-max, near-identical values (e.g. 29.7 vs 29.8 K margin) score near-identically."""
    wsum = sum(w.values()) or 1.0
    out = {k: {} for k in metrics}
    for m, wt in w.items():
        vals = {k: max(0.0, v[m]) for k, v in metrics.items()}
        if HIGHER_IS_BETTER[m]:
            best = max(vals.values())
            norm = {k: (x / best if best > 0 else 1.0) for k, x in vals.items()}
        else:
            pos = [x for x in vals.values() if x > 0]
            best = min(pos) if pos else 0.0
            norm = {k: (best / x if x > 0 else 1.0) for k, x in vals.items()}
        for k in metrics:
            out[k][m] = wt / wsum * min(1.0, max(0.0, norm[k]))
    return out


def compare(preset: str, design_keys: Optional[List[str]] = None, custom: Optional[List[dict]] = None,
            cost: Optional[dict] = None, ambient_c: Optional[float] = None,
            weights: Optional[Dict[str, float]] = None, active_parallel_protection: bool = False) -> dict:
    designs = [{"key": k, **DESIGNS[k]} for k in (design_keys or list(DESIGNS))]
    for i, d in enumerate(custom or []):
        designs.append({"key": d.get("key", f"custom_{i+1}"), "label": d.get("label", "Custom design"),
                        "origin": "User defined", **{k: d[k] for k in ("cell", "series", "parallel", "cooling")}})
    rows = []
    for d in designs:
        r = run_mission(d["cell"], d["series"], d["parallel"], preset, cooling=d["cooling"], cost=cost,
                        ambient_c=ambient_c, max_points=300, active_parallel_protection=active_parallel_protection)
        sz, s, a = flat(r["sizing"]), r["sim"]["summary"], r["ageing"]
        rows.append({
            "key": d["key"], "label": d["label"], "origin": d["origin"], "cell": d["cell"],
            "config": f"{d['series']}S{d['parallel']}P", "cooling": r["design"]["cooling_label"],
            "cooling_key": d["cooling"],
            "cooling_short": (f"{d['cooling']} (h {COOLING_PRESETS[d['cooling']].h_w_m2k:g} W/m²K)"
                              if COOLING_PRESETS[d["cooling"]].mode == "cell_h"
                              else f"{d['cooling']} (R_th {COOLING_PRESETS[d['cooling']].rth_k_per_w:g} K/W)"),
            "open_air": r["design"]["open_air"],
            "v_nom": sz["v_nom"], "energy_nom_wh": sz["energy_nom_wh"], "energy_usable_wh": sz["energy_usable_wh"],
            "mass_cells_kg": sz["mass_cells_kg"], "mass_pack_kg": r["kpi"]["mass_total_kg"],
            "cooling_mass_kg": r["kpi"]["cooling_mass_kg"],
            "length_mm": sz["length_mm"], "width_mm": sz["width_mm"], "height_mm": sz["height_mm"],
            "core_volume_l": sz["core_volume_l"],
            "stop_reason": r["sim"]["stop_reason"], "duration_min": r["sim"]["stop_time_s"] / 60.0,
            "t_peak_c": s["t_cell_peak_c"], "t_hotspot_est_c": r["layout"]["t_hottest_c"],
            "sensor_gap_k": r["layout"]["sensor_gap_k"], "thermistors": len(r["layout"]["thermistors"]),
            "kpi": r["kpi"],
            "charge_time_std_min": r["kpi"]["charge_time_std_min"],
            "charge_time_fast_min": r["kpi"]["charge_time_fast_min"],
            "charge_fast_stop": r["charge"]["fast_1c"]["stop_reason"],
            "ageing_warnings": a["warnings"],
            "efc_to_eol": a["efc_to_eol"], "years_to_eol": a["years_to_eol_cycling_only"],
            "ageing_status": a["status"], "pack_cost_inr": r["cost"]["pack_cost_inr"],
            "inr_per_kwh_delivered": a.get("inr_per_kwh_delivered"),
            "status": r["checks"]["status"],
            "failed": [f["id"] for f in r["checks"]["findings"] if f["severity"] == "fail"],
            "warnings": [f["id"] for f in r["checks"]["findings"] if f["severity"] == "warn"],
        })
    mission = PRESETS[preset]["mission"]
    w = dict(DEFAULT_WEIGHTS[mission])
    w.update({k: float(v) for k, v in (weights or {}).items() if k in w})
    for r in rows:
        t_lim = 60.0  # discharge limit for both cells in this library
        r["metrics"] = {
            "wh_per_kg": (r["kpi"].get("delivered_wh") or r["energy_usable_wh"]) / r["mass_pack_kg"],
            "thermal_margin": t_lim - r["t_hotspot_est_c"],
            "life_years": r["years_to_eol"],
            "cost_per_kwh": r["inr_per_kwh_delivered"] or 0.0,
            "served_fraction": (1.0 - r["kpi"]["unserved_ah"] / r["kpi"]["load_demand_ah"])
            if mission == "stationary_ess" and r["kpi"].get("load_demand_ah") else 1.0,
        }
    feasible = [r for r in rows if r["status"] != "REJECTED"]
    for r in rows:
        r["score"] = None
    if feasible:
        parts = score_parts({r["key"]: r["metrics"] for r in feasible}, w)
        for r in feasible:
            r["score_parts"] = parts[r["key"]]
            r["score"] = sum(parts[r["key"]].values())
        best = max(feasible, key=lambda r: r["score"])
        rec = {"key": best["key"], "label": best["label"],
               "basis": "highest weighted score among designs with no failed constraint (each metric normalised to the best feasible design)",
               "next_step": NEXT_STEP.get((mission, best["key"]), NEXT_STEP_DEFAULT)}
    else:
        rec = {"key": None, "label": "No design passes every constraint", "basis": "all designs have a failed constraint"}
    return {"preset": preset, "mission": mission, "rows": rows, "recommendation": rec, "weights": w,
            "note": "Infeasible designs are never ranked. Costs and ageing are assumption-driven; see Assumptions."}


# ------------------------------------------------------------------ reconciliation
def reconcile() -> dict:
    lfp = []
    for key, note in [("IFR26650-33A", "Round 1 deck and research report; VoltTwin default LFP"),
                      ("ANR26650M1-B", "Blueprint (did not see the deck): high-power 2.5 Ah"),
                      ("IFR26650-3200", "Blueprint alternative: vendor-only 3.2 Ah")]:
        c = CELLS[key]
        s = flat(size_pack(PackDesign(c, 15, 13)))
        lfp.append({"cell": key, "name": c.name, "source_quality": c.p["q_ah"].kind,
                    "q_ah": c.v("q_ah"), "mass_g": c.v("mass_g"), "energy_15s13p_wh": s["energy_nom_wh"],
                    "mass_cells_15s13p_kg": s["mass_cells_kg"], "used_by": note})
    c33 = CELLS["IFR26650-33A"]
    lfp.append({"cell": "IFR26650-33A (PLB detailed spec mass)", "name": c33.name, "source_quality": "datasheet",
                "q_ah": 3.3, "mass_g": 85.5, "energy_15s13p_wh": 15 * 3.2 * 13 * 3.3,
                "mass_cells_15s13p_kg": 195 * 0.0855,
                "used_by": "Research report: still above 15 kg with the lighter mass"})
    cooling = []
    for key, S, P in [("INR21700-50E", 13, 9), ("IFR26650-33A", 15, 13)]:
        c = CELLS[key]
        NA = S * P * c.surface_area_m2
        for label, rth in [("Deck passive R_th", 0.35), ("Deck forced R_th", 0.12)]:
            cooling.append({"pack": f"{S}S{P}P {key}", "scenario": label, "rth_pack_k_w": rth,
                            "equivalent_h_w_m2k": 1.0 / (rth * NA), "source": "Round 1 deck"})
        for label, h in [("Blueprint natural h", 8.0), ("Sealed plate h_eff (assumed)", SEALED_PLATE_H),
                         ("Blueprint forced h", 45.0), ("Blueprint max forced h", 75.0)]:
            cooling.append({"pack": f"{S}S{P}P {key}", "scenario": label, "rth_pack_k_w": 1.0 / (h * NA),
                            "equivalent_h_w_m2k": h, "source": "Blueprint / VoltTwin"})
    return {"lfp_cells": lfp, "cooling": cooling, "heat_benchmark": heat_benchmark()}


def heat_benchmark(dcir_mohm: float = 31.0) -> dict:
    """Why Stage 1 says 70.23 W at 1C and the Phase 1 benchmark says 87.09 / 90.675 W."""
    S, P, N = 13, 9, 117
    c = CELLS["INR21700-50E"]
    r0, r1, tau = c.v("r0_mohm"), c.v("r1_mohm"), c.v("tau1_s")
    rows = []
    for label, r_cell, i_pack in [
        ("Stage 1 / Round 1: R_eff = R0 + R1 = 25 mOhm, 44.1 A", r0 + r1, 44.1),
        (f"Phase 1 benchmark: DCIR {dcir_mohm} mOhm, 44.1 A", dcir_mohm, 44.1),
        (f"Phase 1 benchmark: DCIR {dcir_mohm} mOhm, 45 A", dcir_mohm, 45.0),
        ("Instantaneous at load step: R0 only = 15 mOhm, 44.1 A", r0, 44.1),
        ("Blueprint: 30 mOhm, 44.1 A", 30.0, 44.1),
    ]:
        r_pack = S / P * r_cell
        rows.append({"case": label, "r_cell_mohm": r_cell, "r_pack_mohm": r_pack, "i_pack_a": i_pack,
                     "i_cell_a": i_pack / P, "heat_w": i_pack ** 2 * r_pack / 1000.0})
    # same heat via rounded pack resistance, to show where 87.09 comes from
    r_pack_rounded = round(S / P * dcir_mohm, 2)
    dcir_pulse = {f"{tp} s pulse": r0 + r1 * (1 - math.exp(-tp / tau)) for tp in (1, 10, 30, 60, 600)}
    # what the dynamic model actually generates over a 1C discharge at 25 C
    sim = simulate(c, S, P, constant_current(44.1, 3600), ambient_c=25.0)
    sm = sim.summary
    dur = sim.stop_time_s
    return {
        "rows": rows,
        "rounding_note": f"Exact value with 31 mOhm is {rows[1]['heat_w']:.3f} W. 87.09 W results from rounding the "
                         f"pack resistance to {r_pack_rounded} mOhm first: 44.1^2 x {r_pack_rounded} mOhm = "
                         f"{44.1 ** 2 * r_pack_rounded / 1000:.3f} W.",
        "current_note": "45 A is 1.02C (5.0 A per cell), not 1C. Heat scales with I^2, so 45 A gives (45/44.1)^2 = "
                        "1.041x the heat of 44.1 A at the same resistance.",
        "ratio_note": f"87.08 / 70.23 = {rows[1]['heat_w'] / rows[0]['heat_w']:.3f} = 31 / 25. The only difference "
                      "is the assumed cell resistance.",
        "stage1_dcir_equivalent_mohm": dcir_pulse,
        "dynamic_1c_25c": {
            "mean_ohmic_w": sm["heat_ohmic_j"] / dur, "mean_polarization_w": sm["heat_polarization_j"] / dur,
            "mean_irreversible_w": (sm["heat_ohmic_j"] + sm["heat_polarization_j"]) / dur,
            "mean_reversible_w": sm["heat_reversible_j"] / dur,
            "mean_total_w": (sm["heat_ohmic_j"] + sm["heat_polarization_j"] + sm["heat_reversible_j"]) / dur,
        },
        "explanation": [
            "Both numbers use the same formula, Q = N x I_cell^2 x R_cell = I_pack^2 x (S/P) R_cell. They differ only in R_cell.",
            "Stage 1 uses the Round 1 effective resistance of 25 mOhm, split into R0 = 15 mOhm (instant ohmic) and "
            "R1 = 10 mOhm (polarization, tau 40 s). Both are assumptions.",
            "DCIR is a pulse measurement: DCIR(t_p) = R0 + R1 (1 - exp(-t_p / tau1)), plus slower diffusion that a 1RC "
            "model leaves out. With Stage 1 parameters, a 10 s DCIR would read about 17.2 mOhm and a 30 s DCIR about "
            "20.3 mOhm. A 31 mOhm DCIR is therefore a different, higher resistance assumption, not a different formula.",
            "The 1 kHz ACIR in the Samsung datasheet (<= 14 +/- 5 mOhm) is closest to R0. It is not a DC resistance and "
            "must not be used for heat directly.",
            "In the dynamic model, I^2 R0 heats instantly, V1^2/R1 builds up over about 2 minutes, R falls as the cell "
            "warms, and entropic heat (not in either hand number) is added. Its mean heat over a 1C discharge is "
            "reported below.",
            "To run VoltTwin with the benchmark's resistance, set DCIR = 31 mOhm in the configurator. That splits it "
            "60/40 into R0/R1 and reproduces 87.08 W in sizing.",
        ],
    }
