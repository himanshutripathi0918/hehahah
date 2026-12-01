"""Cell library with explicit provenance on every parameter.

Provenance kinds
----------------
- ``datasheet``: value printed in a manufacturer (OEM) specification.
- ``vendor``:    value from a distributor/reseller sheet, not a signed OEM spec.
- ``assumed``:   modelling input we chose; NOT measured for this cell. Must be
                 replaced by HPPC / calorimetry data before any hardware decision.
- ``derived``:   computed from the above (pack arithmetic etc.).

Nothing in this file is a measurement made by Team OceanX.
"""
from __future__ import annotations

from dataclasses import dataclass, field, asdict
from functools import cached_property
from typing import Dict, List

import numpy as np


@dataclass(frozen=True)
class Param:
    value: float
    unit: str
    kind: str  # datasheet | vendor | assumed | derived
    source: str = ""

    def as_dict(self) -> dict:
        return asdict(self)


# --- Generic OCV(SOC) shapes (ASSUMED, chemistry-typical, not cell-measured) ---
SOC_GRID = np.array([0.0, 0.05, 0.10, 0.20, 0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.90, 0.95, 1.00])
OCV_NMC = np.array([3.00, 3.30, 3.45, 3.55, 3.62, 3.67, 3.73, 3.81, 3.90, 3.99, 4.08, 4.13, 4.19])
OCV_LFP = np.array([2.50, 2.95, 3.10, 3.20, 3.24, 3.26, 3.28, 3.29, 3.30, 3.31, 3.33, 3.36, 3.55])

OCV_SOURCE = ("Generic chemistry-typical OCV shape (assumed), level-calibrated so that a 0.2C full "
              "discharge returns the datasheet nameplate (V_nom x Q). Replace with a low-rate (C/20) OCV "
              "test or a PyBaMM-fitted curve for the selected cell.")


def _trapz(y, x):
    return float(np.sum((y[1:] + y[:-1]) * np.diff(x)) / 2.0)


@dataclass
class Cell:
    key: str
    name: str
    chemistry: str  # "NMC" | "LFP"
    p: Dict[str, Param] = field(default_factory=dict)
    notes: List[str] = field(default_factory=list)

    # convenience accessors -------------------------------------------------
    def v(self, name: str) -> float:
        return self.p[name].value

    @property
    def soc_grid(self) -> np.ndarray:
        return SOC_GRID

    @cached_property
    def ocv_table(self) -> np.ndarray:
        """Generic chemistry shape with end points pinned to this cell's window:
        OCV(0) = V_min + 0.10 V and OCV(1) = V_max, so a CV charge at V_max tapers
        to zero current at 100 % SOC and a discharge ends on the voltage cutoff."""
        tab = (OCV_NMC if self.chemistry == "NMC" else OCV_LFP).copy()
        tab[0] = self.v("v_min") + 0.10
        tab[-1] = self.v("v_max")
        # Energy calibration (Round 2 revision): shift the interior points by one constant so that the
        # mean OCV over 0-100 % SOC equals V_nom + I_0.2C x (R0 + R1). A 0.2C full discharge then
        # delivers the datasheet nameplate energy V_nom x Q, instead of the uncalibrated generic shape's
        # 3.733 V mean (which let a 2081 Wh pack deliver 2090 Wh).
        target = self.v("v_nom") + 0.2 * self.v("q_ah") * (self.v("r0_mohm") + self.v("r1_mohm")) / 1000.0
        bump = np.zeros_like(tab); bump[1:-1] = 1.0
        delta = (_trapz(tab, SOC_GRID) - target) / _trapz(bump, SOC_GRID)
        tab[1:-1] -= delta
        return tab

    def ocv(self, soc: float) -> float:
        return float(np.interp(soc, SOC_GRID, self.ocv_table))

    def dudt(self, soc: float) -> float:
        """Entropic coefficient dU/dT in V/K (ASSUMED)."""
        k = self.p["dudt_scale"].value if "dudt_scale" in self.p else 1.0
        if self.chemistry == "NMC":
            return float(k * -0.25e-3 * (1.0 + 0.3 * np.sin(np.pi * soc)))
        # LFP: small; sign varies with SOC in literature. Assumed flat small value.
        return k * -0.05e-3

    @property
    def surface_area_m2(self) -> float:
        """Lateral surface area pi*d*L (end faces treated as insulated)."""
        d = self.v("diameter_mm") / 1000.0
        L = self.v("height_mm") / 1000.0
        return float(np.pi * d * L)

    def r0_at(self, temp_c: float, temp_model: str = "linear_arrhenius") -> float:
        """Ohmic resistance R0(T) in ohm.

        - ``constant``: R0 = R0_25
        - ``linear_arrhenius``: linear beta law for 20-60 C (blueprint), Arrhenius
          below 20 C (continuous at 20 C), clamped at 60 C. All ASSUMED.
        """
        r25 = self.v("r0_mohm") / 1000.0
        if temp_model == "constant":
            return r25
        beta = self.v("r_beta_per_k")
        if temp_c >= 20.0:
            t = min(temp_c, 60.0)
            return r25 * (1.0 - beta * (t - 25.0))
        r20 = r25 * (1.0 - beta * (20.0 - 25.0))
        ea = self.v("r_ea_j_per_mol")
        tk = temp_c + 273.15
        return r20 * float(np.exp(ea / 8.314 * (1.0 / tk - 1.0 / 293.15)))

    def r1_at(self, temp_c: float, temp_model: str = "linear_arrhenius") -> float:
        scale = self.r0_at(temp_c, temp_model) / (self.v("r0_mohm") / 1000.0)
        return self.v("r1_mohm") / 1000.0 * scale

    @property
    def c1(self) -> float:
        return self.v("tau1_s") / (self.v("r1_mohm") / 1000.0)

    def as_dict(self) -> dict:
        return {
            "key": self.key,
            "name": self.name,
            "chemistry": self.chemistry,
            "params": {k: v.as_dict() for k, v in self.p.items()},
            "ocv_curve": {"soc": SOC_GRID.tolist(), "ocv_v": self.ocv_table.tolist(),
                          "kind": "assumed", "source": OCV_SOURCE},
            "notes": self.notes,
        }


def _D(v, u, s):
    return Param(v, u, "datasheet", s)


def _V(v, u, s):
    return Param(v, u, "vendor", s)


def _A(v, u, s):
    return Param(v, u, "assumed", s)


SAMSUNG_50E = "Samsung SDI INR21700-50E product specification (2021-10-21 mirror cited in research report)"
PLB_33A = "PLB IFR26650-33A product specification Rev A/05 + Master Instruments sheet (cited in research report)"
A123 = "A123 ANR26650M1-B datasheet MD100113-02 (via Lemonergy CC BY 4.0 library, per blueprint)"
IFR3200 = "Retail/distributor listings (Orion, Cottcell, SPK) per blueprint; no OEM PDF"

_COMMON_ASSUMED = {
    "cp_j_per_kgk": _A(1000.0, "J/(kg K)", "Blueprint default; cylindrical Li-ion typically 850-1100"),
    "r_beta_per_k": _A(0.008, "1/K", "Blueprint: linear R0 decline 20-60 C, NCM 18650 literature"),
    "r_ea_j_per_mol": _A(30000.0, "J/mol", "Arrhenius guardrail below 20 C; typical 20-40 kJ/mol"),
    "emissivity": _A(0.8, "-", "Nickel-plated steel can with sleeve, blueprint"),
    "coulombic_eff": _A(1.0, "-", "Blueprint, ~1.0 for Li-ion at BOL"),
    "dudt_scale": _A(1.0, "-", "Multiplier on the assumed entropic coefficient dU/dT (1 = blueprint curve; 0 = no reversible heat)"),
}

CELLS: Dict[str, Cell] = {}


def _register(cell: Cell) -> None:
    CELLS[cell.key] = cell


_register(Cell(
    key="INR21700-50E", name="Samsung INR21700-50E", chemistry="NMC",
    p={
        "v_nom": _D(3.63, "V", SAMSUNG_50E),
        "v_max": _D(4.20, "V", SAMSUNG_50E),
        "v_min": _D(2.50, "V", SAMSUNG_50E),
        "q_ah": _D(4.90, "Ah", SAMSUNG_50E + " (standard capacity, 0.2C)"),
        "q_1c_ah": _D(4.753, "Ah", SAMSUNG_50E + " (rated, 1C discharge)"),
        "i_charge_std_a": _D(2.45, "A", SAMSUNG_50E),
        "i_charge_max_a": _D(4.90, "A", SAMSUNG_50E + " - 'not for cycle life'"),
        "i_dis_cont_a": _D(9.80, "A", SAMSUNG_50E),
        "mass_g": _D(69.5, "g", SAMSUNG_50E + " (max)"),
        "diameter_mm": _D(21.25, "mm", SAMSUNG_50E + " (max, with sleeve)"),
        "height_mm": _D(70.80, "mm", SAMSUNG_50E + " (max)"),
        "t_charge_min_c": _D(0.0, "C", SAMSUNG_50E),
        "t_charge_max_c": _D(45.0, "C", SAMSUNG_50E),
        "t_dis_min_c": _D(-20.0, "C", SAMSUNG_50E),
        "t_dis_max_c": _D(60.0, "C", SAMSUNG_50E),
        "acir_mohm": _D(14.0, "mOhm", SAMSUNG_50E + " (1 kHz AC, +/-5; NOT DC R0)"),
        "cycle_life_spec": _D(500.0, "cycles to 80%", SAMSUNG_50E + " (std charge / 1C dis, 25 C)"),
        "r0_mohm": _A(15.0, "mOhm", "ECM ohmic R0 at 25 C; chosen so R0+R1 = 25 mOhm (Round 1 effective R)"),
        "r1_mohm": _A(10.0, "mOhm", "ECM polarization R1 at 25 C; needs HPPC fit"),
        "tau1_s": _A(40.0, "s", "R1*C1 time constant; typical 10-60 s for 1RC fits"),
        **_COMMON_ASSUMED,
    },
    notes=["Blueprint used 3.6 V / 69.0 g from the 2018 tentative spec; the 2021 spec gives 3.63 V / 69.5 g.",
           "Round 1 used 25 mOhm effective DC resistance; blueprint used 30 mOhm. Both are assumptions."],
))

_register(Cell(
    key="IFR26650-33A", name="PLB IFR26650-33A", chemistry="LFP",
    p={
        "v_nom": _D(3.20, "V", PLB_33A),
        "v_max": _D(3.65, "V", PLB_33A),
        "v_min": _D(2.00, "V", PLB_33A),
        "q_ah": _D(3.30, "Ah", PLB_33A + " (typical)"),
        "q_1c_ah": _D(3.27, "Ah", PLB_33A + " (minimum)"),
        "i_charge_std_a": _D(1.65, "A", PLB_33A),
        "i_charge_max_a": _D(3.30, "A", PLB_33A + " (at 25 C)"),
        "i_dis_cont_a": _D(9.90, "A", PLB_33A),
        "mass_g": _V(88.0, "g", "Master Instruments reseller sheet (Round 1 value); PLB detailed spec says 85.5 +/- 2 g"),
        "diameter_mm": _D(26.3, "mm", PLB_33A + " (approx.)"),
        "height_mm": _D(65.6, "mm", PLB_33A + " (approx.)"),
        "t_charge_min_c": _D(0.0, "C", PLB_33A),
        "t_charge_max_c": _D(45.0, "C", PLB_33A),
        "t_dis_min_c": _D(-20.0, "C", PLB_33A),
        "t_dis_max_c": _D(60.0, "C", PLB_33A),
        "acir_mohm": _D(20.0, "mOhm", PLB_33A + " (1 kHz at 30% SOC; NOT DC R0)"),
        "r0_mohm": _A(12.0, "mOhm", "ECM ohmic R0 at 25 C; R0+R1 = 20 mOhm (Round 1 effective R)"),
        "r1_mohm": _A(8.0, "mOhm", "ECM polarization R1; needs HPPC fit"),
        "tau1_s": _A(40.0, "s", "R1*C1 time constant (assumed)"),
        **_COMMON_ASSUMED,
    },
    notes=["This is the Round 1 LFP cell. The blueprint did not see the deck and audited 2.5 Ah / 3.2 Ah cells instead."],
))

_register(Cell(
    key="ANR26650M1-B", name="A123 ANR26650M1-B", chemistry="LFP",
    p={
        "v_nom": _D(3.30, "V", A123),
        "v_max": _D(3.60, "V", A123),
        "v_min": _D(2.00, "V", A123),
        "q_ah": _D(2.50, "Ah", A123),
        "q_1c_ah": _D(2.50, "Ah", A123),
        "i_charge_std_a": _D(2.50, "A", A123),
        "i_charge_max_a": _D(10.0, "A", A123 + " (4C fast)"),
        "i_dis_cont_a": _D(50.0, "A", A123),
        "mass_g": _D(76.0, "g", A123),
        "diameter_mm": _D(26.0, "mm", A123),
        "height_mm": _D(65.0, "mm", A123),
        "t_charge_min_c": _D(0.0, "C", "Project rule (plating); datasheet operating -30..55 C"),
        "t_charge_max_c": _D(45.0, "C", "Project rule; datasheet operating max 55 C"),
        "t_dis_min_c": _D(-30.0, "C", A123),
        "t_dis_max_c": _D(55.0, "C", A123),
        "acir_mohm": _D(6.0, "mOhm", A123 + " (1 kHz typical)"),
        "r0_mohm": _A(7.0, "mOhm", "ECM R0; R0+R1 = 10 mOhm (blueprint)"),
        "r1_mohm": _A(3.0, "mOhm", "ECM R1 (assumed)"),
        "tau1_s": _A(30.0, "s", "assumed"),
        **_COMMON_ASSUMED,
    },
    notes=["Cell used by Wang et al. (2011) ageing model family (2.3 Ah variant)."],
))

_register(Cell(
    key="IFR26650-3200", name="Generic IFR26650-3200 (vendor data)", chemistry="LFP",
    p={
        "v_nom": _V(3.20, "V", IFR3200),
        "v_max": _V(3.65, "V", IFR3200),
        "v_min": _V(2.00, "V", IFR3200),
        "q_ah": _V(3.20, "Ah", IFR3200),
        "q_1c_ah": _V(3.20, "Ah", IFR3200),
        "i_charge_std_a": _V(0.64, "A", IFR3200),
        "i_charge_max_a": _V(1.60, "A", IFR3200 + " (listings conflict: 1.6 vs 3.2 A; conservative)"),
        "i_dis_cont_a": _V(6.40, "A", IFR3200),
        "mass_g": _V(84.0, "g", IFR3200),
        "diameter_mm": _V(26.1, "mm", IFR3200),
        "height_mm": _V(66.0, "mm", IFR3200),
        "t_charge_min_c": _V(0.0, "C", IFR3200),
        "t_charge_max_c": _V(45.0, "C", IFR3200),
        "t_dis_min_c": _V(-20.0, "C", IFR3200),
        "t_dis_max_c": _V(60.0, "C", IFR3200),
        "acir_mohm": _V(20.0, "mOhm", IFR3200 + " (<20 claim)"),
        "r0_mohm": _A(12.0, "mOhm", "ECM R0; R0+R1 = 20 mOhm (blueprint upper bound)"),
        "r1_mohm": _A(8.0, "mOhm", "assumed"),
        "tau1_s": _A(40.0, "s", "assumed"),
        **_COMMON_ASSUMED,
    },
    notes=["Provisional: no signed OEM datasheet. Kept only to reproduce blueprint scenarios."],
))


def get_cell(key: str) -> Cell:
    try:
        return CELLS[key]
    except KeyError as e:
        raise KeyError(f"Unknown cell '{key}'. Known: {sorted(CELLS)}") from e


def cell_with_overrides(key: str, **overrides: float) -> Cell:
    """Copy of a library cell with some parameters overridden (tagged 'assumed')."""
    base = get_cell(key)
    p = dict(base.p)
    for k, val in overrides.items():
        if val is None:
            continue
        if k not in p:
            raise KeyError(f"Unknown parameter '{k}' for cell {key}")
        p[k] = Param(float(val), p[k].unit, "assumed", f"User override (library value {p[k].value})")
    return Cell(base.key, base.name, base.chemistry, p, list(base.notes))
