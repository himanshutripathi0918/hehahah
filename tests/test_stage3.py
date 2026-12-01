"""Stage 3: charge-time findings, requirement map, robustness (sensitivity) studies and their API."""
from fastapi.testclient import TestClient

from volttwin.api import app
from volttwin.compare import run_mission, compare
from volttwin.requirements import REQUIREMENTS, ROUND1_PROMISES
from volttwin.sensitivity import e2w_option_c, solar_ranking

client = TestClient(app)


def test_charge_tests_reported_for_both_missions():
    for preset in ("e2w_discharge", "solar_storage"):
        cmp = compare(preset)
        for row in cmp["rows"]:
            assert row["charge_time_std_min"] is not None and 60 < row["charge_time_std_min"] < 200
            assert row["charge_time_fast_min"] is not None and row["charge_time_fast_min"] < row["charge_time_std_min"]


def test_charge_finding_fails_when_standard_charge_overheats():
    # sealed pack in 45 C air with no entropic cooling: 0.5C charge must hit the 45 C charge limit
    r = run_mission("INR21700-50E", 13, 9, "e2w_discharge", cooling="sealed_plate", h_override=18.64,
                    ambient_c=45.0, cell_overrides={"dudt_scale": 0.0}, max_points=50)
    ids = {f["id"]: f["severity"] for f in r["checks"]["findings"]}
    assert ids.get("CHARGE_STANDARD_0P5C") == "fail"
    assert r["checks"]["status"] == "REJECTED"


def test_dudt_scale_zero_removes_entropic_heat():
    a = run_mission("INR21700-50E", 13, 9, "e2w_discharge", cooling="sealed_plate", ambient_c=35.0,
                    cell_overrides={"dudt_scale": 1.0}, max_points=50)
    b = run_mission("INR21700-50E", 13, 9, "e2w_discharge", cooling="sealed_plate", ambient_c=35.0,
                    cell_overrides={"dudt_scale": 0.0}, max_points=50)
    assert a["sim"]["summary"]["t_cell_peak_c"] != b["sim"]["summary"]["t_cell_peak_c"]


def test_e2w_sensitivity_small_grid_nominal_is_feasible():
    out = e2w_option_c([35.0], [25.0], [20.0], [1.0])
    assert out["n_cases"] == 1 and out["n_feasible"] == 1
    assert out["rows"][0]["preferred_vs_baseline"] == "option_c"
    assert "Option C feasible in 1 of 1" in out["summary"]


def test_e2w_sensitivity_detects_hot_ambient_limit():
    out = e2w_option_c([45.0], [25.0], [20.0], [0.0])
    assert out["n_feasible"] == 0
    assert out["infeasible_cases"][0]["failed"] == ["CHARGE_STANDARD_0P5C"]


def test_solar_ranking_nominal_winner_and_reversal_driver():
    out = solar_ranking([30.0])
    assert out["nominal_winner"] == "option_b"
    m = {(x["nmc_life_x"], x["lfp_life_x"]): x for x in out["reversal_matrix"]}
    # no reversal while the NMC life model is at or below its illustrative value
    for (nx, lx), cell in m.items():
        if nx <= 1.0:
            assert cell["lfp_wins"] == cell["cases"]
    # NMC lasting 4x longer than modelled with pessimistic LFP flips the ranking
    assert m[(4.0, 0.5)]["lfp_wins"] == 0


def test_requirements_map_complete_and_served():
    ids = [r["id"] for r in REQUIREMENTS]
    assert ids == ["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8", "G1", "G2", "G3", "G4", "G5"]
    assert all(r["status"] in ("met", "partial", "gap") for r in REQUIREMENTS + ROUND1_PROMISES)
    js = client.get("/requirements").json()
    assert len(js["case_brief"]) == 13 and len(js["round1_promises"]) == len(ROUND1_PROMISES)


def test_sensitivity_endpoints():
    e = client.get("/sensitivity/e2w", params={"ambient_c": 35.0}).json()
    assert e["n_cases"] == 32 and e["n_feasible"] == 32
    s = client.get("/sensitivity/solar").json()
    assert s["nominal_winner"] == "option_b" and s["n_cases"] == 288
