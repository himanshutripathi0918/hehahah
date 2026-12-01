"""Coupled 1RC Thevenin ECM + lumped thermal model.

Sign convention (used everywhere in VoltTwin)
---------------------------------------------
- Current I > 0 is DISCHARGE (out of the pack), I < 0 is CHARGE, I = 0 is rest.
- Terminal energy E_term = integral(V_pack * I_pack dt): positive = delivered to load,
  negative = absorbed from charger.
- Heat terms are positive when heat is generated inside the cell.

Electrical (per cell, balanced pack, I_cell = I_pack / P):
    dz/dt  = -eta * I / (3600 Q)
    dV1/dt = -V1 / (R1 C1) + I / C1                     (integrated exactly per step)
    V      = OCV(z) - I R0(T) - V1
    V_pack = S V - I_pack R_busbar
Heat (Bernardi-type, per cell):
    Q_gen = I^2 R0 + V1^2 / R1 - I T_K dU/dT
Thermal, mode "cell_h" (each cell an isolated cylinder, lateral area A = pi d L):
    m cp dT/dt = Q_gen - h A (T - Ta) - eps sigma A (T_K^4 - Ta_K^4)
Thermal, mode "pack_rth" (Round 1 style lumped pack, total thermal resistance R_th):
    N m cp dT/dt = N Q_gen - (T - Ta) / R_th
The linear part is integrated with the exact exponential solution, so for constant
heat and no radiation the model reproduces the closed-form lumped solution exactly.

Limits enforced (cell level, datasheet unless overridden):
    voltage window, continuous discharge current, max charge current,
    discharge temperature window, charge temperature window, SOC 0..1.
Datasheet temperature ranges are ambient ranges; VoltTwin applies them to the
lumped cell temperature, which is the conservative choice.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from enum import Enum
from typing import Dict, List, Optional

from .cells import Cell

SIGMA = 5.670374419e-8


class StopReason(str, Enum):
    COMPLETED = "COMPLETED"                     # profile finished inside all limits
    V_MIN_CUTOFF = "V_MIN_CUTOFF"               # terminal cell voltage below datasheet minimum
    V_MAX_CUTOFF = "V_MAX_CUTOFF"               # terminal cell voltage above datasheet maximum (CC charge, no CV)
    CV_TAPER_COMPLETE = "CV_TAPER_COMPLETE"     # CC-CV charge finished: current tapered below cutoff
    SOC_EMPTY = "SOC_EMPTY"
    DOD_LIMIT = "DOD_LIMIT"                     # SOC reached the floor of the usable (DoD) window
    SOC_FULL = "SOC_FULL"
    OVERCURRENT_DISCHARGE = "OVERCURRENT_DISCHARGE"
    OVERCURRENT_CHARGE = "OVERCURRENT_CHARGE"
    T_MAX_DISCHARGE = "T_MAX_DISCHARGE"
    T_MIN_DISCHARGE = "T_MIN_DISCHARGE"
    T_MAX_CHARGE = "T_MAX_CHARGE"
    T_MIN_CHARGE = "T_MIN_CHARGE"


@dataclass
class Segment:
    duration_s: float
    current_a: float  # PACK current, + discharge / - charge
    cv_hold: bool = False  # for charge segments: switch to constant-voltage at V_max
    cv_cutoff_a: Optional[float] = None  # pack current at which CV ends (default C/20)
    # What happens when an ENERGY limit (V_min, V_max, CV taper, SOC 0/1) is hit in this segment:
    #   "stop": end the run with that stop reason (default)
    #   "rest": BMS disconnects for the rest of the segment (load shedding / solar curtailment),
    #           an event is logged and the run continues. Safety limits (current, temperature)
    #           always stop the run.
    on_limit: str = "stop"
    label: str = ""


@dataclass
class ThermalConfig:
    mode: str = "cell_h"  # "cell_h" | "pack_rth"
    h_w_m2k: float = 8.0
    rth_k_per_w: float = 0.35
    include_radiation: bool = False
    open_air_cooling: bool = False  # cooling air passes over cells (not sealed)
    label: str = "natural convection (sealed)"


COOLING_PRESETS: Dict[str, ThermalConfig] = {
    "passive": ThermalConfig("cell_h", 8.0, label="natural convection, h = 8 W/m2K (assumed, Zhukauskas-range)"),
    "forced_air": ThermalConfig("cell_h", 45.0, open_air_cooling=True,
                                label="forced air ~7 m/s, h = 45 W/m2K (assumed)"),
    "forced_air_high": ThermalConfig("cell_h", 75.0, open_air_cooling=True,
                                     label="forced air ~15 m/s, h = 75 W/m2K (assumed)"),
    "round1_passive": ThermalConfig("pack_rth", rth_k_per_w=0.35, label="Round 1 pack R_th 0.35 K/W (unsupported assumption)"),
    "round1_forced": ThermalConfig("pack_rth", rth_k_per_w=0.12, open_air_cooling=True,
                                   label="Round 1 pack R_th 0.12 K/W (unsupported assumption)"),
}


@dataclass
class Limits:
    v_min: float
    v_max: float
    i_dis_max: float   # cell, A
    i_chg_max: float   # cell, A (positive number)
    t_dis_min: float
    t_dis_max: float
    t_chg_min: float
    t_chg_max: float

    @classmethod
    def from_cell(cls, c: Cell, **over) -> "Limits":
        lim = cls(
            v_min=c.v("v_min"), v_max=c.v("v_max"),
            i_dis_max=c.v("i_dis_cont_a"), i_chg_max=c.v("i_charge_max_a"),
            t_dis_min=c.v("t_dis_min_c"), t_dis_max=c.v("t_dis_max_c"),
            t_chg_min=c.v("t_charge_min_c"), t_chg_max=c.v("t_charge_max_c"),
        )
        for k, v in over.items():
            if v is not None:
                setattr(lim, k, float(v))
        return lim


@dataclass
class SimResult:
    stop_reason: StopReason
    stop_time_s: float
    summary: Dict[str, float]
    series: Dict[str, List[float]]
    violations: List[dict] = field(default_factory=list)
    events: List[dict] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {"stop_reason": self.stop_reason.value, "stop_time_s": self.stop_time_s,
                "summary": self.summary, "violations": self.violations, "events": self.events,
                "series": self.series}


def lumped_analytic(q_w: float, h: float, area_m2: float, mass_kg: float, cp: float, t_s: float) -> dict:
    """Closed-form one-node solution for constant heat input (no radiation)."""
    ha = h * area_m2
    tau = mass_kg * cp / ha
    dt_ss = q_w / ha
    return {"tau_s": tau, "dT_ss_k": dt_ss, "dT_k": dt_ss * (1 - math.exp(-t_s / tau))}


def simulate(cell: Cell, series: int, parallel: int, segments: List[Segment], *,
             ambient_c: float = 25.0, t0_c: Optional[float] = None, soc0: float = 1.0,
             thermal: Optional[ThermalConfig] = None, dt: float = 1.0,
             r_temp_model: str = "linear_arrhenius", include_entropic: bool = True,
             include_polarization_heat: bool = True, r_busbar_ohm: float = 0.0,
             limits: Optional[Limits] = None, enforce_limits: bool = True,
             max_points: int = 2000, soc_min: float = 0.0) -> SimResult:
    if series < 1 or parallel < 1:
        raise ValueError("series and parallel must be >= 1")
    if not 0.0 <= soc0 <= 1.0:
        raise ValueError("soc0 must be within [0, 1]")
    if dt <= 0:
        raise ValueError("dt must be > 0")
    th = thermal or COOLING_PRESETS["passive"]
    lim = limits or Limits.from_cell(cell)
    S, P, N = series, parallel, series * parallel
    Q = cell.v("q_ah")
    eta = cell.v("coulombic_eff")
    m = cell.v("mass_g") / 1000.0
    cp = cell.v("cp_j_per_kgk")
    A = cell.surface_area_m2
    eps = cell.v("emissivity")
    C1 = cell.c1
    Ta = ambient_c
    TaK = Ta + 273.15

    soc, v1 = soc0, 0.0
    T = Ta if t0_c is None else t0_c
    t = 0.0
    total = sum(max(0.0, s.duration_s) for s in segments)
    n_steps_est = max(1, int(math.ceil(total / dt)))
    rec_every = max(1, n_steps_est // max_points)
    rec = {k: [] for k in ("t_s", "i_pack_a", "v_pack_v", "v_cell_v", "ocv_v", "v1_v",
                           "soc", "t_cell_c", "q_gen_cell_w")}
    acc = dict(e_term_wh=0.0, e_ocv_wh=0.0, ah_out=0.0, ah_in=0.0, ah_throughput=0.0,
               q_ohmic_j=0.0, q_pol_j=0.0, q_rev_j=0.0, q_busbar_j=0.0, q_conv_j=0.0, q_rad_j=0.0,
               e_v1i_j=0.0)
    peak_T, min_T = T, T
    v_min_seen, v_max_seen = float("inf"), float("-inf")
    violations: Dict[str, dict] = {}
    stop = StopReason.COMPLETED
    step_i = 0

    def flag(reason: StopReason, detail: str) -> bool:
        """Record a limit event. Returns True if the run must stop."""
        if reason.value not in violations:
            violations[reason.value] = {"reason": reason.value, "t_s": round(t, 3), "detail": detail}
        return enforce_limits

    def record(i_pack, vcell, ocv, qgen, force=False):
        if force or step_i % rec_every == 0:
            rec["t_s"].append(round(t, 3)); rec["i_pack_a"].append(i_pack)
            rec["v_pack_v"].append(S * vcell - i_pack * r_busbar_ohm); rec["v_cell_v"].append(vcell)
            rec["ocv_v"].append(ocv); rec["v1_v"].append(v1); rec["soc"].append(soc)
            rec["t_cell_c"].append(T); rec["q_gen_cell_w"].append(qgen)

    events: List[dict] = []

    def event(name: str, detail: str):
        events.append({"t_s": round(t, 3), "event": name, "detail": detail})

    done = False
    for seg in segments:
        if done:
            break
        seg_end = t + max(0.0, seg.duration_s)
        cv_mode = False
        seg_rest = False
        rest_ok = seg.on_limit == "rest"
        cv_cut_cell = (abs(seg.cv_cutoff_a) if seg.cv_cutoff_a is not None else P * Q / 20.0) / P
        while t < seg_end - 1e-9:
            h_step = min(dt, seg_end - t)
            i_cell = 0.0 if seg_rest else seg.current_a / P
            r0 = cell.r0_at(T, r_temp_model)
            r1 = cell.r1_at(T, r_temp_model)
            ocv = cell.ocv(soc)

            if cv_mode and not seg_rest:
                i_cell = (ocv - v1 - lim.v_max) / r0  # negative while charging
                i_cell = max(i_cell, seg.current_a / P)  # never exceed the CC set-point
                if -i_cell <= cv_cut_cell:
                    if rest_ok:
                        event("CV_TAPER_COMPLETE", f"charge curtailed{(' in ' + seg.label) if seg.label else ''}")
                        seg_rest = True
                        continue
                    stop = StopReason.CV_TAPER_COMPLETE
                    done = True
                    break
            # ---- current limits ----
            if i_cell > lim.i_dis_max * (1 + 1e-9):
                if flag(StopReason.OVERCURRENT_DISCHARGE,
                        f"I_cell {i_cell:.2f} A > {lim.i_dis_max:.2f} A continuous"):
                    stop = StopReason.OVERCURRENT_DISCHARGE; done = True; break
            if -i_cell > lim.i_chg_max * (1 + 1e-9):
                if flag(StopReason.OVERCURRENT_CHARGE,
                        f"charge I_cell {-i_cell:.2f} A > {lim.i_chg_max:.2f} A max"):
                    stop = StopReason.OVERCURRENT_CHARGE; done = True; break
            # ---- temperature limits ----
            if i_cell > 0:
                if T > lim.t_dis_max and flag(StopReason.T_MAX_DISCHARGE, f"T {T:.2f} C > {lim.t_dis_max} C"):
                    stop = StopReason.T_MAX_DISCHARGE; done = True; break
                if T < lim.t_dis_min and flag(StopReason.T_MIN_DISCHARGE, f"T {T:.2f} C < {lim.t_dis_min} C"):
                    stop = StopReason.T_MIN_DISCHARGE; done = True; break
            elif i_cell < 0:
                if rest_ok and enforce_limits and (T > lim.t_chg_max or T < lim.t_chg_min):
                    event("CHARGE_BLOCKED_TEMPERATURE",
                          f"BMS refused charge at T {T:.2f} C (window {lim.t_chg_min}-{lim.t_chg_max} C)")
                    seg_rest = True
                    continue
                if T > lim.t_chg_max and flag(StopReason.T_MAX_CHARGE, f"T {T:.2f} C > {lim.t_chg_max} C"):
                    stop = StopReason.T_MAX_CHARGE; done = True; break
                if T < lim.t_chg_min and flag(StopReason.T_MIN_CHARGE, f"T {T:.2f} C < {lim.t_chg_min} C"):
                    stop = StopReason.T_MIN_CHARGE; done = True; break
            # ---- voltage limits ----
            vcell = ocv - i_cell * r0 - v1
            if i_cell > 0 and vcell < lim.v_min:
                if rest_ok and enforce_limits:
                    event("V_MIN_CUTOFF", f"load disconnected at V_cell {vcell:.3f} V")
                    seg_rest = True
                    continue
                if flag(StopReason.V_MIN_CUTOFF, f"V_cell {vcell:.3f} V < {lim.v_min} V"):
                    stop = StopReason.V_MIN_CUTOFF; done = True; break
            if i_cell < 0 and vcell > lim.v_max + 1e-9:
                if seg.cv_hold:
                    cv_mode = True
                    continue  # recompute this step in CV mode
                if rest_ok and enforce_limits:
                    event("V_MAX_CUTOFF", f"charge disconnected at V_cell {vcell:.3f} V")
                    seg_rest = True
                    continue
                if flag(StopReason.V_MAX_CUTOFF, f"V_cell {vcell:.3f} V > {lim.v_max} V"):
                    stop = StopReason.V_MAX_CUTOFF; done = True; break
            # ---- DoD window floor (energy limit; soc_min = 1 - DoD when the caller enforces DoD) ----
            if soc_min > 0.0 and i_cell > 0 and soc <= soc_min + 1e-12:
                if rest_ok and enforce_limits:
                    event("DOD_LIMIT", f"BMS disconnect at SOC floor {soc_min * 100:.0f} %")
                    seg_rest = True
                    continue
                stop = StopReason.DOD_LIMIT; flag(stop, f"SOC reached the DoD floor {soc_min * 100:.0f} %"); done = True; break
            # ---- SOC bounds (physical, always enforced) ----
            if rest_ok and ((i_cell > 0 and soc <= 0.0) or (i_cell < 0 and soc >= 1.0)):
                event("SOC_EMPTY" if i_cell > 0 else "SOC_FULL", "BMS disconnect")
                seg_rest = True
                continue
            if i_cell > 0 and soc <= 0.0:
                stop = StopReason.SOC_EMPTY; flag(stop, "SOC reached 0"); done = True; break
            if i_cell < 0 and soc >= 1.0:
                stop = StopReason.SOC_FULL; flag(stop, "SOC reached 1"); done = True; break

            TK = T + 273.15
            q_ohm = i_cell ** 2 * r0
            q_pol = (v1 ** 2 / r1) if include_polarization_heat else 0.0
            q_rev = (-i_cell * TK * cell.dudt(soc)) if include_entropic else 0.0
            q_gen = q_ohm + q_pol + q_rev
            record(i_cell * P, vcell, ocv, q_gen)
            v_min_seen = min(v_min_seen, vcell); v_max_seen = max(v_max_seen, vcell)

            # ---- integrate electrical ----
            i_pack = i_cell * P
            acc["e_term_wh"] += (S * vcell - i_pack * r_busbar_ohm) * i_pack * h_step / 3600.0
            acc["e_ocv_wh"] += S * ocv * i_pack * h_step / 3600.0
            dah = i_pack * h_step / 3600.0
            acc["ah_out" if dah > 0 else "ah_in"] += abs(dah)
            acc["ah_throughput"] += abs(i_cell) * h_step / 3600.0
            acc["q_ohmic_j"] += N * q_ohm * h_step
            acc["q_pol_j"] += N * q_pol * h_step
            acc["q_rev_j"] += N * q_rev * h_step
            acc["q_busbar_j"] += i_pack ** 2 * r_busbar_ohm * h_step
            acc["e_v1i_j"] += N * v1 * i_cell * h_step
            soc -= eta * i_cell * h_step / (3600.0 * Q)
            soc = min(1.0, max(0.0, soc))
            tau1 = r1 * C1
            a1 = math.exp(-h_step / tau1)
            v1 = v1 * a1 + i_cell * r1 * (1 - a1)

            # ---- integrate thermal ----
            q_rad = eps * SIGMA * A * (TK ** 4 - TaK ** 4) if (th.include_radiation and th.mode == "cell_h") else 0.0
            T_old = T
            if th.mode == "cell_h":
                ha = th.h_w_m2k * A
                if ha > 0:
                    tau_th = m * cp / ha
                    a = math.exp(-h_step / tau_th)
                    T = Ta + (T - Ta) * a + (q_gen - q_rad) / ha * (1 - a)
                else:
                    T = T + (q_gen - q_rad) * h_step / (m * cp)
            elif th.mode == "pack_rth":
                c_th = N * m * cp
                tau_th = th.rth_k_per_w * c_th
                a = math.exp(-h_step / tau_th)
                T = Ta + (T - Ta) * a + N * q_gen * th.rth_k_per_w * (1 - a)
            else:
                raise ValueError(f"unknown thermal mode {th.mode}")
            # heat leaving to ambient this step (exact by energy balance on the node)
            stored = (N if th.mode == "pack_rth" else 1) * m * cp * (T - T_old)
            gen = (N * q_gen if th.mode == "pack_rth" else q_gen) * h_step
            acc["q_rad_j"] += (N if th.mode == "cell_h" else 1) * q_rad * h_step
            acc["q_conv_j"] += (N if th.mode == "cell_h" else 1) * (gen - stored - q_rad * h_step)
            peak_T, min_T = max(peak_T, T), min(min_T, T)
            t += h_step
            step_i += 1
        # end segment loop

    # final point
    r0 = cell.r0_at(T, r_temp_model)
    ocv = cell.ocv(soc)
    record(0.0, ocv - v1, ocv, 0.0, force=True)
    e_cap_j = N * 0.5 * C1 * v1 ** 2
    q_irr = acc["q_ohmic_j"] + acc["q_pol_j"]
    summary = {
        "duration_s": t,
        "soc_end": soc,
        "t_cell_end_c": T,
        "t_cell_peak_c": peak_T,
        "t_cell_min_c": min_T,
        "t_rise_peak_k": peak_T - (Ta if t0_c is None else t0_c),
        "v_cell_min_v": v_min_seen if v_min_seen != float("inf") else ocv,
        "v_cell_max_v": v_max_seen if v_max_seen != float("-inf") else ocv,
        "ah_discharged": acc["ah_out"],
        "ah_charged": acc["ah_in"],
        "cell_ah_throughput": acc["ah_throughput"],
        "energy_terminal_wh": acc["e_term_wh"],
        "energy_ocv_wh": acc["e_ocv_wh"],
        "heat_ohmic_j": acc["q_ohmic_j"],
        "heat_polarization_j": acc["q_pol_j"],
        "heat_reversible_j": acc["q_rev_j"],
        "heat_busbar_j": acc["q_busbar_j"],
        "heat_to_ambient_conv_j": acc["q_conv_j"],
        "heat_to_ambient_rad_j": acc["q_rad_j"],
        "rc_stored_energy_j": e_cap_j,
        # electrical balance: OCV energy = terminal + R0 loss + (V1 I) loss
        "electrical_balance_residual_j": acc["e_ocv_wh"] * 3600 - acc["e_term_wh"] * 3600
                                          - acc["q_ohmic_j"] - acc["e_v1i_j"] - acc["q_busbar_j"],
        # RC branch: energy in (V1 I) = dissipated (V1^2/R1) + stored (1/2 C V1^2)
        "rc_balance_residual_j": acc["e_v1i_j"] - acc["q_pol_j"] - e_cap_j,
        "round_trip_loss_j": q_irr,
    }
    summary = {k: float(v) for k, v in summary.items()}
    rec = {k: [float(x) for x in v] for k, v in rec.items()}
    return SimResult(stop, float(t), summary, rec, list(violations.values()), events)


def constant_current(i_pack_a: float, duration_s: float, cv_hold: bool = False,
                     cv_cutoff_a: Optional[float] = None) -> List[Segment]:
    return [Segment(duration_s, i_pack_a, cv_hold, cv_cutoff_a)]
