"""Advisory BMS / design-rule checks and AIS-156 evidence mapping.

Every finding carries a ``basis``:
  - ``datasheet``     : cell manufacturer limit (hard: violating it rejects the design)
  - ``project_rule``  : a team design choice (e.g. 2 mm gap, 15 kg target, 44-52 V window)
  - ``ais156_advisory``: mapped to a topic of AIS-156 Amendment 3. VoltTwin can only SCREEN
                        these; compliance needs the standard text and NABL-accredited testing.
  - ``physics``       : result of a VoltTwin simulation (model prediction, not measurement)

Severities: ``pass`` | ``warn`` | ``fail`` | ``not_verifiable``.
A design is REJECTED when any ``fail`` exists.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import List, Optional

from .cells import Cell


@dataclass
class DesignContext:
    cell: Cell
    series: int
    parallel: int
    mission: str = "e2w"  # "e2w" | "stationary_ess"
    cooling_open_air: bool = False
    sensor_count: int = 4
    cell_gap_mm: float = 2.0
    dis_current_a: float = 0.0  # pack, continuous, +ve
    chg_current_a: float = 0.0  # pack, +ve magnitude
    ambient_c: float = 25.0
    charge_start_temp_c: Optional[float] = None  # cell temp when charging begins
    pack_mass_kg: Optional[float] = None
    cell_mass_kg: Optional[float] = None
    mass_limit_kg: Optional[float] = 15.0
    sim_peak_temp_c: Optional[float] = None
    sim_peak_temp_mode: str = "discharge"  # which limit applies to sim_peak_temp_c
    bus_window_v: tuple = (44.0, 52.0)
    active_parallel_protection: bool = False
    propagation_warning_designed: bool = False


def _f(rule_id, severity, basis, message, value=None, limit=None):
    return {"id": rule_id, "severity": severity, "basis": basis, "message": message,
            "value": value, "limit": limit}


def check_design(ctx: DesignContext) -> dict:
    c, S, P = ctx.cell, ctx.series, ctx.parallel
    out: List[dict] = []
    v_nom, v_max = S * c.v("v_nom"), S * c.v("v_max")

    # ---- electrical ----
    lo, hi = ctx.bus_window_v
    out.append(_f("BUS_VOLTAGE_WINDOW", "pass" if lo <= v_nom <= hi else "fail", "project_rule",
                  f"Nominal {v_nom:.1f} V vs 48 V-class window {lo}-{hi} V", round(v_nom, 2), [lo, hi]))
    out.append(_f("MAX_VOLTAGE_60V", "pass" if v_max <= 60.0 else "warn", "project_rule",
                  f"Full-charge {v_max:.2f} V vs 60 V DC low-voltage boundary (verify with applicable standard)",
                  round(v_max, 2), 60.0))
    i_cont = P * c.v("i_dis_cont_a")
    if ctx.dis_current_a > i_cont:
        sev = "fail"
    elif ctx.dis_current_a > 0.8 * i_cont:
        sev = "warn"
    else:
        sev = "pass"
    out.append(_f("DISCHARGE_CURRENT", sev, "datasheet",
                  f"Continuous discharge {ctx.dis_current_a:.1f} A vs {i_cont:.1f} A (P x cell limit; warn above 80 %)",
                  ctx.dis_current_a, i_cont))
    i_chg_max, i_chg_std = P * c.v("i_charge_max_a"), P * c.v("i_charge_std_a")
    if ctx.chg_current_a > i_chg_max:
        sev, msg = "fail", "above datasheet maximum charge"
    elif ctx.chg_current_a > i_chg_std:
        sev, msg = "warn", "above standard charge: datasheet cycle-life claim does not apply"
    else:
        sev, msg = "pass", "within standard charge"
    out.append(_f("CHARGE_CURRENT", sev, "datasheet",
                  f"Charge {ctx.chg_current_a:.1f} A ({msg}; std {i_chg_std:.1f} A, max {i_chg_max:.1f} A)",
                  ctx.chg_current_a, [i_chg_std, i_chg_max]))

    # ---- temperature ----
    t_chg = ctx.charge_start_temp_c if ctx.charge_start_temp_c is not None else ctx.ambient_c
    if ctx.chg_current_a > 0:
        if t_chg <= c.v("t_charge_min_c") or t_chg > c.v("t_charge_max_c"):
            # datasheet floor is 0 C inclusive; VoltTwin blocks AT the floor too (plating margin, team rule)
            sev, msg = "fail", "BLOCK charging"
        elif t_chg < 15.0:
            sev, msg = "warn", "derate charge current (plating risk below 15 C, project rule)"
        else:
            sev, msg = "pass", "charging allowed"
        out.append(_f("CHARGE_TEMPERATURE", sev, "datasheet",
                      f"Charge at {t_chg:.1f} C vs {c.v('t_charge_min_c')}-{c.v('t_charge_max_c')} C: {msg}",
                      t_chg, [c.v("t_charge_min_c"), c.v("t_charge_max_c")]))
    if ctx.ambient_c > c.v("t_dis_max_c") or ctx.ambient_c < c.v("t_dis_min_c"):
        out.append(_f("AMBIENT_DISCHARGE", "fail", "datasheet",
                      f"Ambient {ctx.ambient_c} C outside discharge range", ctx.ambient_c,
                      [c.v("t_dis_min_c"), c.v("t_dis_max_c")]))
    if ctx.sim_peak_temp_c is not None:
        if ctx.sim_peak_temp_mode == "charge":
            hard = c.v("t_charge_max_c")
        else:
            hard = c.v("t_dis_max_c")
        warn_at = hard - 5.0
        if ctx.sim_peak_temp_c > hard:
            sev = "fail"
        elif ctx.sim_peak_temp_c > warn_at:
            sev = "warn"
        else:
            sev = "pass"
        out.append(_f("SIM_PEAK_TEMPERATURE", sev, "physics",
                      f"Predicted lumped peak {ctx.sim_peak_temp_c:.1f} C vs {ctx.sim_peak_temp_mode} limit {hard} C "
                      f"(warn {warn_at} C, team choice). Lumped model cannot see hot spots.",
                      round(ctx.sim_peak_temp_c, 2), hard))

    # ---- mechanical / mass ----
    gap_sev = "fail" if ctx.cell_gap_mm <= 0 else ("warn" if ctx.cell_gap_mm < 2.0 else "pass")
    out.append(_f("CELL_GAP", gap_sev, "project_rule",
                  f"Cell-to-cell gap {ctx.cell_gap_mm} mm vs 2.0 mm (spacer wall + isolation; team rule, "
                  "not a number taken from AIS-156)", ctx.cell_gap_mm, 2.0))
    if ctx.mass_limit_kg is not None and ctx.mission == "e2w":
        if ctx.cell_mass_kg is not None and ctx.cell_mass_kg > ctx.mass_limit_kg:
            out.append(_f("MASS_CELLS_ONLY", "fail", "project_rule",
                          f"Cells alone weigh {ctx.cell_mass_kg:.2f} kg > {ctx.mass_limit_kg} kg pack target: "
                          "infeasible before any thermal ranking", round(ctx.cell_mass_kg, 3), ctx.mass_limit_kg))
        if ctx.pack_mass_kg is not None:
            out.append(_f("MASS_PACK", "pass" if ctx.pack_mass_kg <= ctx.mass_limit_kg else "fail", "project_rule",
                          f"Estimated pack {ctx.pack_mass_kg:.1f} kg vs {ctx.mass_limit_kg} kg (BoP factor assumed)",
                          round(ctx.pack_mass_kg, 2), ctx.mass_limit_kg))

    # ---- AIS-156 advisory mapping (e-2W) ----
    if ctx.mission == "e2w":
        out.append(_f("AIS156_TEMP_SENSORS", "pass" if ctx.sensor_count >= 4 else "fail", "ais156_advisory",
                      f"{ctx.sensor_count} temperature sensors vs >= 4 (blueprint reading of AIS-156 Amd 3 Phase 2; "
                      "confirm against the standard text)", ctx.sensor_count, 4))
        out.append(_f("AIS156_IPX7_COOLING", "fail" if ctx.cooling_open_air else "pass", "ais156_advisory",
                      "Open forced-air over cells is incompatible with a sealed IPX7/IP67 e-2W pack"
                      if ctx.cooling_open_air else "Cooling concept is compatible with a sealed enclosure",
                      ctx.cooling_open_air, False))
        out.append(_f("AIS156_ACTIVE_PARALLEL_PROTECTION",
                      "pass" if ctx.active_parallel_protection else "warn", "ais156_advisory",
                      "Active protection in parallel circuits declared" if ctx.active_parallel_protection
                      else "Active parallel-circuit protection not declared in design inputs", None, None))
        out.append(_f("AIS156_PROPAGATION_WARNING", "not_verifiable", "ais156_advisory",
                      "Audio-visual warning >= 5 min before fire/explosion in the thermal-propagation test: "
                      "requires a physical test; VoltTwin cannot verify"
                      + (" (warning function declared in design)" if ctx.propagation_warning_designed else ""),
                      None, None))
        for rid, msg in [
            ("AIS156_IS16893_CELL_TESTS", "Cell tests to IS 16893 Parts 2 & 3 at an NABL lab: physical test only"),
            ("AIS156_IPX7_IMMERSION", "IPX7 immersion survival: physical test only"),
            ("AIS156_BMS_EMC", "BMS EMC (AIS 004 Part 3): physical test only"),
        ]:
            out.append(_f(rid, "not_verifiable", "ais156_advisory", msg, None, None))
    else:
        out.append(_f("STATIONARY_STANDARDS", "not_verifiable", "project_rule",
                      "Stationary ESS: IEC 62619:2022 / UL 1973 / IS 16046 apply; physical testing required", None, None))
        if ctx.sensor_count < 4:
            out.append(_f("TEMP_SENSORS", "warn", "project_rule",
                          f"{ctx.sensor_count} sensors; >= 4 recommended for a 2 kWh module", ctx.sensor_count, 4))

    fails = [f for f in out if f["severity"] == "fail"]
    warns = [f for f in out if f["severity"] == "warn"]
    return {
        "status": "REJECTED" if fails else ("PASS_WITH_WARNINGS" if warns else "PASS"),
        "n_fail": len(fails), "n_warn": len(warns),
        "findings": out,
        "disclaimer": "Advisory screening only. AIS-156 items are an evidence map, not a compliance claim.",
    }


AIS156_EVIDENCE_MAP = [
    {"topic": "Cell safety testing (IS 16893 Parts 2 & 3, NABL lab)", "volttwin_evidence": "Cell datasheet provenance in library",
     "status": "physical test required"},
    {"topic": "BMS with temperature sensing (>= 4 sensors per blueprint reading)", "volttwin_evidence": "AIS156_TEMP_SENSORS rule",
     "status": "screened (confirm count in standard text)"},
    {"topic": "Water ingress (IPX7 immersion)", "volttwin_evidence": "AIS156_IPX7_COOLING rule flags open-air cooling",
     "status": "screened; physical test required"},
    {"topic": "Active protection in parallel circuits", "volttwin_evidence": "Design declaration flag",
     "status": "declared only"},
    {"topic": "Thermal propagation + 5-minute audio-visual warning", "volttwin_evidence": "None (0D model cannot predict propagation)",
     "status": "physical test required"},
    {"topic": "BMS EMC (AIS 004 Part 3)", "volttwin_evidence": "None", "status": "physical test required"},
    {"topic": "Voltage / current / temperature protection", "volttwin_evidence": "Datasheet limits enforced in simulator with stop reasons",
     "status": "screened against datasheet"},
]
