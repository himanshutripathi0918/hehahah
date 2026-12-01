"""Phase 1.4: thermal resistance chain for Option C (sealed module, aluminium plate under the cells).

Path: cell core -> (axial conduction) -> cell bottom face -> gap pad -> Al plate -> plate/case interface
      -> case outer surface -> ambient (convection + radiation).
Output: total pack conductance UA and the equivalent 'effective h' on the 117 cell lateral areas that
VoltTwin's cell_h model uses (h_eff = UA / (N * pi * d * L)).
All inputs are stated assumptions with a source; nothing here is measured by Team OceanX.
"""
import json, math, sys

N, D, L = 117, 0.02125, 0.0708                    # Samsung 50E max dimensions (datasheet)
A_LAT = N * math.pi * D * L                        # 0.553 m2: area VoltTwin's h acts on
A_END = N * math.pi * D ** 2 / 4                   # 0.0415 m2: cell bottoms on the plate
BOX = (0.316, 0.186, 0.086)                        # VoltTwin sizing L x W x H (m)
A_BASE = BOX[0] * BOX[1]
A_BOX = 2 * (BOX[0] * BOX[1] + BOX[0] * BOX[2] + BOX[1] * BOX[2])

ASSUME = {
    "k_axial_w_mk": (30.4, "Drake et al. 2014, J. Power Sources 252, 298-304 (26650 cell, axial)"),
    "k_pad_w_mk": (3.0, "typical 3 W/mK silicone gap pad (e.g. Bergquist Gap Pad 3000 class), assumed"),
    "t_pad_m": (1.0e-3, "assumed 1 mm pad"),
    "h_contact_w_m2k": (2000.0, "assumed plate-to-case contact conductance with TIM, bolted"),
    "h_ext_still_w_m2k": (10.0, "natural convection ~5 + radiation ~5 W/m2K at ~40 C surface, assumed"),
    "h_ext_ride_w_m2k": (25.0, "riding airflow over an exposed finned base, ~3 m/s, assumed"),
    "fin_area_ratio": (3.0, "finned base area / plain base area, assumed"),
    "h_ext_fan_w_m2k": (50.0, "small axial fan blowing over external fins (outside the sealed box), assumed"),
    "fin_area_ratio_fan": (6.0, "larger external fin pack for the fan design: fin area / base area, assumed"),
}
v = {k: x[0] for k, x in ASSUME.items()}

R_cell = (L / 2) / (v["k_axial_w_mk"] * A_END)
R_pad = v["t_pad_m"] / (v["k_pad_w_mk"] * A_END)
R_contact = 1 / (v["h_contact_w_m2k"] * A_BASE)
R_int = R_cell + R_pad + R_contact

cases = {
    "sealed box, still air": v["h_ext_still_w_m2k"] * A_BOX,
    "sealed box + finned base, still air": v["h_ext_still_w_m2k"] * (A_BOX - A_BASE + v["fin_area_ratio"] * A_BASE),
    "sealed box + finned base in riding airflow": v["h_ext_ride_w_m2k"] * v["fin_area_ratio"] * A_BASE
                                                  + v["h_ext_still_w_m2k"] * (A_BOX - A_BASE),
    "sealed box + fan over external fins (Option C, Round 2 revision)": v["h_ext_fan_w_m2k"] * v["fin_area_ratio_fan"] * A_BASE
                                                  + v["h_ext_still_w_m2k"] * (A_BOX - A_BASE),
}
out = {"assumptions": ASSUME, "areas_m2": {"cell_lateral_total": A_LAT, "cell_bottoms_total": A_END,
                                            "box_outer": A_BOX, "base": A_BASE},
       "R_internal_k_per_w": {"cell_axial": R_cell, "gap_pad": R_pad, "plate_case_contact": R_contact,
                              "total": R_int}, "cases": {}}
for name, ua_ext in cases.items():
    ua = 1 / (R_int + 1 / ua_ext)
    out["cases"][name] = {"UA_ext_w_per_k": ua_ext, "UA_total_w_per_k": ua, "h_eff_w_m2k": ua / A_LAT}
ua20 = 20 * A_LAT
out["h20_requirement"] = {"UA_total_w_per_k": ua20, "UA_ext_needed_w_per_k": 1 / (1 / ua20 - R_int),
                          "note": "external hA the case must reach for effective h = 20 W/m2K"}
json.dump(out, sys.stdout, indent=1)
