"""Reference designs and the one-call design evaluation used by the API and demo."""
from __future__ import annotations

from typing import Dict, Optional

from . import ageing
from .bms_rules import DesignContext, check_design
from .cells import cell_with_overrides
from .ecm_thermal import COOLING_PRESETS, ThermalConfig, constant_current, simulate
from .pack_sizing import DOD, PackDesign, flat, size_pack

# The reference designs. Single source for the API, the UI (names, tags) and the Demo Lab.
# name/tag/short are display names; the letter tag is shown small next to the name.
DESIGNS: Dict[str, dict] = {
    "baseline": {"label": "Baseline: 13S9P NMC 50E, passive sealed", "cell": "INR21700-50E", "series": 13,
                 "parallel": 9, "cooling": "passive", "origin": "Round 1 baseline",
                 "name": "Passive sealed", "tag": "Baseline", "short": "Passive"},
    "option_a": {"label": "Option A: 13S9P NMC 50E, open forced air", "cell": "INR21700-50E", "series": 13,
                 "parallel": 9, "cooling": "forced_air", "origin": "Round 1 Option A (deck's pick for e-2W)",
                 "name": "Open forced air", "tag": "A", "short": "Forced air"},
    "option_b": {"label": "Option B: 15S13P LFP 33A, passive", "cell": "IFR26650-33A", "series": 15,
                 "parallel": 13, "cooling": "passive", "origin": "Round 1 Option B",
                 "name": "LFP passive", "tag": "B", "short": "LFP"},
    "option_c": {"label": "Option C: 13S9P NMC 50E, sealed conduction plate", "cell": "INR21700-50E", "series": 13,
                 "parallel": 9, "cooling": "sealed_plate", "origin": "New in Round 2: sealed alternative to Option A",
                 "name": "Sealed + Al plate", "tag": "C", "short": "Al plate"},
}
# Recommended design per mission (the comparison's pick under default inputs); a scenario opens on it.
RECOMMENDED = {"e2w": "option_c", "stationary_ess": "option_b"}

# Round 1 deck: 35 C ambient, 1C charge, 55 C / 15 kg limits, 90 % DoD
ROUND1_DESIGNS = {
    "baseline": {"label": "Baseline: 13S9P NMC, passive", "cell": "INR21700-50E", "S": 13, "P": 9,
                 "cooling": "round1_passive"},
    "option_a": {"label": "Option A: 13S9P NMC, forced air", "cell": "INR21700-50E", "S": 13, "P": 9,
                 "cooling": "round1_forced"},
    "option_b": {"label": "Option B: 15S13P LFP, passive", "cell": "IFR26650-33A", "S": 15, "P": 13,
                 "cooling": "round1_passive"},
}
ROUND1_DECK_VALUES = {  # as printed on the Round 1 poster
    "baseline": {"t_peak_c": 59.6, "kwh_usable": 1.87, "mass_kg": 10.4},
    "option_a": {"t_peak_c": 43.4, "kwh_usable": 1.87, "mass_kg": 11.4},
    "option_b": {"t_peak_c": 49.9, "kwh_usable": 1.85, "mass_kg": 21.4},
}


def round1_steady_formula(cell_key: str, S: int, P: int, rth: float, ambient_c: float = 35.0,
                          c_rate: float = 1.0) -> Dict[str, float]:
    """Round 1 poster formula: Q = N I^2 R, T_peak = T_amb + Q R_th (R = R0 + R1 at 25 C)."""
    c = cell_with_overrides(cell_key)
    i = c_rate * c.v("q_ah")
    r = (c.v("r0_mohm") + c.v("r1_mohm")) / 1000.0
    q = S * P * i ** 2 * r
    return {"heat_w": q, "t_peak_c": ambient_c + q * rth}


def _cooling(name: str, h_override: Optional[float]) -> ThermalConfig:
    base = COOLING_PRESETS[name]
    if h_override is None:
        return base
    return ThermalConfig(base.mode, h_override, base.rth_k_per_w, base.include_radiation,
                         base.open_air_cooling, base.label + f" (h overridden to {h_override})")


def evaluate_design(cell_key: str, series: int, parallel: int, *, mission: str = "e2w",
                    cooling: str = "passive", h_override: Optional[float] = None,
                    ambient_c: float = 35.0, discharge_c_rate: float = 1.0, charge_c_rate: float = 0.5,
                    sensor_count: int = 4, cell_gap_mm: float = 2.0, dod: float = DOD,
                    cycles_per_day: float = 1.0, bop_mass_fraction: float = 0.28,
                    mass_limit_kg: Optional[float] = 15.0, pack_cost_inr: Optional[float] = None,
                    cell_overrides: Optional[dict] = None, include_radiation: bool = False,
                    dt: float = 2.0) -> dict:
    cell = cell_with_overrides(cell_key, **(cell_overrides or {}))
    design = PackDesign(cell, series, parallel, cell_gap_mm=cell_gap_mm, dod=dod,
                        bop_mass_fraction=bop_mass_fraction)
    sizing = size_pack(design)
    fs = flat(sizing)
    th = _cooling(cooling, h_override)
    if include_radiation:
        th = ThermalConfig(th.mode, th.h_w_m2k, th.rth_k_per_w, True, th.open_air_cooling, th.label + " + radiation")

    q = fs["capacity_ah"]
    i_dis = discharge_c_rate * q
    i_chg = charge_c_rate * q
    dis = simulate(cell, series, parallel, constant_current(i_dis, 3600.0 / max(discharge_c_rate, 1e-6) * 1.05),
                   ambient_c=ambient_c, soc0=1.0, thermal=th, dt=dt)
    chg = simulate(cell, series, parallel,
                   constant_current(-i_chg, 3600.0 / max(charge_c_rate, 1e-6) * 2.0, cv_hold=True),
                   ambient_c=ambient_c, soc0=1.0 - dod, thermal=th, dt=dt)
    t_ageing = 0.5 * (dis.summary["t_cell_peak_c"] + ambient_c)  # mean of a linear rise (approx.)
    age = ageing.scenario_ageing(cell, cell_temp_c=t_ageing, c_rate=min(discharge_c_rate, 10.0), dod=dod,
                                 cycles_per_day=cycles_per_day, usable_energy_wh=fs["energy_usable_wh"],
                                 pack_cost_inr=pack_cost_inr)
    peak_dis, peak_chg = dis.summary["t_cell_peak_c"], chg.summary["t_cell_peak_c"]
    # the worse of the two against its own limit
    margin_dis = cell.v("t_dis_max_c") - peak_dis
    margin_chg = cell.v("t_charge_max_c") - peak_chg
    use_chg = margin_chg < margin_dis
    ctx = DesignContext(cell=cell, series=series, parallel=parallel, mission=mission,
                        cooling_open_air=th.open_air_cooling, sensor_count=sensor_count,
                        cell_gap_mm=cell_gap_mm, dis_current_a=i_dis, chg_current_a=i_chg,
                        ambient_c=ambient_c, pack_mass_kg=fs["mass_pack_kg"], cell_mass_kg=fs["mass_cells_kg"],
                        mass_limit_kg=mass_limit_kg,
                        sim_peak_temp_c=peak_chg if use_chg else peak_dis,
                        sim_peak_temp_mode="charge" if use_chg else "discharge")
    checks = check_design(ctx)
    return {
        "design": {"cell": cell.key, "series": series, "parallel": parallel, "mission": mission,
                   "cooling": th.label, "ambient_c": ambient_c, "discharge_c_rate": discharge_c_rate,
                   "charge_c_rate": charge_c_rate},
        "sizing": sizing,
        "discharge": {"stop_reason": dis.stop_reason.value, "summary": dis.summary, "violations": dis.violations},
        "charge": {"stop_reason": chg.stop_reason.value, "summary": chg.summary, "violations": chg.violations,
                   "charge_time_min": chg.stop_time_s / 60.0},
        "ageing": {k: v for k, v in age.items() if k != "curve"},
        "checks": checks,
    }
