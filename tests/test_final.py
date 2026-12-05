"""Final build: WP0 regression, Demo Lab backend (cases, /demo/run, BoM cost, decision), derived energy balance."""
import pytest
from fastapi.testclient import TestClient

from volttwin.api import app
from volttwin.compare import compare, run_mission

client = TestClient(app)
APP_ID = "AIS156_ACTIVE_PARALLEL_PROTECTION"


def _sev(run, fid=APP_ID):
    return next(f["severity"] for f in run["checks"]["findings"] if f["id"] == fid)


# ---------------------------------------------------------------- WP0: parallel-protection declaration
def test_parallel_protection_declaration_reaches_every_entry_point():
    """Default is 'not declared' (warn) since the first commit; declaring it must give PASS everywhere."""
    assert _sev(run_mission("INR21700-50E", 13, 9, "e2w_discharge", cooling="sealed_plate")) == "warn"
    r = run_mission("INR21700-50E", 13, 9, "e2w_discharge", cooling="sealed_plate", active_parallel_protection=True)
    assert _sev(r) == "pass" and r["checks"]["status"] == "PASS"
    api = client.post("/mission/run", json={"cooling": "sealed_plate", "active_parallel_protection": True}).json()
    assert _sev(api) == "pass" and api["checks"]["status"] == "PASS"
    # /compare used to drop the declaration (it was never forwarded): every row must honour it now
    cmp = client.post("/compare", json={"preset": "e2w_discharge", "active_parallel_protection": True}).json()
    assert all(APP_ID not in row["warnings"] for row in cmp["rows"])
    assert next(r for r in cmp["rows"] if r["key"] == "option_c")["status"] == "PASS"
    cmp0 = compare("e2w_discharge", ["option_c"])
    assert APP_ID in cmp0["rows"][0]["warnings"]


# ---------------------------------------------------------------- WP1: single source, cases, demo runner
def test_presets_and_designs_are_served_by_the_backend():
    pr = client.get("/presets").json()
    assert pr["e2w_discharge"]["default_design"] == "option_c" and pr["solar_storage"]["default_design"] == "option_b"
    d = client.get("/designs").json()
    assert d["recommended"] == {"e2w": "option_c", "stationary_ess": "option_b"}
    assert d["designs"]["option_c"]["name"] == "Sealed + Al plate" and d["designs"]["option_c"]["tag"] == "C"
    import pathlib
    app_js = (pathlib.Path(__file__).resolve().parents[1] / "ui" / "app.js").read_text(encoding="utf-8")
    assert "PRESET_DEFAULTS" not in app_js and "RECOMMENDED =" not in app_js


def test_case_registry_featured_first_and_data_only(monkeypatch):
    cases = client.get("/cases").json()
    assert cases[0]["id"] == "featured" and cases[0]["featured"]
    f = cases[0]
    assert f["preset"] == "e2w_discharge" and f["params"]["ambient_c"] == 35 and f["params"]["dcir_mohm"] == 25
    assert f["designs"] == ["baseline", "option_a", "option_c"] and f["dod"] == 0.9
    assert {"hot_weather", "dcir_sweep", "bms_protection", "solar_nmc_lfp"} <= {c["id"] for c in cases}
    # a new case is one registry entry: it is listed and runs with no other change
    from volttwin import cases as reg
    monkeypatch.setitem(reg.CASES, "cold_test", {"title": "Cold", "description": "d", "kind": "compare",
                                                 "preset": "e2w_discharge", "params": {"ambient_c": 10.0, "dcir_mohm": None},
                                                 "designs": ["baseline", "option_c"]})
    assert "cold_test" in {c["id"] for c in client.get("/cases").json()}
    r = client.post("/demo/run", json={"case_id": "cold_test"}).json()
    assert [x["key"] for x in r["results"]] == ["baseline", "option_c"] and r["params"]["ambient_c"] == 10.0


def test_demo_run_featured_contents_and_decision():
    r = client.post("/demo/run", json={"case_id": "featured"}).json()
    assert len(r["run_id"]) == 12 and r["timestamp"].endswith("+00:00") and r["compute_ms"] > 0
    keys = [x["key"] for x in r["results"]]
    assert keys == ["baseline", "option_a", "option_c"]
    for x in r["results"]:
        run = x["run"]
        assert run["sim"]["series"]["t_cell_c"] and "events" in run["sim"] and run["checks"]["findings"]
        assert x["mass_kg"] == run["kpi"]["mass_total_kg"]
        assert x["bom"]["total_inr"] == pytest.approx(run["cost"]["pack_cost_inr"])  # BoM = cost used elsewhere
        e = run["energy"]
        assert e["chemical_wh"] == pytest.approx(e["delivered_wh"] + e["electrical_loss_wh"], abs=0.5)
        assert e["heat_generated_wh"] == pytest.approx(e["heat_to_ambient_wh"] + e["heat_stored_wh"])
        # the derived heat-removal series integrates to the engine's own heat-to-ambient total
        t, q = run["sim"]["series"]["t_s"], run["derived"]["q_removed_w"]
        integ = sum(0.5 * (q[i] + q[i - 1]) * (t[i] - t[i - 1]) for i in range(1, len(t))) / 3600
        assert integ == pytest.approx(e["heat_to_ambient_wh"], rel=0.02)
    cls = {x["key"]: x["class"] for x in r["results"]}
    assert cls == {"baseline": "warn", "option_a": "fail", "option_c": "pass"}
    d = r["decision"]
    assert d["recommended"] == "option_c" and d["ranking"] == ["option_c", "baseline", "option_a"]
    assert "Baseline passes with warnings: it exceeds the 45 °C charge limit from 53 min and blocks regen." in d["lines"]
    assert d["lines"][0].startswith("Recommended: Sealed + Al plate (C). It passes every check")
    r2 = client.post("/demo/run", json={"case_id": "featured"}).json()
    assert r2["decision"]["text"] == d["text"] and r2["run_id"] != r["run_id"]  # deterministic text, new run id


def test_demo_inputs_change_numbers_and_decision():
    a = client.post("/demo/run", json={"case_id": "featured"}).json()
    b = client.post("/demo/run", json={"case_id": "featured", "ambient_c": 42}).json()
    assert b["params"]["ambient_c"] == 42
    assert b["results"][2]["peak_c"] > a["results"][2]["peak_c"] + 5
    assert b["decision"]["text"] != a["decision"]["text"]


def test_demo_stream_reports_progress_then_result():
    import json
    with client.stream("POST", "/demo/run", json={"case_id": "featured", "stream": True}) as resp:
        lines = [json.loads(x) for x in resp.iter_lines() if x]
    kinds = [x["type"] for x in lines]
    assert kinds[0] == "plan" and kinds[-1] == "result"
    done = [x["key"] for x in lines if x["type"] == "status" and x["state"] == "done"]
    assert sorted(done) == ["baseline", "option_a", "option_c"]
    assert lines[-1]["decision"]["recommended"] == "option_c"
    assert client.post("/demo/run", json={"case_id": "nope"}).status_code == 422


def test_demo_extra_cases():
    hot = client.post("/demo/run", json={"case_id": "hot_weather"}).json()
    assert all(x["run"]["kpi"]["regen_or_charge_blocked"] > 0 for x in hot["results"])
    sw = client.post("/demo/run", json={"case_id": "dcir_sweep"}).json()
    s = sw["sweep"]["series"]["option_c"]
    assert [p["value"] for p in s] == [25, 30, 35, 40, 45, 50]
    assert all(s[i + 1]["peak_c"] > s[i]["peak_c"] for i in range(len(s) - 1))  # hotter as DCIR rises
    bms = client.post("/demo/run", json={"case_id": "bms_protection"}).json()
    base = next(x for x in bms["results"] if x["key"] == "baseline")
    assert base["run"]["sim"]["stop_reason"] == "T_MAX_DISCHARGE" and base["events"]
    assert any("BMS log, Baseline" in ln for ln in bms["decision"]["lines"])
    sol = client.post("/demo/run", json={"case_id": "solar_nmc_lfp"}).json()
    import json, pathlib
    gen = json.loads((pathlib.Path(__file__).resolve().parents[1] / "docs/generated/engine_numbers.json").read_text())
    lfp = next(x for x in sol["results"] if x["key"] == "option_b")["run"]["ageing"]
    nmc = next(x for x in sol["results"] if x["key"] == "baseline")["run"]["ageing"]
    assert f"{lfp['years_to_eol_cycling_only']:.1f}" == gen["lfp_years"]
    assert f"{nmc['years_to_eol_cycling_only']:.1f}" == gen["nmc_years"]
    assert sol["decision"]["recommended"] == "option_b"


def test_cost_assumptions_are_labelled():
    c = client.get("/cost-assumptions").json()
    assert c["label"] == "₹ (assumed)" and "placeholder" in c["_note"].lower()
