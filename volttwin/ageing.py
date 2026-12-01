"""Scenario ageing estimates.

LFP: Wang et al. (2011), J. Power Sources 196(8):3942-3948,
     DOI 10.1016/j.jpowsour.2010.11.134, fitted on A123 26650 LFP (2.3 Ah):
         Q_loss[%] = B(C) * exp((-31700 + 370.3 C) / (R T)) * Ah^0.55
     Ah is the throughput of the 2.3 Ah test cell. Following the blueprint, Ah counts
     charge AND discharge, so EFC = Ah / (2 * 2.3). This reproduces the blueprint's
     3,629 / 1,714 / 849 EFC at 0.5C and 25 / 35 / 45 C.
     For other LFP cells the model is applied in EFC terms (transferred, chemistry-matched,
     NOT calibrated to that cell). Calendar fade is not included -> optimistic.

NMC: ILLUSTRATIVE model, not a published coefficient set:
         Q_loss[%] = 20 * (EFC / EFC_eol(T, DoD))^0.5,  EFC_eol = 500 * life_factor(T, DoD)
     k anchored to the Samsung 50E datasheet statement (>= 80 % after 500 cycles at
     ~25 C, std charge / 1C discharge). Life halves per +10 K above 25 C (assumed;
     matches Round 1's rule and Wang's ~2x/10 K). Below 15 C a lithium-plating penalty
     is added (assumed; direction per Preger et al. 2020). Result is checked against the
     Sandia/Preger 2020 commercial NMC band (200-2,500 EFC to 80 %), DOI 10.1149/1945-7111/abae37.
     Knee-point cliffs are not predicted by either model.
"""
from __future__ import annotations

import math
from typing import Dict, List, Optional

import numpy as np

from .cells import Cell

R_GAS = 8.314
WANG_B = {0.5: 31630.0, 2.0: 21681.0, 6.0: 12934.0, 10.0: 15512.0}
WANG_Q_REF_AH = 2.3
WANG_Z = 0.55
WANG_VALID_T = (15.0, 60.0)  # conservative stated range for use in VoltTwin
WANG_VALID_C = (0.5, 10.0)

NMC_ANCHOR_EFC = 500.0
NMC_ANCHOR_T_C = 30.0  # assumed mean CELL temperature in the datasheet test (25 C ambient + self-heating at 1C)
NMC_ANCHOR_LOSS = 20.0
NMC_Z = 0.5
PREGER_NMC_BAND = (200.0, 2500.0)
PREGER_LFP_BAND = (2500.0, 9000.0)


def wang_b(c_rate: float) -> float:
    cs = sorted(WANG_B)
    c = min(max(c_rate, cs[0]), cs[-1])
    return float(np.interp(c, cs, [WANG_B[k] for k in cs]))


def wang_loss_pct(ah_throughput_ref: float, temp_c: float, c_rate: float) -> float:
    tk = temp_c + 273.15
    return wang_b(c_rate) * math.exp((-31700.0 + 370.3 * c_rate) / (R_GAS * tk)) * ah_throughput_ref ** WANG_Z


def wang_efc_to_loss(temp_c: float, c_rate: float, loss_pct: float = 20.0) -> Dict[str, float]:
    tk = temp_c + 273.15
    pre = wang_b(c_rate) * math.exp((-31700.0 + 370.3 * c_rate) / (R_GAS * tk))
    ah = (loss_pct / pre) ** (1.0 / WANG_Z)
    return {"ah_throughput_ref": ah, "efc": ah / (2.0 * WANG_Q_REF_AH)}


def nmc_life_factor(temp_c: float, dod: float = 1.0) -> float:
    """Multiplier on the 500-EFC datasheet anchor (all ASSUMED):
    life halves per +10 K above the 30 C anchor (the Round 1 rule), a lithium-plating penalty below 15 C,
    and shallower cycles last longer per EFC: life ~ DoD^-0.5."""
    f = 2.0 ** (-(temp_c - NMC_ANCHOR_T_C) / 10.0)
    if temp_c < 15.0:
        f /= 1.0 + 0.15 * (15.0 - temp_c)
    return f * dod ** -0.5


def nmc_efc_to_loss(temp_c: float, dod: float = 1.0, loss_pct: float = 20.0) -> float:
    eol = NMC_ANCHOR_EFC * nmc_life_factor(temp_c, dod)
    return eol * (loss_pct / NMC_ANCHOR_LOSS) ** (1.0 / NMC_Z)


def nmc_loss_pct(efc: float, temp_c: float, dod: float = 1.0) -> float:
    eol = NMC_ANCHOR_EFC * nmc_life_factor(temp_c, dod)
    return NMC_ANCHOR_LOSS * (efc / eol) ** NMC_Z


def scenario_ageing(cell: Cell, *, cell_temp_c: float, c_rate: float = 0.5, dod: float = 0.9,
                    cycles_per_day: float = 1.0, eol_loss_pct: float = 20.0,
                    usable_energy_wh: Optional[float] = None, pack_cost_inr: Optional[float] = None,
                    round_trip_eff: float = 0.95, n_curve: int = 25) -> dict:
    warnings: List[str] = []
    if cell.chemistry == "LFP":
        efc = wang_efc_to_loss(cell_temp_c, c_rate, eol_loss_pct)["efc"]
        model = "Wang 2011 (A123 26650 LFP), transferred in EFC terms"
        status = "transferred_chemistry_matched" if cell.key.startswith("ANR26650") else "transferred_not_calibrated"
        if not WANG_VALID_T[0] <= cell_temp_c <= WANG_VALID_T[1]:
            warnings.append(f"Cell temperature {cell_temp_c:.1f} C outside VoltTwin's Wang validity window {WANG_VALID_T}.")
        if not WANG_VALID_C[0] <= c_rate <= WANG_VALID_C[1]:
            warnings.append(f"C-rate {c_rate} outside Wang fit range {WANG_VALID_C}; B(C) clamped.")
        warnings.append("Calendar fade not included: estimate is optimistic for long idle periods at high SOC.")
        band = PREGER_LFP_BAND

        def loss(e):
            return wang_loss_pct(e * 2.0 * WANG_Q_REF_AH, cell_temp_c, c_rate)
    else:
        efc = nmc_efc_to_loss(cell_temp_c, dod, eol_loss_pct)
        model = "Illustrative NMC: anchored to 50E datasheet (80 % @ 500 cyc), x2 per +10 K, plating penalty < 15 C"
        status = "illustrative_assumed"
        warnings.append("NMC coefficients are assumed, not fitted; show as illustrative only.")
        band = PREGER_NMC_BAND

        def loss(e):
            return nmc_loss_pct(e, cell_temp_c, dod)
    if eol_loss_pct == 20.0 and not band[0] <= efc <= band[1]:
        warnings.append(f"EFC {efc:.0f} outside Preger 2020 {cell.chemistry} band {band} (protocol spread is large).")
    efc_per_day = cycles_per_day * dod
    years = efc / (efc_per_day * 365.0) if efc_per_day > 0 else float("inf")
    curve_efc = np.linspace(0, efc * 1.2, n_curve)
    curve = [{"efc": float(e), "soh_pct": float(100.0 - loss(e))} for e in curve_efc]
    out = {
        "model": model, "status": status, "chemistry": cell.chemistry,
        "inputs": {"cell_temp_c": cell_temp_c, "c_rate": c_rate, "dod": dod,
                   "cycles_per_day": cycles_per_day, "eol_loss_pct": eol_loss_pct},
        "efc_to_eol": efc, "years_to_eol_cycling_only": years,
        "preger_band_efc": band, "curve": curve, "warnings": warnings,
    }
    if usable_energy_wh and pack_cost_inr:
        # cycles at this DoD = EFC / DoD; each delivers the usable energy
        delivered_kwh = usable_energy_wh / 1000.0 * (efc / dod) * round_trip_eff
        out["lifetime_delivered_kwh"] = delivered_kwh
        out["inr_per_kwh_delivered"] = pack_cost_inr / delivered_kwh
        out["cost_note"] = "Pack cost is a user input; no price data is built in."
    return out
