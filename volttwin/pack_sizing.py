"""Deterministic module sizing: electrical, mass and analytical packaging.

Formulas (balanced cells, no cell-to-cell variation):
    V_pack = S * V_cell            Q_pack = P * Q_cell        E = V_nom * Q_pack
    R_pack = (S / P) * R_cell      P_joule = I_pack^2 * R_pack  (== N * I_cell^2 * R_cell)
Packaging (blueprint section 5), pitch p = d + g:
    inline:    L = S p + g,  W = P p + g
    staggered: L = S p + 0.5 p + g,  W = (P - 1) (sqrt3/2) p + d + 2 g
    H = cell height + axial allowance (busbars, holders, lid)
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, Optional

from .cells import Cell, Param

CU_RESISTIVITY = 1.72e-8  # ohm m (handbook)
CU_DENSITY = 8960.0  # kg/m^3 (handbook)


# Single project DoD (Round 2 revision): usable window = SOC 100 % -> 10 %. Used for sizing, for the
# SOC floor enforced in compare.run_mission, and for ageing / cost. Round 1 also used 90 %.
DOD = 0.90


@dataclass
class PackDesign:
    cell: Cell
    series: int
    parallel: int
    cell_gap_mm: float = 2.0
    axial_allowance_mm: float = 15.0
    layout: str = "staggered"  # or "inline"
    bop_mass_fraction: float = 0.28  # non-cell mass as fraction of cell mass (assumed)
    busbar_current_density_a_mm2: float = 3.0
    busbar_thickness_mm: float = 1.5
    dod: float = DOD  # usable fraction of nominal energy (project choice, enforced in run_mission)

    def __post_init__(self):
        if self.series < 1 or self.parallel < 1:
            raise ValueError("series and parallel must be >= 1")
        if self.cell_gap_mm < 0:
            raise ValueError("cell_gap_mm must be >= 0")
        if self.layout not in ("inline", "staggered"):
            raise ValueError("layout must be 'inline' or 'staggered'")
        if not (0 < self.dod <= 1):
            raise ValueError("dod must be in (0, 1]")

    @property
    def n_cells(self) -> int:
        return self.series * self.parallel


def _d(v, unit, note=""):
    return {"value": v, "unit": unit, "kind": "derived", "note": note}


def _a(v, unit, note=""):
    return {"value": v, "unit": unit, "kind": "assumed", "note": note}


def usable_window_wh(c, S: int, P: int, dod: float, n: int = 2001) -> float:
    """Energy a 0.2C discharge delivers inside the DoD window (SOC 1 -> 1 - dod), using the calibrated
    OCV curve. For dod = 1 this equals the nameplate V_nom x Q exactly (see Cell.ocv_table). It is above
    nameplate x dod because the top of the window sits at higher OCV than the window's bottom."""
    import numpy as np
    z = np.linspace(1.0 - dod, 1.0, n)
    ocv = np.interp(z, c.soc_grid, c.ocv_table)
    drop = 0.2 * c.v("q_ah") * (c.v("r0_mohm") + c.v("r1_mohm")) / 1000.0
    mean = float(np.sum((ocv[1:] + ocv[:-1]) * np.diff(z)) / 2.0) / dod - drop
    return S * P * c.v("q_ah") * dod * mean


def size_pack(d: PackDesign, r_cell_eff_mohm: Optional[float] = None) -> Dict[str, dict]:
    c = d.cell
    S, P, N = d.series, d.parallel, d.n_cells
    v_nom, v_max, v_min = S * c.v("v_nom"), S * c.v("v_max"), S * c.v("v_min")
    q = P * c.v("q_ah")
    q1c = P * c.v("q_1c_ah")
    e_nom = v_nom * q
    r_cell = (r_cell_eff_mohm if r_cell_eff_mohm is not None
              else c.v("r0_mohm") + c.v("r1_mohm")) / 1000.0
    r_pack = S / P * r_cell
    i_1c = q
    i_cont = P * c.v("i_dis_cont_a")
    i_chg_std = P * c.v("i_charge_std_a")
    i_chg_max = P * c.v("i_charge_max_a")
    m_cells = N * c.v("mass_g") / 1000.0
    m_pack = m_cells * (1 + d.bop_mass_fraction)

    dia, h = c.v("diameter_mm"), c.v("height_mm")
    g = d.cell_gap_mm
    pitch = dia + g
    if d.layout == "inline":
        L = S * pitch + g
        W = P * pitch + g
    else:
        L = S * pitch + 0.5 * pitch + g
        W = (P - 1) * math.sqrt(3) / 2 * pitch + dia + 2 * g
    H = h + d.axial_allowance_mm
    vol_l = L * W * H / 1e6
    cell_vol_l = N * math.pi * (dia / 2) ** 2 * h / 1e6

    busbar_area = i_cont / d.busbar_current_density_a_mm2
    busbar_width = busbar_area / d.busbar_thickness_mm

    return {
        "n_cells": _d(N, "-", "S x P"),
        "v_nom": _d(v_nom, "V", "S x V_nom,cell"),
        "v_max": _d(v_max, "V", "S x V_max,cell (charger/BMS must handle this)"),
        "v_min": _d(v_min, "V", "S x V_min,cell (absolute datasheet floor)"),
        "capacity_ah": _d(q, "Ah", "P x standard capacity"),
        "capacity_1c_ah": _d(q1c, "Ah", "P x rated/minimum capacity"),
        "energy_nom_wh": _d(e_nom, "Wh", "V_nom x Ah (nameplate, not integrated)"),
        "energy_usable_wh": _d(usable_window_wh(c, S, P, d.dod), "Wh",
                               f"0.2C energy inside the enforced DoD window (SOC 100 -> {100 * (1 - d.dod):.0f} %): "
                               f"S x P x Q x mean(OCV - I_0.2C R) over the window"),
        "r_cell_eff_mohm": (_a(r_cell * 1000, "mOhm", "effective DC resistance R0+R1 at 25 C")),
        "r_pack_mohm": _d(r_pack * 1000, "mOhm", "(S/P) x R_cell, cells only, no busbars/welds"),
        "i_1c_a": _d(i_1c, "A", "1C = pack capacity in A"),
        "i_dis_cont_a": _d(i_cont, "A", "P x datasheet continuous discharge"),
        "c_rate_dis_cont": _d(i_cont / q, "1/h", ""),
        "i_charge_std_a": _d(i_chg_std, "A", "P x datasheet standard charge"),
        "i_charge_max_a": _d(i_chg_max, "A", "P x datasheet max charge"),
        "joule_heat_1c_w": _d(i_1c ** 2 * r_pack, "W", "I^2 R_pack at 1C (= N I_cell^2 R_cell)"),
        "joule_heat_2c_w": _d((2 * i_1c) ** 2 * r_pack, "W", "I^2 R_pack at 2C"),
        "ohmic_eff_1c": _d(1 - i_1c * r_pack / v_nom, "-", "1 - I R / V_nom"),
        "mass_cells_kg": _d(m_cells, "kg", "N x cell mass"),
        "mass_pack_kg": _a(m_pack, "kg", f"cells x (1 + {d.bop_mass_fraction:.2f}) BoP factor; needs CAD BOM"),
        "specific_energy_cells_wh_kg": _d(e_nom / m_cells, "Wh/kg", "cell level"),
        "specific_energy_pack_wh_kg": _a(e_nom / m_pack, "Wh/kg", "with assumed BoP"),
        "pitch_mm": _d(pitch, "mm", "d + gap"),
        "length_mm": _d(L, "mm", d.layout),
        "width_mm": _d(W, "mm", d.layout),
        "height_mm": _d(H, "mm", f"cell height + {d.axial_allowance_mm} mm axial allowance (assumed)"),
        "core_volume_l": _d(vol_l, "L", "bounding box of cell core (no enclosure)"),
        "packing_fraction": _d(cell_vol_l / vol_l, "-", "cell volume / core volume"),
        "busbar_area_mm2": _d(busbar_area, "mm^2",
                               f"continuous current / {d.busbar_current_density_a_mm2} A/mm^2 (assumed density)"),
        "busbar_width_mm": _d(busbar_width, "mm", f"at {d.busbar_thickness_mm} mm copper"),
    }


def flat(result: Dict[str, dict]) -> Dict[str, float]:
    return {k: v["value"] for k, v in result.items()}
