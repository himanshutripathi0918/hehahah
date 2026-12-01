import pytest
from fastapi.testclient import TestClient

from volttwin.ageing import nmc_efc_to_loss, scenario_ageing, wang_efc_to_loss, wang_loss_pct
from volttwin.api import app
from volttwin.bms_rules import DesignContext, check_design
from volttwin.cells import get_cell
from volttwin.designs import ROUND1_DECK_VALUES, ROUND1_DESIGNS, evaluate_design, round1_steady_formula
from volttwin.ecm_thermal import COOLING_PRESETS


# ---------------------------------------------------------------- ageing
def test_wang_reproduces_blueprint_table():
    assert wang_efc_to_loss(25.0, 0.5)["efc"] == pytest.approx(3629, abs=1)
    assert wang_efc_to_loss(25.0, 0.5)["ah_throughput_ref"] == pytest.approx(16693, abs=2)
    assert wang_efc_to_loss(45.0, 0.5)["ah_throughput_ref"] == pytest.approx(3904, abs=2)


def test_wang_inverse_consistency():
    ah = wang_efc_to_loss(35.0, 2.0, 15.0)["ah_throughput_ref"]
    assert wang_loss_pct(ah, 35.0, 2.0) == pytest.approx(15.0, rel=1e-9)


def test_ageing_monotonic_in_temperature():
    lfp = [wang_efc_to_loss(t, 0.5)["efc"] for t in (25, 35, 45, 55)]
    assert all(a > b for a, b in zip(lfp, lfp[1:]))
    nmc = [nmc_efc_to_loss(t) for t in (25, 35, 45)]
    assert all(a > b for a, b in zip(nmc, nmc[1:]))
    assert nmc_efc_to_loss(30.0) == pytest.approx(500.0)  # datasheet anchor (30 C cell temperature, assumed)
    assert nmc_efc_to_loss(5.0) < nmc_efc_to_loss(15.0)   # plating penalty (assumed)


def test_scenario_ageing_labels_and_cost():
    r = scenario_ageing(get_cell("IFR26650-33A"), cell_temp_c=30.0, dod=0.8, cycles_per_day=1.0,
                        usable_energy_wh=1647.4, pack_cost_inr=60000)
    assert r["status"] == "transferred_not_calibrated"
    assert any("Calendar" in w for w in r["warnings"])
    assert r["years_to_eol_cycling_only"] == pytest.approx(r["efc_to_eol"] / (0.8 * 365))
    assert r["inr_per_kwh_delivered"] > 0
    n = scenario_ageing(get_cell("INR21700-50E"), cell_temp_c=25.0)
    assert n["status"] == "illustrative_assumed"
    assert n["curve"][0]["soh_pct"] == 100.0


# ---------------------------------------------------------------- BMS rules
def test_lfp_cells_alone_exceed_mass_target():
    c = get_cell("IFR26650-33A")
    rep = check_design(DesignContext(cell=c, series=15, parallel=13, mission="e2w",
                                     cell_mass_kg=17.16, pack_mass_kg=21.96))
    ids = {f["id"]: f["severity"] for f in rep["findings"]}
    assert ids["MASS_CELLS_ONLY"] == "fail" and rep["status"] == "REJECTED"
    rep = check_design(DesignContext(cell=c, series=15, parallel=13, mission="stationary_ess",
                                     cell_mass_kg=17.16, pack_mass_kg=21.96))
    assert "MASS_CELLS_ONLY" not in {f["id"] for f in rep["findings"]}


def test_every_finding_has_basis_and_ais156_marked_advisory():
    rep = check_design(DesignContext(cell=get_cell("INR21700-50E"), series=13, parallel=9))
    assert all(f["basis"] in {"datasheet", "project_rule", "ais156_advisory", "physics"} for f in rep["findings"])
    assert any(f["severity"] == "not_verifiable" for f in rep["findings"])
    assert "not a compliance claim" in rep["disclaimer"]


def test_charge_above_standard_warns():
    rep = check_design(DesignContext(cell=get_cell("INR21700-50E"), series=13, parallel=9, chg_current_a=44.1))
    assert next(f for f in rep["findings"] if f["id"] == "CHARGE_CURRENT")["severity"] == "warn"


# ---------------------------------------------------------------- Round 1 reproduction
@pytest.mark.parametrize("key", list(ROUND1_DESIGNS))
def test_round1_poster_numbers_reproduce(key):
    d = ROUND1_DESIGNS[key]
    r = round1_steady_formula(d["cell"], d["S"], d["P"], COOLING_PRESETS[d["cooling"]].rth_k_per_w)
    assert r["t_peak_c"] == pytest.approx(ROUND1_DECK_VALUES[key]["t_peak_c"], abs=0.05)


def test_evaluate_design_end_to_end():
    r = evaluate_design("INR21700-50E", 13, 9, cooling="passive", ambient_c=35.0)
    assert r["discharge"]["stop_reason"] in ("V_MIN_CUTOFF", "SOC_EMPTY", "T_MAX_DISCHARGE")
    assert r["charge"]["stop_reason"] in ("CV_TAPER_COMPLETE", "T_MAX_CHARGE")
    assert r["checks"]["status"] in ("PASS", "PASS_WITH_WARNINGS", "REJECTED")
    b = evaluate_design("IFR26650-33A", 15, 13, cooling="passive", ambient_c=35.0)
    assert b["checks"]["status"] == "REJECTED"  # mass


# ---------------------------------------------------------------- API
client = TestClient(app)


def test_api_health_and_cells():
    assert client.get("/health").json()["status"] == "ok"
    cells = client.get("/cells").json()
    assert {c["key"] for c in cells} >= {"INR21700-50E", "IFR26650-33A"}
    p = next(c for c in cells if c["key"] == "INR21700-50E")["params"]
    assert p["v_nom"]["kind"] == "datasheet" and p["r0_mohm"]["kind"] == "assumed"


def test_api_pack_size():
    r = client.post("/pack/size", json={"cell": "INR21700-50E", "series": 13, "parallel": 9})
    assert r.status_code == 200
    assert r.json()["energy_nom_wh"]["value"] == pytest.approx(2081.079, abs=1e-3)
    assert client.post("/pack/size", json={"cell": "NOPE"}).status_code == 404
    assert client.post("/pack/size", json={"series": 0}).status_code == 422


def test_api_simulate_stop_reason():
    body = {"pack": {"cell": "INR21700-50E", "series": 13, "parallel": 9},
            "segments": [{"duration_s": 600, "current_a": 154.35}]}
    r = client.post("/simulate", json=body).json()
    assert r["stop_reason"] == "OVERCURRENT_DISCHARGE"
    body["segments"] = [{"duration_s": 1200, "current_a": 44.1}, {"duration_s": 600, "current_a": 0}]
    r = client.post("/simulate", json=body).json()
    assert r["stop_reason"] == "COMPLETED" and len(r["series"]["t_s"]) > 10


def test_api_ageing_check_evaluate_round1():
    assert client.post("/ageing", json={"cell": "IFR26650-33A", "cell_temp_c": 45}).json()["efc_to_eol"] > 0
    chk = client.post("/bms/check", json={"pack": {"series": 10}, "sensor_count": 2}).json()
    assert chk["status"] == "REJECTED"
    ev = client.post("/evaluate", json={"cell": "INR21700-50E", "series": 13, "parallel": 9,
                                        "cooling": "forced_air"}).json()
    assert any(f["id"] == "AIS156_IPX7_COOLING" and f["severity"] == "fail" for f in ev["checks"]["findings"])
    r1 = client.get("/designs/round1").json()
    assert r1["baseline"]["recomputed"]["t_peak_c"] == pytest.approx(59.6, abs=0.05)
    assert client.get("/ais156/evidence-map").json()["advisory"] is True
