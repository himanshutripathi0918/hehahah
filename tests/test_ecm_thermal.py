"""Sign conventions, zero-current behaviour, conservation and limit enforcement."""
import math

import pytest

from volttwin.cells import cell_with_overrides, get_cell
from volttwin.ecm_thermal import (COOLING_PRESETS, Limits, Segment, StopReason, ThermalConfig,
                                  constant_current, lumped_analytic, simulate)

NMC = "INR21700-50E"
LFP = "IFR26650-33A"


def run(cell=NMC, S=13, P=9, segs=None, **kw):
    c = get_cell(cell) if isinstance(cell, str) else cell
    return simulate(c, S, P, segs, **kw)


# ---------------------------------------------------------------- sign convention
def test_discharge_sign_convention():
    r = run(segs=constant_current(+22.05, 600), soc0=0.8)
    s = r.summary
    assert s["soc_end"] < 0.8                       # positive current removes charge
    assert s["energy_terminal_wh"] > 0              # energy delivered to load
    assert s["ah_discharged"] == pytest.approx(22.05 * 600 / 3600)
    assert s["ah_charged"] == 0
    assert all(v <= o + 1e-12 for v, o in zip(r.series["v_cell_v"][:-1], r.series["ocv_v"][:-1]))
    assert s["energy_terminal_wh"] < s["energy_ocv_wh"]  # losses reduce delivered energy


def test_charge_sign_convention():
    r = run(segs=constant_current(-22.05, 600), soc0=0.3)
    s = r.summary
    assert s["soc_end"] > 0.3
    assert s["energy_terminal_wh"] < 0              # energy absorbed from charger
    assert s["ah_charged"] == pytest.approx(22.05 * 600 / 3600)
    assert all(v >= o - 1e-12 for v, o in zip(r.series["v_cell_v"][:-1], r.series["ocv_v"][:-1]))
    # charger supplies more than the cells store
    assert -s["energy_terminal_wh"] > -s["energy_ocv_wh"]


def test_irreversible_heat_positive_both_directions():
    d = run(segs=constant_current(+30, 300), soc0=0.6).summary
    c = run(segs=constant_current(-30, 300), soc0=0.4).summary
    assert d["heat_ohmic_j"] > 0 and c["heat_ohmic_j"] > 0
    assert d["heat_polarization_j"] > 0 and c["heat_polarization_j"] > 0
    # NMC dU/dT < 0 (assumed): reversible heat is exothermic on discharge, endothermic on charge
    assert d["heat_reversible_j"] > 0 > c["heat_reversible_j"]


def test_charge_balance_soc_vs_ampere_hours():
    r = run(segs=[Segment(900, 30.0), Segment(300, 0.0), Segment(600, -20.0)], soc0=0.7)
    q_pack = 9 * 4.9
    net_ah = r.summary["ah_discharged"] - r.summary["ah_charged"]
    assert (0.7 - r.summary["soc_end"]) * q_pack == pytest.approx(net_ah, rel=1e-9)


# ---------------------------------------------------------------- zero current
def test_zero_current_at_ambient_is_a_fixed_point():
    r = run(segs=constant_current(0.0, 3600), soc0=0.5, ambient_c=30.0)
    s = r.summary
    assert r.stop_reason == StopReason.COMPLETED
    assert s["soc_end"] == 0.5
    assert s["t_cell_end_c"] == pytest.approx(30.0, abs=1e-12)
    assert s["energy_terminal_wh"] == 0 and s["heat_ohmic_j"] == 0 and s["heat_reversible_j"] == 0
    assert r.series["v_cell_v"][0] == pytest.approx(get_cell(NMC).ocv(0.5))


def test_rest_relaxes_polarization_and_temperature():
    c = get_cell(NMC)
    r = run(segs=[Segment(600, 40.0), Segment(1800, 0.0)], soc0=0.8, ambient_c=25.0)
    v1 = r.series["v1_v"]
    i = r.series["i_pack_a"]
    first_rest = i.index(0.0)
    assert v1[first_rest] > 0.01                     # polarized after load
    assert abs(v1[-1]) < 1e-6                        # relaxed after 1800 s (tau1 = 40 s)
    assert r.series["v_cell_v"][-1] == pytest.approx(c.ocv(r.summary["soc_end"]), abs=1e-6)
    temps = r.series["t_cell_c"][first_rest:]
    assert all(b <= a + 1e-12 for a, b in zip(temps, temps[1:]))  # monotonic cooling at rest
    assert r.summary["soc_end"] == pytest.approx(r.series["soc"][first_rest], abs=1e-12)


def test_warm_cell_at_rest_follows_newton_cooling():
    c = get_cell(NMC)
    r = run(segs=constant_current(0.0, 1825), soc0=0.5, ambient_c=25.0, t0_c=45.0)
    tau = c.v("mass_g") / 1000 * 1000 / (8.0 * c.surface_area_m2)
    expected = 25.0 + 20.0 * math.exp(-1825 / tau)
    assert r.summary["t_cell_end_c"] == pytest.approx(expected, rel=1e-9)


# ---------------------------------------------------------------- conservation
def test_energy_balances_close():
    r = run(segs=[Segment(1200, 44.1), Segment(300, 0.0), Segment(900, -22.05)], soc0=0.9)
    s = r.summary
    scale = abs(s["energy_ocv_wh"]) * 3600
    assert abs(s["electrical_balance_residual_j"]) < 1e-9 * scale
    assert abs(s["rc_balance_residual_j"]) < 0.01 * s["heat_polarization_j"]


def test_constant_heat_matches_closed_form_exactly():
    c = cell_with_overrides(NMC, r0_mohm=30.0, r1_mohm=1e-6, mass_g=69.0)
    r = simulate(c, 13, 9, constant_current(44.1, 1800), soc0=1.0, ambient_c=45.0,
                 r_temp_model="constant", include_entropic=False, include_polarization_heat=False)
    ref = lumped_analytic(4.9 ** 2 * 0.030, 8.0, c.surface_area_m2, 0.069, 1000.0, 1800.0)
    assert r.summary["t_cell_end_c"] == pytest.approx(45.0 + ref["dT_k"], abs=1e-9)


def test_pack_rth_mode_converges_to_round1_steady_formula():
    th = COOLING_PRESETS["round1_passive"]
    c = cell_with_overrides(NMC, r1_mohm=1e-6, r0_mohm=25.0)
    r = simulate(c, 13, 9, constant_current(44.1, 200000), soc0=1.0, ambient_c=35.0, thermal=th,
                 r_temp_model="constant", include_entropic=False, include_polarization_heat=False,
                 enforce_limits=False, limits=Limits.from_cell(c, v_min=-10))
    # SOC empties after 3600 s, so check the closed form at that time instead
    tau = 0.35 * 117 * 0.0695 * 1000
    expected = 35 + 70.22925 * 0.35 * (1 - math.exp(-3600 / tau))
    assert r.stop_reason == StopReason.SOC_EMPTY
    assert r.summary["t_cell_end_c"] == pytest.approx(expected, abs=1e-6)
    assert expected < 59.58  # the deck's 59.6 C is the steady state, reached only after >> tau


# ---------------------------------------------------------------- limits and stop reasons
def test_stop_v_min():
    r = run(segs=constant_current(44.1, 5000), soc0=1.0, ambient_c=25.0)
    assert r.stop_reason in (StopReason.V_MIN_CUTOFF, StopReason.SOC_EMPTY)
    r = run(segs=constant_current(44.1, 5000), soc0=0.05, ambient_c=25.0)
    assert r.stop_reason == StopReason.V_MIN_CUTOFF
    assert r.summary["v_cell_min_v"] >= 2.5


def test_stop_v_max_without_cv_and_cv_taper_with_cv():
    r = run(segs=constant_current(-22.05, 20000), soc0=0.5)
    assert r.stop_reason == StopReason.V_MAX_CUTOFF
    assert r.summary["v_cell_max_v"] <= 4.2 + 1e-9
    r = run(segs=constant_current(-22.05, 20000, cv_hold=True), soc0=0.5)
    assert r.stop_reason == StopReason.CV_TAPER_COMPLETE
    assert r.summary["v_cell_max_v"] <= 4.2 + 1e-9
    assert r.summary["soc_end"] > 0.98


def test_stop_overcurrent_discharge_at_t0():
    r = run(segs=constant_current(3.5 * 44.1, 600))  # 3.5C > 2C continuous
    assert r.stop_reason == StopReason.OVERCURRENT_DISCHARGE
    assert r.stop_time_s == 0.0
    assert r.violations[0]["reason"] == "OVERCURRENT_DISCHARGE"


def test_stop_overcurrent_charge():
    r = run(segs=constant_current(-1.5 * 44.1, 600), soc0=0.2)  # 1.5C charge > 1C max
    assert r.stop_reason == StopReason.OVERCURRENT_CHARGE


def test_stop_charge_below_zero_c():
    r = run(segs=constant_current(-44.1, 600), soc0=0.2, ambient_c=-5.0)
    assert r.stop_reason == StopReason.T_MIN_CHARGE and r.stop_time_s == 0.0


def test_stop_charge_above_45c():
    r = run(segs=constant_current(-22.05, 600), soc0=0.2, ambient_c=46.0)
    assert r.stop_reason == StopReason.T_MAX_CHARGE


def test_stop_discharge_over_temperature():
    th = ThermalConfig("cell_h", 2.0)
    r = run(segs=constant_current(88.2, 1800), soc0=1.0, ambient_c=45.0, thermal=th)
    assert r.stop_reason == StopReason.T_MAX_DISCHARGE
    assert r.summary["t_cell_peak_c"] == pytest.approx(60.0, abs=0.2)


def test_discharge_below_minus_20_blocked():
    r = run(segs=constant_current(10.0, 60), soc0=0.8, ambient_c=-25.0)
    assert r.stop_reason == StopReason.T_MIN_DISCHARGE


def test_what_if_mode_records_but_does_not_stop():
    th = ThermalConfig("cell_h", 2.0)
    r = run(segs=constant_current(88.2, 1200), soc0=1.0, ambient_c=45.0, thermal=th, enforce_limits=False)
    assert r.stop_reason == StopReason.COMPLETED
    assert any(v["reason"] == "T_MAX_DISCHARGE" for v in r.violations)
    assert r.summary["t_cell_peak_c"] > 60.0


def test_soc_bounds_always_enforced():
    r = run(segs=constant_current(44.1, 10000), soc0=1.0, enforce_limits=False,
            limits=Limits.from_cell(get_cell(NMC), v_min=0.0))
    assert r.stop_reason == StopReason.SOC_EMPTY
    assert r.summary["soc_end"] == 0.0


@pytest.mark.parametrize("kw", [dict(soc0=1.2), dict(soc0=-0.1), dict(dt=0)])
def test_bad_inputs(kw):
    with pytest.raises(ValueError):
        run(segs=constant_current(1.0, 10), **kw)


def test_lfp_runs_and_delivers_rated_energy():
    r = run(LFP, 15, 13, constant_current(42.9 * 0.5, 9000), soc0=1.0, ambient_c=25.0)
    assert r.stop_reason in (StopReason.V_MIN_CUTOFF, StopReason.SOC_EMPTY)
    assert r.summary["ah_discharged"] == pytest.approx(42.9, rel=0.02)
    assert r.summary["energy_terminal_wh"] == pytest.approx(2059.2, rel=0.05)
