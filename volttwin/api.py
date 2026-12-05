"""Minimal FastAPI interface for the Round 2 demo.

Run:  uvicorn volttwin.api:app --reload
Docs: http://127.0.0.1:8000/docs
"""
from __future__ import annotations

from typing import Dict, List, Literal, Optional

import pathlib

from fastapi import FastAPI, HTTPException
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import __version__
from .ageing import scenario_ageing
from .bms_rules import AIS156_EVIDENCE_MAP, DesignContext, check_design
from .cells import CELLS
from .compare import (COOLING_MASS_KG, COST_DEFAULTS, DEFAULT_WEIGHTS, DESIGNS, compare, heat_benchmark,
                      make_cell, reconcile, run_mission)
from .layout import evaluate_layout
from .presets import PRESETS
from .designs import ROUND1_DECK_VALUES, ROUND1_DESIGNS, evaluate_design, round1_steady_formula
from .ecm_thermal import COOLING_PRESETS, Segment, ThermalConfig, simulate
from .pack_sizing import DOD, PackDesign, size_pack

app = FastAPI(title="VoltTwin engineering core", version=__version__,
              description="Sizing, 1RC electro-thermal simulation, scenario ageing and advisory BMS checks "
                          "for 48 V-class ~2 kWh modules. Sign convention: current > 0 = discharge.")


class PackIn(BaseModel):
    cell: str = "INR21700-50E"
    series: int = Field(13, ge=1, le=40)
    parallel: int = Field(9, ge=1, le=40)
    cell_gap_mm: float = Field(2.0, ge=0)
    layout: Literal["inline", "staggered"] = "staggered"
    bop_mass_fraction: float = Field(0.28, ge=0, le=2)
    dod: float = Field(DOD, gt=0, le=1)
    cell_overrides: Optional[Dict[str, float]] = None


class SegmentIn(BaseModel):
    duration_s: float = Field(..., gt=0, le=200000)
    current_a: float = Field(..., description="Pack current, + discharge / - charge")
    cv_hold: bool = False
    cv_cutoff_a: Optional[float] = None


class SimIn(BaseModel):
    pack: PackIn = PackIn()
    segments: List[SegmentIn]
    ambient_c: float = 25.0
    t0_c: Optional[float] = None
    soc0: float = Field(1.0, ge=0, le=1)
    cooling: str = "passive"
    h_override: Optional[float] = Field(None, ge=0)
    include_radiation: bool = False
    r_temp_model: Literal["constant", "linear_arrhenius"] = "linear_arrhenius"
    enforce_limits: bool = True
    dt: float = Field(1.0, gt=0, le=30)
    max_points: int = Field(600, ge=10, le=5000)


class AgeIn(BaseModel):
    cell: str = "IFR26650-33A"
    cell_temp_c: float = 25.0
    c_rate: float = Field(0.5, gt=0)
    dod: float = Field(DOD, gt=0, le=1)
    cycles_per_day: float = Field(1.0, ge=0)
    eol_loss_pct: float = Field(20.0, gt=0, lt=100)
    usable_energy_wh: Optional[float] = None
    pack_cost_inr: Optional[float] = None


class CheckIn(BaseModel):
    pack: PackIn = PackIn()
    mission: Literal["e2w", "stationary_ess"] = "e2w"
    cooling_open_air: bool = False
    sensor_count: int = Field(4, ge=0)
    dis_current_a: float = Field(0.0, ge=0)
    chg_current_a: float = Field(0.0, ge=0)
    ambient_c: float = 25.0
    charge_start_temp_c: Optional[float] = None
    mass_limit_kg: Optional[float] = 15.0
    sim_peak_temp_c: Optional[float] = None
    active_parallel_protection: bool = False


class EvalIn(BaseModel):
    cell: str = "INR21700-50E"
    series: int = Field(13, ge=1, le=40)
    parallel: int = Field(9, ge=1, le=40)
    mission: Literal["e2w", "stationary_ess"] = "e2w"
    cooling: str = "passive"
    h_override: Optional[float] = None
    ambient_c: float = 35.0
    discharge_c_rate: float = Field(1.0, gt=0, le=10)
    charge_c_rate: float = Field(0.5, gt=0, le=5)
    sensor_count: int = 4
    cell_gap_mm: float = 2.0
    dod: float = Field(DOD, gt=0, le=1)
    cycles_per_day: float = 1.0
    mass_limit_kg: Optional[float] = 15.0
    pack_cost_inr: Optional[float] = None
    cell_overrides: Optional[Dict[str, float]] = None


def _cell(key: str, overrides=None):
    try:
        return make_cell(key, overrides)
    except KeyError as e:
        raise HTTPException(404, str(e))


@app.get("/health")
def health():
    return {"status": "ok", "version": __version__}


@app.get("/cells")
def cells():
    return [c.as_dict() for c in CELLS.values()]


@app.get("/cooling-presets")
def cooling_presets():
    return {k: vars(v) for k, v in COOLING_PRESETS.items()}


@app.post("/pack/size")
def pack_size(body: PackIn):
    c = _cell(body.cell, body.cell_overrides)
    try:
        d = PackDesign(c, body.series, body.parallel, cell_gap_mm=body.cell_gap_mm, layout=body.layout,
                       bop_mass_fraction=body.bop_mass_fraction, dod=body.dod)
    except ValueError as e:
        raise HTTPException(422, str(e))
    return size_pack(d)


@app.post("/simulate")
def sim(body: SimIn):
    c = _cell(body.pack.cell, body.pack.cell_overrides)
    if body.cooling not in COOLING_PRESETS:
        raise HTTPException(422, f"cooling must be one of {sorted(COOLING_PRESETS)}")
    base = COOLING_PRESETS[body.cooling]
    th = ThermalConfig(base.mode, body.h_override if body.h_override is not None else base.h_w_m2k,
                       base.rth_k_per_w, body.include_radiation, base.open_air_cooling, base.label)
    segs = [Segment(s.duration_s, s.current_a, s.cv_hold, s.cv_cutoff_a) for s in body.segments]
    r = simulate(c, body.pack.series, body.pack.parallel, segs, ambient_c=body.ambient_c, t0_c=body.t0_c,
                 soc0=body.soc0, thermal=th, dt=body.dt, r_temp_model=body.r_temp_model,
                 enforce_limits=body.enforce_limits, max_points=body.max_points)
    return r.as_dict()


@app.post("/ageing")
def age(body: AgeIn):
    c = _cell(body.cell)
    return scenario_ageing(c, cell_temp_c=body.cell_temp_c, c_rate=body.c_rate, dod=body.dod,
                           cycles_per_day=body.cycles_per_day, eol_loss_pct=body.eol_loss_pct,
                           usable_energy_wh=body.usable_energy_wh, pack_cost_inr=body.pack_cost_inr)


@app.post("/bms/check")
def bms_check(body: CheckIn):
    c = _cell(body.pack.cell, body.pack.cell_overrides)
    d = PackDesign(c, body.pack.series, body.pack.parallel, cell_gap_mm=body.pack.cell_gap_mm,
                   bop_mass_fraction=body.pack.bop_mass_fraction, dod=body.pack.dod)
    s = size_pack(d)
    ctx = DesignContext(cell=c, series=body.pack.series, parallel=body.pack.parallel, mission=body.mission,
                        cooling_open_air=body.cooling_open_air, sensor_count=body.sensor_count,
                        cell_gap_mm=body.pack.cell_gap_mm, dis_current_a=body.dis_current_a,
                        chg_current_a=body.chg_current_a, ambient_c=body.ambient_c,
                        charge_start_temp_c=body.charge_start_temp_c,
                        pack_mass_kg=s["mass_pack_kg"]["value"], cell_mass_kg=s["mass_cells_kg"]["value"],
                        mass_limit_kg=body.mass_limit_kg, sim_peak_temp_c=body.sim_peak_temp_c,
                        active_parallel_protection=body.active_parallel_protection)
    return check_design(ctx)


@app.get("/ais156/evidence-map")
def ais156_map():
    return {"advisory": True, "items": AIS156_EVIDENCE_MAP}


@app.post("/evaluate")
def evaluate(body: EvalIn):
    if body.cooling not in COOLING_PRESETS:
        raise HTTPException(422, f"cooling must be one of {sorted(COOLING_PRESETS)}")
    _cell(body.cell)
    args = body.model_dump()
    return evaluate_design(args.pop("cell"), args.pop("series"), args.pop("parallel"), **args)


@app.get("/designs/round1")
def round1():
    out = {}
    for k, d in ROUND1_DESIGNS.items():
        rth = COOLING_PRESETS[d["cooling"]].rth_k_per_w
        out[k] = {"label": d["label"], "deck": ROUND1_DECK_VALUES[k],
                  "recomputed": round1_steady_formula(d["cell"], d["S"], d["P"], rth)}
    return out


# ----------------------------------------------------------------------------- Stage 2
class Thermistor(BaseModel):
    i: int
    j: int
    role: str = "user placed"


class MissionIn(BaseModel):
    cell: str = "INR21700-50E"
    series: int = Field(13, ge=1, le=40)
    parallel: int = Field(9, ge=1, le=40)
    preset: Literal["e2w_discharge", "solar_storage"] = "e2w_discharge"
    cooling: str = "passive"
    ambient_c: Optional[float] = Field(None, ge=-40, le=70)
    gap_mm: float = Field(2.0, ge=0, le=20)
    layout: Literal["inline", "staggered"] = "staggered"
    thermistors: Optional[List[Thermistor]] = None
    cell_overrides: Optional[Dict[str, float]] = None
    h_override: Optional[float] = Field(None, ge=0, le=500)
    mass_limit_kg: Optional[float] = 15.0
    cost: Optional[dict] = None
    active_parallel_protection: bool = False


class CompareIn(BaseModel):
    preset: Literal["e2w_discharge", "solar_storage"] = "e2w_discharge"
    design_keys: Optional[List[str]] = None
    custom: Optional[List[dict]] = None
    cost: Optional[dict] = None
    weights: Optional[Dict[str, float]] = None
    ambient_c: Optional[float] = None
    active_parallel_protection: bool = False


class LayoutIn(BaseModel):
    cell: str = "INR21700-50E"
    series: int = Field(13, ge=1, le=40)
    parallel: int = Field(9, ge=1, le=40)
    gap_mm: float = Field(2.0, ge=0, le=20)
    layout: Literal["inline", "staggered"] = "staggered"
    thermistors: Optional[List[Thermistor]] = None
    cooling: str = "passive"
    ambient_c: float = 35.0
    q_cell_w: float = Field(0.5, ge=0, le=20)
    t_peak_0d_c: Optional[float] = None


def _run(fn, *a, **k):
    try:
        return fn(*a, **k)
    except KeyError as e:
        raise HTTPException(422, str(e).strip('"'))
    except ValueError as e:
        raise HTTPException(422, str(e))


@app.get("/presets")
def presets():
    return {k: {kk: vv for kk, vv in v.items() if kk != "builder"} for k, v in PRESETS.items()}


@app.get("/designs")
def designs():
    from .designs import RECOMMENDED
    return {"designs": DESIGNS, "recommended": RECOMMENDED, "cost_defaults": COST_DEFAULTS, "weights": DEFAULT_WEIGHTS,
            "cooling_mass_kg": COOLING_MASS_KG}


@app.post("/mission/run")
def mission_run(body: MissionIn):
    _cell(body.cell)
    args = body.model_dump()
    if args["thermistors"] is not None:
        args["thermistors"] = [dict(t) for t in args["thermistors"]]
    return _run(run_mission, args.pop("cell"), args.pop("series"), args.pop("parallel"), args.pop("preset"),
                gap_mm=args.pop("gap_mm"), **args)


@app.post("/compare")
def compare_designs(body: CompareIn):
    return _run(compare, body.preset, body.design_keys, body.custom, body.cost, body.ambient_c, body.weights,
                body.active_parallel_protection)


@app.post("/layout")
def layout(body: LayoutIn):
    c = _cell(body.cell)
    if body.cooling not in COOLING_PRESETS:
        raise HTTPException(422, f"cooling must be one of {sorted(COOLING_PRESETS)}")
    th = COOLING_PRESETS[body.cooling]
    return evaluate_layout(c, body.series, body.parallel, gap_mm=body.gap_mm, layout=body.layout,
                           thermistors=[t.model_dump() for t in body.thermistors] if body.thermistors is not None else None,
                           open_air=th.open_air_cooling, q_cell_w=body.q_cell_w, h_w_m2k=th.h_w_m2k,
                           ambient_c=body.ambient_c, t_peak_0d_c=body.t_peak_0d_c)


@app.get("/reconcile")
def reconcile_sources():
    return reconcile()


@app.get("/benchmark/heat")
def benchmark_heat(dcir_mohm: float = 31.0):
    return heat_benchmark(dcir_mohm)


_SENS_CACHE: dict = {}


@app.get("/sensitivity/e2w")
def sensitivity_e2w(ambient_c: Optional[float] = None):
    """Option C robustness grid (DCIR x h_eff x dU/dT) at one ambient, or all ambients if omitted."""
    from .sensitivity import e2w_option_c
    key = ("e2w", ambient_c)
    if key not in _SENS_CACHE:
        _SENS_CACHE[key] = _run(e2w_option_c, [ambient_c] if ambient_c is not None else None)
    return _SENS_CACHE[key]


@app.get("/sensitivity/solar")
def sensitivity_solar():
    from .sensitivity import solar_ranking
    if "solar" not in _SENS_CACHE:
        _SENS_CACHE["solar"] = _run(solar_ranking)
    return _SENS_CACHE["solar"]


@app.get("/requirements")
def requirements_map():
    from .requirements import REQUIREMENTS, ROUND1_PROMISES
    return {"case_brief": REQUIREMENTS, "round1_promises": ROUND1_PROMISES}


# ----------------------------------------------------------------------------- Demo Lab
class DemoIn(BaseModel):
    case_id: str = "featured"
    design_ids: Optional[List[str]] = None
    ambient_c: Optional[float] = Field(None, ge=-20, le=60)
    dcir_mohm: Optional[float] = Field(None, ge=5, le=200)
    stream: bool = False


@app.get("/cases")
def demo_cases():
    from .cases import list_cases
    return list_cases()


@app.get("/cost-assumptions")
def cost_assumptions():
    from .demo import bom_config
    return bom_config()


@app.post("/demo/run")
def demo_run(body: DemoIn):
    """Run a Demo Lab case: the designs run in parallel via run_mission. stream=true returns NDJSON progress lines."""
    from .demo import _prepare, run_case, run_case_stream
    if body.stream:
        _run(_prepare, body.case_id, body.design_ids, body.ambient_c, body.dcir_mohm)  # validate before streaming
        from fastapi.responses import StreamingResponse
        return StreamingResponse(run_case_stream(body.case_id, body.design_ids, body.ambient_c, body.dcir_mohm),
                                 media_type="application/x-ndjson")
    return _run(run_case, body.case_id, body.design_ids, body.ambient_c, body.dcir_mohm)


UI_DIR = pathlib.Path(__file__).resolve().parent.parent / "ui"


@app.get("/", include_in_schema=False)
def root():
    return RedirectResponse("/ui/")


if UI_DIR.exists():
    app.mount("/ui", StaticFiles(directory=str(UI_DIR), html=True), name="ui")
