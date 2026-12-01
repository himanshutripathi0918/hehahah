"""Reference pack vs hand calculation (numbers worked by hand in docs/hand_calc.md)."""
import math

import pytest

from volttwin.cells import cell_with_overrides, get_cell
from volttwin.pack_sizing import PackDesign, flat, size_pack


def test_reference_13s9p_50e_matches_hand_calc():
    s = flat(size_pack(PackDesign(get_cell("INR21700-50E"), 13, 9, layout="inline")))
    # hand calc: 13 x 3.63 = 47.19 V ; 9 x 4.9 = 44.1 Ah ; 47.19 x 44.1 = 2081.079 Wh
    assert s["n_cells"] == 117
    assert s["v_nom"] == pytest.approx(47.19, abs=1e-9)
    assert s["v_max"] == pytest.approx(54.60, abs=1e-9)
    assert s["v_min"] == pytest.approx(32.50, abs=1e-9)
    assert s["capacity_ah"] == pytest.approx(44.1, abs=1e-9)
    assert s["energy_nom_wh"] == pytest.approx(2081.079, abs=1e-6)
    # Round 2 revision: usable = 0.2C energy inside the 90 % DoD window on the calibrated OCV curve
    assert s["energy_usable_wh"] == pytest.approx(1904.74, abs=0.05)
    assert s["energy_usable_wh"] <= s["energy_nom_wh"]
    # 117 x 69.5 g = 8.1315 kg
    assert s["mass_cells_kg"] == pytest.approx(8.1315, abs=1e-9)
    # 9 x 9.8 A = 88.2 A continuous = 2.0C
    assert s["i_dis_cont_a"] == pytest.approx(88.2)
    assert s["c_rate_dis_cont"] == pytest.approx(2.0)
    # R_pack = 13/9 x 25 mOhm = 36.111 mOhm; 1C heat = 44.1^2 x 0.036111 = 70.229 W (deck: 70.2 W)
    assert s["r_pack_mohm"] == pytest.approx(13 / 9 * 25.0)
    assert s["joule_heat_1c_w"] == pytest.approx(70.22925, abs=1e-6)
    assert s["joule_heat_2c_w"] == pytest.approx(4 * 70.22925, abs=1e-6)  # deck: 280.9 W
    # equivalence with the deck formula Q = N I_cell^2 R_cell
    assert s["joule_heat_1c_w"] == pytest.approx(117 * 4.9 ** 2 * 0.025)
    # inline geometry: pitch 23.25 ; L = 13*23.25+2 = 304.25 ; W = 9*23.25+2 = 211.25 ; H = 85.8
    assert s["length_mm"] == pytest.approx(304.25)
    assert s["width_mm"] == pytest.approx(211.25)
    assert s["height_mm"] == pytest.approx(85.80)
    assert s["busbar_area_mm2"] == pytest.approx(29.4)


def test_staggered_geometry_matches_blueprint():
    s = flat(size_pack(PackDesign(get_cell("INR21700-50E"), 13, 9, layout="staggered")))
    # L = 13*23.25 + 0.5*23.25 + 2 = 315.875 ; W = 8*(sqrt3/2)*23.25 + 21.25 + 4
    assert s["length_mm"] == pytest.approx(315.875)
    assert s["width_mm"] == pytest.approx(8 * math.sqrt(3) / 2 * 23.25 + 25.25)
    assert s["core_volume_l"] == pytest.approx(5.05, abs=0.005)  # blueprint 5.05 L


def test_blueprint_variant_with_its_assumptions():
    """Blueprint used 3.6 V, 69.0 g, 30 mOhm -> 2063.9 Wh, 8.07 kg, 84.28 W."""
    c = cell_with_overrides("INR21700-50E", v_nom=3.6, mass_g=69.0)
    s = flat(size_pack(PackDesign(c, 13, 9), r_cell_eff_mohm=30.0))
    assert s["energy_nom_wh"] == pytest.approx(2063.88, abs=0.01)
    assert s["mass_cells_kg"] == pytest.approx(8.073, abs=1e-3)
    assert s["joule_heat_1c_w"] == pytest.approx(84.28, abs=0.01)


def test_round1_lfp_option_b():
    s = flat(size_pack(PackDesign(get_cell("IFR26650-33A"), 15, 13)))
    assert s["v_nom"] == pytest.approx(48.0)
    assert s["capacity_ah"] == pytest.approx(42.9)
    assert s["energy_nom_wh"] == pytest.approx(2059.2)
    assert s["energy_usable_wh"] == pytest.approx(1882.31, abs=0.05)  # 0.2C energy in the 90 % DoD window
    # 195 x 88 g = 17.16 kg: cells alone exceed the 15 kg pack target
    assert s["mass_cells_kg"] == pytest.approx(17.16)
    assert s["joule_heat_1c_w"] == pytest.approx(195 * 3.3 ** 2 * 0.020)  # 42.47 W


def test_override_is_tagged_assumed():
    c = cell_with_overrides("INR21700-50E", r0_mohm=20.0)
    assert c.p["r0_mohm"].kind == "assumed" and "override" in c.p["r0_mohm"].source.lower()


def test_datasheet_values_are_labelled():
    c = get_cell("INR21700-50E")
    for k in ("v_nom", "v_max", "v_min", "q_ah", "i_dis_cont_a", "i_charge_max_a", "mass_g"):
        assert c.p[k].kind == "datasheet"
    for k in ("r0_mohm", "r1_mohm", "tau1_s", "cp_j_per_kgk"):
        assert c.p[k].kind == "assumed"


@pytest.mark.parametrize("S,P,gap", [(0, 9, 2.0), (13, 0, 2.0), (13, 9, -1.0)])
def test_invalid_design_rejected(S, P, gap):
    with pytest.raises(ValueError):
        PackDesign(get_cell("INR21700-50E"), S, P, cell_gap_mm=gap)


def test_full_window_usable_equals_nameplate():
    """OCV calibration: a 0.2C discharge over the full window returns the datasheet nameplate."""
    from volttwin.pack_sizing import usable_window_wh
    for key, S, P in [("INR21700-50E", 13, 9), ("IFR26650-33A", 15, 13)]:
        c = get_cell(key)
        assert usable_window_wh(c, S, P, 1.0) == pytest.approx(S * c.v("v_nom") * P * c.v("q_ah"), rel=1e-6)
