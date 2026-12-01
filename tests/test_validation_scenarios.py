"""The six Round 2 blueprint validation scenarios.

Each scenario is checked twice where it matters:
  * "blueprint assumptions": constant R = 30 mOhm, I^2 R heat only, 3.6 V / 69.0 g 50E.
    These reproduce the blueprint's hand numbers exactly and prove the solver is right.
  * "full model": VoltTwin defaults (R0+R1 = 25 mOhm, R(T), polarization + entropic heat).
    These are what the demo shows; differences are reported, not hidden.
"""
import pytest

from volttwin.ageing import wang_efc_to_loss
from volttwin.bms_rules import DesignContext, check_design
from volttwin.cells import cell_with_overrides, get_cell
from volttwin.ecm_thermal import (COOLING_PRESETS, StopReason, ThermalConfig, constant_current,
                                  lumped_analytic, simulate)

BP = dict(r_temp_model="constant", include_entropic=False, include_polarization_heat=False)


def nmc_bp():
    return cell_with_overrides("INR21700-50E", r0_mohm=30.0, r1_mohm=1e-6, mass_g=69.0, v_nom=3.6)


def passive():
    return ThermalConfig("cell_h", 8.0)


def forced():
    return ThermalConfig("cell_h", 45.0, open_air_cooling=True)


def by_id(report, rid):
    return next(f for f in report["findings"] if f["id"] == rid)


# ---- Scenario 1: nominal baseline 0.5C at 25 C ------------------------------------
def test_s1_nominal_blueprint_assumptions():
    r = simulate(nmc_bp(), 13, 9, constant_current(22.05, 8000), ambient_c=25.0, thermal=passive(), **BP)
    assert r.stop_reason in (StopReason.V_MIN_CUTOFF, StopReason.SOC_EMPTY)
    assert r.summary["v_cell_min_v"] >= 2.5 and r.summary["v_cell_max_v"] <= 4.2
    assert r.summary["t_rise_peak_k"] < 5.0
    lfp = cell_with_overrides("IFR26650-3200", r0_mohm=20.0, r1_mohm=1e-6)
    r = simulate(lfp, 15, 13, constant_current(20.8, 8000), ambient_c=25.0, thermal=passive(), **BP)
    assert r.summary["v_cell_min_v"] >= 2.0 and r.summary["t_rise_peak_k"] < 5.0


def test_s1_nominal_full_model_finding():
    """Full model: entropic heat (blueprint's own dU/dT) pushes the NMC rise above 5 K."""
    r = simulate(get_cell("INR21700-50E"), 13, 9, constant_current(22.05, 8000), ambient_c=25.0,
                 thermal=passive())
    assert r.summary["v_cell_min_v"] >= 2.5
    assert 5.0 < r.summary["t_rise_peak_k"] < 12.0
    assert r.summary["heat_reversible_j"] > r.summary["heat_ohmic_j"]
    lfp = simulate(get_cell("IFR26650-33A"), 15, 13, constant_current(21.45, 8000), ambient_c=25.0,
                   thermal=passive())
    assert lfp.summary["t_rise_peak_k"] < 5.0


# ---- Scenario 2: 2C traction surge -------------------------------------------------
def test_s2_2c_surge_blueprint_numbers():
    c = nmc_bp()
    what_if = simulate(c, 13, 9, constant_current(88.2, 1800), ambient_c=45.0, thermal=passive(),
                       enforce_limits=False, **BP)
    assert what_if.summary["t_cell_peak_c"] == pytest.approx(92.8, abs=0.05)
    enforced = simulate(c, 13, 9, constant_current(88.2, 1800), ambient_c=45.0, thermal=passive(), **BP)
    assert enforced.stop_reason == StopReason.T_MAX_DISCHARGE
    assert enforced.stop_time_s < 600  # trips within ~7 min
    cooled = simulate(c, 13, 9, constant_current(88.2, 1800), ambient_c=45.0, thermal=forced(),
                      enforce_limits=False, **BP)
    assert cooled.summary["t_cell_peak_c"] == pytest.approx(58.5, abs=0.05)
    assert not any(v["reason"] == "T_MAX_DISCHARGE" for v in cooled.violations)


def test_s2_2c_surge_full_model():
    c = get_cell("INR21700-50E")
    r = simulate(c, 13, 9, constant_current(88.2, 1800), ambient_c=45.0, thermal=passive())
    assert r.stop_reason == StopReason.T_MAX_DISCHARGE
    r = simulate(c, 13, 9, constant_current(88.2, 1800), ambient_c=45.0, thermal=forced(), enforce_limits=False)
    assert r.summary["t_cell_peak_c"] < 60.0


# ---- Scenario 3: 45 C ambient at 1C + LFP ageing ---------------------------------
def test_s3_hot_ambient():
    c = nmc_bp()
    r = simulate(c, 13, 9, constant_current(44.1, 3600), ambient_c=45.0, thermal=passive(),
                 enforce_limits=False, **BP)
    assert r.summary["t_cell_peak_c"] == pytest.approx(61.4, abs=0.05)
    r = simulate(c, 13, 9, constant_current(44.1, 3600), ambient_c=45.0, thermal=passive(), **BP)
    assert r.stop_reason == StopReason.T_MAX_DISCHARGE  # Tier 2 hard stop
    efc35 = wang_efc_to_loss(35.0, 0.5)["efc"]
    efc45 = wang_efc_to_loss(45.0, 0.5)["efc"]
    assert efc35 == pytest.approx(1714, abs=1)
    assert efc45 == pytest.approx(849, abs=1)
    assert efc35 / efc45 == pytest.approx(2.0, abs=0.05)


# ---- Scenario 4: cooling regime transition ----------------------------------------
def test_s4_cooling_transition_and_ip67_alert():
    c = nmc_bp()
    q = 4.9 ** 2 * 0.030
    t8 = lumped_analytic(q, 8.0, c.surface_area_m2, 0.069, 1000.0, 3600)["tau_s"]
    t45 = lumped_analytic(q, 45.0, c.surface_area_m2, 0.069, 1000.0, 3600)["tau_s"]
    assert t8 == pytest.approx(1825, abs=2)
    assert t45 == pytest.approx(324, abs=1)
    assert t8 / t45 == pytest.approx(5.625)
    rep = check_design(DesignContext(cell=get_cell("INR21700-50E"), series=13, parallel=9, mission="e2w",
                                     cooling_open_air=COOLING_PRESETS["forced_air"].open_air_cooling))
    assert by_id(rep, "AIS156_IPX7_COOLING")["severity"] == "fail"
    rep = check_design(DesignContext(cell=get_cell("INR21700-50E"), series=13, parallel=9,
                                     mission="stationary_ess", cooling_open_air=True))
    assert all(f["id"] != "AIS156_IPX7_COOLING" for f in rep["findings"])


# ---- Scenario 5: cold-climate charge abuse ----------------------------------------
def test_s5_cold_charge():
    c = get_cell("INR21700-50E")
    r = simulate(c, 13, 9, constant_current(-44.1, 600), soc0=0.2, ambient_c=-5.0)
    assert r.stop_reason == StopReason.T_MIN_CHARGE and r.stop_time_s == 0.0
    ctx = dict(cell=c, series=13, parallel=9, chg_current_a=44.1)
    assert by_id(check_design(DesignContext(**ctx, ambient_c=0.0)), "CHARGE_TEMPERATURE")["severity"] == "fail"
    assert by_id(check_design(DesignContext(**ctx, ambient_c=5.0)), "CHARGE_TEMPERATURE")["severity"] == "warn"
    assert by_id(check_design(DesignContext(**ctx, ambient_c=25.0)), "CHARGE_TEMPERATURE")["severity"] == "pass"


# ---- Scenario 6: invalid configuration injection ----------------------------------
@pytest.mark.parametrize("kw,rule", [
    (dict(series=10), "BUS_VOLTAGE_WINDOW"),
    (dict(cell_gap_mm=0.0), "CELL_GAP"),
    (dict(sensor_count=2), "AIS156_TEMP_SENSORS"),
    (dict(dis_current_a=3.5 * 44.1), "DISCHARGE_CURRENT"),
])
def test_s6_invalid_configs_rejected(kw, rule):
    base = dict(cell=get_cell("INR21700-50E"), series=13, parallel=9, mission="e2w")
    base.update(kw)
    rep = check_design(DesignContext(**base))
    assert rep["status"] == "REJECTED"
    assert by_id(rep, rule)["severity"] == "fail"


def test_s6_valid_reference_not_rejected():
    rep = check_design(DesignContext(cell=get_cell("INR21700-50E"), series=13, parallel=9, mission="e2w",
                                     dis_current_a=44.1, chg_current_a=22.05, ambient_c=25.0,
                                     pack_mass_kg=10.4, cell_mass_kg=8.13, active_parallel_protection=True))
    assert rep["status"] != "REJECTED"


def test_s6_overcurrent_rejected_by_simulator():
    r = simulate(get_cell("INR21700-50E"), 13, 9, constant_current(3.5 * 44.1, 60))
    assert r.stop_reason == StopReason.OVERCURRENT_DISCHARGE
