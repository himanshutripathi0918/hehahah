"""Run both mission presets and both comparisons through the engine; write evidence to outputs/."""
import csv
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from volttwin.compare import compare, reconcile, run_mission  # noqa: E402

OUT = ROOT / "outputs"
OUT.mkdir(exist_ok=True)
for preset, cell, S, P in [("e2w_discharge", "INR21700-50E", 13, 9), ("solar_storage", "IFR26650-33A", 15, 13)]:
    r = run_mission(cell, S, P, preset)
    (OUT / f"mission_{preset}.json").write_text(json.dumps(r, indent=1, default=str))
    s = r["sim"]["series"]
    with open(OUT / f"mission_{preset}_timeseries.csv", "w", newline="") as f:
        w = csv.writer(f); w.writerow(s.keys()); w.writerows(zip(*s.values()))
    c = compare(preset)
    (OUT / f"compare_{preset}.json").write_text(json.dumps(c, indent=1, default=str))
    print(f"{preset}: stop={r['sim']['stop_reason']} t={r['sim']['stop_time_s']/3600:.2f} h "
          f"peak={r['sim']['summary']['t_cell_peak_c']:.1f} C status={r['checks']['status']} -> recommend {c['recommendation']['key']}")
    for row in c["rows"]:
        print(f"   {row['key']:9s} {row['status']:18s} fails={row['failed']} score={row['score']}")
(OUT / "reconciliation.json").write_text(json.dumps(reconcile(), indent=1, default=str))
