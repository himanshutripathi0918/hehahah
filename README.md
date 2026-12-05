# VoltTwin prototype (Round 2, final)

Browser twin for 48 V-class, ~2 kWh battery modules, built by Team OceanX for Tata Elxsi Teliport
Season 4, Case Study 2. A Python engineering core (sizing, 1RC electro-thermal simulation, ageing,
advisory BMS checks, robustness studies) runs behind FastAPI, and a dependency-free browser UI calls it.

**Start here:** `docs/judge_demo_script.md` (6-minute demo), `docs/stage3_handoff.md` (verification, offline
use, claims, bench plan), `docs/requirements_evidence.md` (brief → evidence), `demo_fallback/index.html`
(saved screenshots and exports if the laptop fails).

## Run

| OS | Command | Tested |
|---|---|---|
| Linux | `./run_mac_linux.sh` or `python3 launch.py` | yes |
| macOS | `./run_mac_linux.sh` (or `bash run_mac_linux.sh`) or `python3 launch.py` | **no** |
| Windows | `run_windows.bat` or `py launch.py` | **no** |

The browser opens `http://127.0.0.1:8000/ui/`. Options: `--port 8080`, `--host 0.0.0.0`, `--no-browser`.
API docs are at `/docs`. Needs Python ≥ 3.10.

**Internet:** only the first run needs it, to install numpy, FastAPI, pydantic and uvicorn (~26 MB). After that
the app runs fully offline (no CDN). For a low-data setup, download wheels once and install offline:

```bash
python3 -m pip download -r requirements.txt -d wheels
python3 -m pip install --no-index --find-links wheels -r requirements.txt
```

## Demo Lab (tab 6) and new endpoints

Tab **6 · Demo Lab** runs a registered case on several designs in parallel and compares them: three-pack 3D,
synced charts, comparison table, radar, rule-based decision, events timeline, BoM (₹ assumed), screenshot,
WebM clip, JSON/CSV and a one-page PDF. Header buttons: **Guided demo** (60 s) and **Projector** mode.

| Endpoint | Purpose |
|---|---|
| `GET /presets`, `GET /designs` | Presets and designs (single source; `recommended` per mission) |
| `GET /cases` | Demo case registry (`volttwin/cases.py`; a new case is data only) |
| `POST /demo/run` | `{case_id, design_ids?, ambient_c?, dcir_mohm?, stream?}`; `stream=true` gives NDJSON progress |
| `GET /cost-assumptions` | BoM cost values from `volttwin/config/bom_costs.json`, labelled ₹ (assumed) |

## Test

```bash
python3 -m pip install -r requirements-dev.txt
python3 -m pytest                                 # full suite, incl. browser E2E + 3D acceptance if node + playwright exist
python3 scripts/gen_doc_numbers.py                # refresh the engine numbers quoted in docs/ (tests fail if they drift)
node tests/e2e/ui_e2e.cjs http://127.0.0.1:8000   # browser E2E on its own (both missions)
node tests/e2e/acceptance_3d.cjs http://127.0.0.1:8000  # 3D playback acceptance checks
node tests/e2e/demo_lab.cjs http://127.0.0.1:8000       # Demo Lab, 3D features, visuals, presentation (final build)
python3 scripts/run_presets.py                    # both missions + comparisons -> outputs/
python3 scripts/run_sensitivity.py                # robustness studies -> outputs/, docs/sensitivity.md
python3 scripts/run_demo.py                       # Stage 1 evidence -> outputs/
```

The exact output of the final verification run is in `outputs/pytest_output.txt` and `outputs/pytest_report.xml`.

## Layout

| Path | What it does |
|---|---|
| `launch.py`, `run_mac_linux.sh`, `run_windows.bat` | One-command launch |
| `ui/` | `index.html`, `app.js`, `charts.js` (canvas charts), `styles.css`. No CDN, works offline |
| `volttwin/cells.py` | Cell library. Every parameter is tagged `datasheet`, `vendor`, `assumed` or `derived`, with a source |
| `volttwin/pack_sizing.py` | S/P sizing, mass, inline/staggered geometry, busbar |
| `volttwin/ecm_thermal.py` | 1RC ECM + lumped thermal. Limits, named stop reasons, BMS segment behaviour (load shed, curtail, regen block) |
| `volttwin/presets.py` | Two-wheeler drive cycle and solar day profiles (synthetic, assumed) |
| `volttwin/layout.py` | Cell coordinates, thermistor placement and checks, 2D heat-spread screen |
| `volttwin/compare.py` | Mission runs incl. 0.5C/1C charge tests, design catalogue (Baseline, A, B, C), cost placeholders, ranking of feasible designs, reconciliation |
| `volttwin/sensitivity.py` | Robustness: Option C over DCIR/cooling/ambient/entropic heat; solar ranking over ageing and price |
| `volttwin/requirements.py` | Requirement-to-evidence map (also `GET /requirements` and the Brief & evidence tab) |
| `volttwin/ageing.py`, `volttwin/bms_rules.py` | Wang 2011 LFP and illustrative NMC ageing; advisory checks and the AIS-156 evidence map |
| `volttwin/api.py` | REST API, which also serves the UI |
| `tests/` | pytest suite and `e2e/ui_e2e.cjs` (Playwright, both missions) |
| `docs/` | Stage 3 handoff, demo script, requirement map, sensitivity, Stage 2 reconciliation (70.23 vs 87.09 W), findings, hand calc, assumptions |
| `outputs/` | Generated evidence, exact test output, screenshots and exports |
| `demo_fallback/` | Offline page with screenshots and exports |

## Conventions

- I > 0 is discharge. Terminal energy is positive when delivered to the load.
- Every run ends with one stop reason: `COMPLETED, V_MIN_CUTOFF, V_MAX_CUTOFF, CV_TAPER_COMPLETE,
  SOC_EMPTY, SOC_FULL, OVERCURRENT_*, T_MAX_*, T_MIN_*`. In segments marked `on_limit="rest"`, energy
  limits and charge-temperature limits make the BMS disconnect that segment, log an event, and let
  the run continue. Current and discharge-temperature limits always stop the run.
- AIS-156 and IPX7 are advisory evidence, not compliance claims. Costs are placeholders. Mission profiles are
  synthetic. ECM and thermal parameters are assumed until bench data exists (`docs/stage3_handoff.md` §9).
