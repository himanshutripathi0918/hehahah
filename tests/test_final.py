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
