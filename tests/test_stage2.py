"""Stage 2: mission presets, BMS segment behaviour, layout, comparison, reconciliation, API, browser E2E."""
import os
import shutil
import socket
import subprocess
import sys
import time
import pathlib

import pytest
from fastapi.testclient import TestClient

from volttwin.api import app
from volttwin.cells import get_cell
from volttwin.compare import compare, heat_benchmark, reconcile, run_mission
from volttwin.ecm_thermal import Segment, StopReason, ThermalConfig, simulate
from volttwin.layout import default_thermistors, evaluate_layout, neighbours

client = TestClient(app)
ROOT = pathlib.Path(__file__).resolve().parents[1]


# ---------------------------------------------------------------- segment BMS behaviour
def test_rest_segment_curtails_charge_and_continues():
    c = get_cell("IFR26650-33A")
    segs = [Segment(4 * 3600, -0.5 * 42.9, cv_hold=True, on_limit="rest"), Segment(3600, 0.1 * 42.9, on_limit="rest")]
    r = simulate(c, 15, 13, segs, soc0=0.5, dt=5)
    assert r.stop_reason == StopReason.COMPLETED and r.stop_time_s == pytest.approx(5 * 3600)
    assert any(e["event"] == "CV_TAPER_COMPLETE" for e in r.events)
    assert r.summary["v_cell_max_v"] <= 3.65 + 1e-9


def test_rest_segment_sheds_load_at_v_min():
    c = get_cell("IFR26650-33A")
    r = simulate(c, 15, 13, [Segment(6 * 3600, 0.3 * 42.9, on_limit="rest")], soc0=0.3, dt=5)
    assert r.stop_reason == StopReason.COMPLETED
    assert any(e["event"] in ("V_MIN_CUTOFF", "SOC_EMPTY") for e in r.events)
    assert r.summary["v_cell_min_v"] >= 2.0


def test_hot_regen_is_blocked_not_a_trip():
    c = get_cell("INR21700-50E")
    segs = [Segment(60, -0.25 * 44.1, on_limit="rest"), Segment(60, 0.5 * 44.1)]
    r = simulate(c, 13, 9, segs, soc0=0.5, ambient_c=46.0, t0_c=46.0)
    assert r.stop_reason == StopReason.COMPLETED
    assert r.events[0]["event"] == "CHARGE_BLOCKED_TEMPERATURE"
    assert r.summary["ah_charged"] == 0.0


def test_safety_limits_still_stop_rest_segments():
    c = get_cell("INR21700-50E")
    r = simulate(c, 13, 9, [Segment(600, 3.5 * 44.1, on_limit="rest")])
    assert r.stop_reason == StopReason.OVERCURRENT_DISCHARGE


# ---------------------------------------------------------------- mission presets
def test_e2w_preset_end_to_end():
    r = run_mission("INR21700-50E", 13, 9, "e2w_discharge", cooling="passive")
    assert r["sim"]["stop_reason"] in ("V_MIN_CUTOFF", "SOC_EMPTY", "DOD_LIMIT")
    i = r["sim"]["series"]["i_pack_a"]
    assert max(i) == pytest.approx(1.6 * 44.1) and min(i) == pytest.approx(-0.25 * 44.1)
    assert r["kpi"]["delivered_wh"] == pytest.approx(r["sim"]["summary"]["energy_terminal_wh"])
    assert 1800 < r["kpi"]["delivered_wh"] < 2150
    assert r["checks"]["status"] != "REJECTED"
    assert len(r["layout"]["thermistors"]) == 4


def test_solar_preset_end_to_end():
    r = run_mission("IFR26650-33A", 15, 13, "solar_storage", cooling="passive")
    s = r["sim"]
    assert s["stop_reason"] == "COMPLETED" and s["stop_time_s"] == pytest.approx(86400)
    assert max(s["series"]["soc"]) > 0.9 and s["series"]["soc"][0] == pytest.approx(0.2)
    assert r["kpi"]["unserved_ah"] == 0 and r["kpi"]["curtailed_intervals"] > 0
    assert r["checks"]["status"] == "PASS"
    assert "MASS_CELLS_ONLY" not in {f["id"] for f in r["checks"]["findings"]}  # no mass limit for stationary


def test_open_air_e2w_rejected_but_fine_for_stationary():
    a = run_mission("INR21700-50E", 13, 9, "e2w_discharge", cooling="forced_air")
    assert "AIS156_IPX7_COOLING" in [f["id"] for f in a["checks"]["findings"] if f["severity"] == "fail"]
    b = run_mission("INR21700-50E", 13, 9, "solar_storage", cooling="forced_air")
    assert b["checks"]["status"] != "REJECTED"
    assert b["kpi"]["fan_energy_wh"] == pytest.approx(6.0 * 24)


def test_dcir_override_flows_into_sizing_and_sim():
    r25 = run_mission("INR21700-50E", 13, 9, "e2w_discharge")
    r31 = run_mission("INR21700-50E", 13, 9, "e2w_discharge", cell_overrides={"dcir_mohm": 31.0})
    assert r31["sizing"]["joule_heat_1c_w"]["value"] == pytest.approx(87.08427)
    assert r31["sim"]["summary"]["heat_ohmic_j"] > r25["sim"]["summary"]["heat_ohmic_j"]


# ---------------------------------------------------------------- layout
def test_neighbour_counts():
    assert len(neighbours(3, 3, "inline")) == 12
    pairs = neighbours(13, 9, "staggered")
    deg = [0] * 117
    for a, b in pairs:
        deg[a] += 1; deg[b] += 1
    assert max(deg) == 6


def test_layout_spread_and_sensor_rules():
    c = get_cell("INR21700-50E")
    lay = evaluate_layout(c, 13, 9, q_cell_w=0.6, h_w_m2k=8.0, ambient_c=35.0)
    centre = next(x for x in lay["cells"] if x["i"] == 6 and x["j"] == 4)
    corner = next(x for x in lay["cells"] if x["i"] == 0 and x["j"] == 0)
    assert centre["t_c"] > corner["t_c"] and lay["spread_k"] > 0
    assert lay["sensor_gap_k"] <= 2.0  # recommended placement observes the hot zone
    bad = evaluate_layout(c, 13, 9, thermistors=[{"i": 0, "j": 0}, {"i": 0, "j": 0}, {"i": 99, "j": 0}],
                          q_cell_w=0.6, h_w_m2k=8.0)
    sev = {f["id"]: f["severity"] for f in bad["findings"]}
    assert sev["SENSOR_COUNT"] == "fail" and sev["HOTTEST_CELL_OBSERVED"] == "warn" and sev["SENSOR_INPUT"] == "fail"


def test_layout_mean_matches_0d_anchor():
    c = get_cell("INR21700-50E")
    lay = evaluate_layout(c, 13, 9, q_cell_w=0.6, h_w_m2k=8.0, ambient_c=35.0, t_peak_0d_c=50.0)
    mean = sum(x["t_c"] for x in lay["cells"]) / len(lay["cells"])
    assert mean == pytest.approx(50.0, abs=1e-9)


def test_default_thermistors_unique():
    for S, P in [(13, 9), (15, 13), (2, 2), (1, 1)]:
        t = default_thermistors(S, P, False)
        assert len({(x["i"], x["j"]) for x in t}) == len(t)


# ---------------------------------------------------------------- comparison
def test_compare_e2w_ranks_only_feasible_and_picks_sealed():
    c = compare("e2w_discharge")
    rows = {r["key"]: r for r in c["rows"]}
    assert rows["option_a"]["score"] is None and rows["option_b"]["score"] is None
    assert c["recommendation"]["key"] == "option_c"
    assert rows["option_c"]["mass_pack_kg"] > rows["baseline"]["mass_pack_kg"]  # plate mass counted


def test_compare_solar_picks_lfp():
    assert compare("solar_storage")["recommendation"]["key"] == "option_b"


def test_weights_change_ranking():
    c = compare("e2w_discharge", weights={"wh_per_kg": 1.0, "thermal_margin": 0, "life_years": 0, "cost_per_kwh": 0})
    assert c["recommendation"]["key"] == "baseline"


# ---------------------------------------------------------------- reconciliation and heat benchmark
def test_heat_benchmark_numbers():
    hb = heat_benchmark(31.0)
    heats = [r["heat_w"] for r in hb["rows"]]
    assert heats[0] == pytest.approx(70.22925)
    assert heats[1] == pytest.approx(87.08427)
    assert heats[2] == pytest.approx(90.675)
    assert "87.089" in hb["rounding_note"]
    assert hb["stage1_dcir_equivalent_mohm"]["10 s pulse"] == pytest.approx(17.21, abs=0.01)


def test_reconcile_tables():
    r = reconcile()
    e = {x["cell"]: x["energy_15s13p_wh"] for x in r["lfp_cells"]}
    assert e["IFR26650-33A"] == pytest.approx(2059.2)
    assert e["ANR26650M1-B"] == pytest.approx(1608.75)
    deck_forced = next(x for x in r["cooling"] if x["scenario"] == "Deck forced R_th" and "50E" in x["pack"])
    assert deck_forced["equivalent_h_w_m2k"] == pytest.approx(15.07, abs=0.05)


# ---------------------------------------------------------------- API
def test_api_stage2_endpoints():
    assert set(client.get("/presets").json()) == {"e2w_discharge", "solar_storage"}
    assert "option_c" in client.get("/designs").json()["designs"]
    for preset, cell, S, P in [("e2w_discharge", "INR21700-50E", 13, 9), ("solar_storage", "IFR26650-33A", 15, 13)]:
        r = client.post("/mission/run", json={"preset": preset, "cell": cell, "series": S, "parallel": P})
        assert r.status_code == 200, r.text
        assert r.json()["sim"]["stop_reason"]
    r = client.post("/mission/run", json={"preset": "e2w_discharge", "thermistors": [{"i": 6, "j": 4}, {"i": 0, "j": 0}]})
    assert r.json()["checks"]["status"] == "REJECTED"  # 2 sensors
    assert client.post("/mission/run", json={"cooling": "nope"}).status_code == 422
    assert client.post("/compare", json={"preset": "solar_storage"}).json()["recommendation"]["key"] == "option_b"
    assert client.post("/layout", json={}).status_code == 200
    assert client.get("/benchmark/heat").json()["rows"][1]["heat_w"] == pytest.approx(87.08427)
    assert client.get("/ui/").status_code == 200
    assert client.get("/", follow_redirects=False).status_code in (302, 307)


# ---------------------------------------------------------------- browser end-to-end (both presets)
def _free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


@pytest.fixture(scope="module")
def ui_server():
    """Launch the app once for the browser suites. Skips when node + playwright are not available."""
    if shutil.which("node") is None:
        pytest.skip("node not installed")
    probe = subprocess.run(["node", "-e", "require('playwright')"], capture_output=True)
    if probe.returncode != 0:
        pytest.skip("node playwright not available (set NODE_PATH to the folder that holds playwright)")
    port = _free_port()
    srv = subprocess.Popen([sys.executable, str(ROOT / "launch.py"), "--no-browser", "--port", str(port)],
                           cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        for _ in range(60):
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.2).close(); break
            except OSError:
                time.sleep(0.25)
        yield f"http://127.0.0.1:{port}"
    finally:
        srv.terminate(); srv.wait(timeout=10)


def _node(script, url, timeout):
    shots = os.environ.get("VOLTTWIN_SHOTS")
    res = subprocess.run(["node", str(ROOT / script), url] + ([shots] if shots else []), capture_output=True, text=True, timeout=timeout)
    print(res.stdout)
    assert res.returncode == 0, res.stdout + res.stderr


def test_browser_e2e_both_presets(ui_server):
    _node("tests/e2e/ui_e2e.cjs", ui_server, 240)


def test_browser_acceptance_3d(ui_server):
    """3D playback and design-selection acceptance checks (headline, badges, colours, overlap, determinism)."""
    _node("tests/e2e/acceptance_3d.cjs", ui_server, 600)


def test_browser_demo_lab_final_build(ui_server):
    """Final-build acceptance: Demo Lab Reset/Run for every case, three-pack 3D, 3D features, visuals, presentation, WP0, offline."""
    _node("tests/e2e/demo_lab.cjs", ui_server, 900)
