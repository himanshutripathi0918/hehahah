"""Generate the Stage 1 evidence outputs in ./outputs (JSON + CSV)."""
import csv
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from volttwin.ageing import scenario_ageing, wang_efc_to_loss  # noqa: E402
from volttwin.cells import CELLS, cell_with_overrides, get_cell  # noqa: E402
from volttwin.designs import (ROUND1_DECK_VALUES, ROUND1_DESIGNS, evaluate_design,  # noqa: E402
                              round1_steady_formula)
from volttwin.ecm_thermal import COOLING_PRESETS, ThermalConfig, constant_current, simulate  # noqa: E402
from volttwin.pack_sizing import PackDesign, flat, size_pack  # noqa: E402

OUT = ROOT / "outputs"
OUT.mkdir(exist_ok=True)
BP = dict(r_temp_model="constant", include_entropic=False, include_polarization_heat=False)


def dump(name, obj):
    (OUT / name).write_text(json.dumps(obj, indent=2, default=str))


# 1. Reference pack vs hand calculation
s = flat(size_pack(PackDesign(get_cell("INR21700-50E"), 13, 9, layout="inline")))
hand = {"v_nom": 13 * 3.63, "capacity_ah": 9 * 4.9, "energy_nom_wh": 13 * 3.63 * 9 * 4.9,
        "mass_cells_kg": 117 * 0.0695, "i_dis_cont_a": 9 * 9.8, "r_pack_mohm": 13 / 9 * 25,
        "joule_heat_1c_w": 117 * 4.9 ** 2 * 0.025, "length_mm": 13 * 23.25 + 2, "width_mm": 9 * 23.25 + 2,
        "busbar_area_mm2": 88.2 / 3}
rows = [{"quantity": k, "hand_calc": round(v, 6), "volttwin": round(s[k], 6), "abs_error": abs(s[k] - v)}
        for k, v in hand.items()]
with open(OUT / "reference_pack_vs_hand_calc.csv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=rows[0].keys()); w.writeheader(); w.writerows(rows)

# 2. Blueprint scenarios (blueprint assumptions vs full model)
nmc_bp = cell_with_overrides("INR21700-50E", r0_mohm=30.0, r1_mohm=1e-6, mass_g=69.0, v_nom=3.6)
lfp_bp = cell_with_overrides("IFR26650-3200", r0_mohm=20.0, r1_mohm=1e-6)
P8, F45 = ThermalConfig("cell_h", 8.0), ThermalConfig("cell_h", 45.0, open_air_cooling=True)
cases = [
    ("S1 NMC 0.5C 25C passive", "INR21700-50E", nmc_bp, 13, 9, 22.05, 25, P8, "<5 K rise"),
    ("S1 LFP-3200 0.5C 25C passive", "IFR26650-3200", lfp_bp, 15, 13, 20.8, 25, P8, "<5 K rise"),
    ("S2 NMC 2C 45C passive", "INR21700-50E", nmc_bp, 13, 9, 88.2, 45, P8, "92.8 C"),
    ("S2 NMC 2C 45C forced", "INR21700-50E", nmc_bp, 13, 9, 88.2, 45, F45, "58.5 C"),
    ("S3 NMC 1C 45C passive", "INR21700-50E", nmc_bp, 13, 9, 44.1, 45, P8, "61.4 C"),
]
srows = []
for name, key, bp_cell, S, P, I, Ta, th, expect in cases:
    dur = 3600 * P * bp_cell.v("q_ah") / I
    a = simulate(bp_cell, S, P, constant_current(I, dur), ambient_c=Ta, thermal=th, enforce_limits=False, **BP)
    b = simulate(get_cell(key), S, P, constant_current(I, dur), ambient_c=Ta, thermal=th, enforce_limits=False)
    e = simulate(get_cell(key), S, P, constant_current(I, dur * 1.1), ambient_c=Ta, thermal=th)
    srows.append({"scenario": name, "blueprint_expects": expect,
                  "volttwin_blueprint_assumptions_peak_c": round(a.summary["t_cell_peak_c"], 2),
                  "volttwin_full_model_peak_c": round(b.summary["t_cell_peak_c"], 2),
                  "full_model_enforced_stop_reason": e.stop_reason.value,
                  "full_model_enforced_stop_time_s": round(e.stop_time_s),
                  "full_model_delivered_ah": round(e.summary["ah_discharged"], 2)})
srows.append({"scenario": "S3 Wang LFP 0.5C EFC 35C -> 45C", "blueprint_expects": "1714 -> 849",
              "volttwin_blueprint_assumptions_peak_c": f"{wang_efc_to_loss(35, 0.5)['efc']:.0f} -> "
                                                       f"{wang_efc_to_loss(45, 0.5)['efc']:.0f}",
              "volttwin_full_model_peak_c": "", "full_model_enforced_stop_reason": "",
              "full_model_enforced_stop_time_s": "", "full_model_delivered_ah": ""})
with open(OUT / "blueprint_scenarios.csv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=srows[0].keys()); w.writeheader(); w.writerows(srows)

# 3. Round 1 designs: poster formula vs transient full model at the deck's conditions
r1 = {}
for k, d in ROUND1_DESIGNS.items():
    rth = COOLING_PRESETS[d["cooling"]].rth_k_per_w
    full = evaluate_design(d["cell"], d["S"], d["P"], cooling=d["cooling"], ambient_c=35.0,
                           discharge_c_rate=1.0, charge_c_rate=1.0, mass_limit_kg=15.0)
    r1[k] = {"label": d["label"], "deck": ROUND1_DECK_VALUES[k],
             "poster_formula_recomputed": round1_steady_formula(d["cell"], d["S"], d["P"], rth),
             "full_model_1C_discharge_peak_c": full["discharge"]["summary"]["t_cell_peak_c"],
             "full_model_1C_charge_peak_c": full["charge"]["summary"]["t_cell_peak_c"],
             "full_model_charge_stop": full["charge"]["stop_reason"],
             "full_model_charge_time_min": full["charge"]["charge_time_min"],
             "checks_status": full["checks"]["status"],
             "fails": [f["id"] for f in full["checks"]["findings"] if f["severity"] == "fail"],
             "warns": [f["id"] for f in full["checks"]["findings"] if f["severity"] == "warn"]}
dump("round1_designs_reassessed.json", r1)

# 4. Full evaluation of the reference pack, plus cell library export
dump("reference_13s9p_evaluation.json", evaluate_design("INR21700-50E", 13, 9, cooling="passive", ambient_c=35.0))
dump("cell_library.json", [c.as_dict() for c in CELLS.values()])
dump("ageing_lfp_33a_30C.json", scenario_ageing(get_cell("IFR26650-33A"), cell_temp_c=30.0, dod=0.8))

print(json.dumps({"reference": rows, "scenarios": srows, "round1": r1}, indent=1, default=str))
