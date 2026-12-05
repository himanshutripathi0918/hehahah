"""Demo Lab runner: runs a registered case's designs in parallel, adds a BoM cost and a deterministic,
rule-based engineering decision. Every number comes from run_mission; nothing here changes the physics."""
from __future__ import annotations

import json
import pathlib
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from typing import Dict, Iterator, List, Optional

from .cases import CASES, public_case
from .compare import run_mission
from .designs import DESIGNS

BOM_PATH = pathlib.Path(__file__).resolve().parent / "config" / "bom_costs.json"
DECLARATION_ONLY = {"AIS156_ACTIVE_PARALLEL_PROTECTION"}  # advisory about a design declaration, same for every design
CLASS_RANK = {"pass": 0, "warn": 1, "fail": 2}
CLASS_TEXT = {"pass": "passes", "warn": "passes with warnings", "fail": "fails"}


def bom_config() -> dict:
    return json.loads(BOM_PATH.read_text(encoding="utf-8"))


def bom(design: dict, n_cells: int, cfg: Optional[dict] = None) -> dict:
    cfg = cfg or bom_config()
    cool = cfg["cooling_hardware_inr"].get(design["cooling"], {"item": design["cooling"], "inr": 0})
    cell_unit = cfg["cell_inr"].get(design["cell"], 300)
    items = [
        {"item": f"Cells ({n_cells} × {design['cell']})", "unit_inr": cell_unit, "qty": n_cells, "inr": cell_unit * n_cells},
        {"item": "BMS", "unit_inr": cfg["bms_inr"], "qty": 1, "inr": cfg["bms_inr"]},
        {"item": "Enclosure", "unit_inr": cfg["enclosure_inr"], "qty": 1, "inr": cfg["enclosure_inr"]},
        {"item": f"Cooling: {cool['item']}", "unit_inr": cool["inr"], "qty": 1, "inr": cool["inr"]},
    ]
    return {"items": items, "total_inr": sum(i["inr"] for i in items), "label": cfg["label"], "kind": "assumed"}


def _effective_params(case: dict, ambient_c: Optional[float], dcir_mohm: Optional[float]) -> dict:
    p = dict(case["params"])
    if ambient_c is not None:
        p["ambient_c"] = float(ambient_c)
    if dcir_mohm is not None:
        p["dcir_mohm"] = float(dcir_mohm)
    return p


def _jobs(case: dict, design_ids: List[str], params: dict) -> List[dict]:
    jobs = []
    values = case["sweep"]["values"] if case["kind"] == "sweep" else [None]
    for d in design_ids:
        for v in values:
            p = dict(params)
            if v is not None:
                p[case["sweep"]["param"]] = v
            key = d if v is None else f"{d}@{v:g}"
            jobs.append({"key": key, "design": d, "sweep_value": v, "params": p})
    return jobs


def _run_job(case: dict, job: dict) -> dict:
    d, p = DESIGNS[job["design"]], job["params"]
    ov = {"dcir_mohm": p["dcir_mohm"]} if p.get("dcir_mohm") is not None else None
    r = run_mission(d["cell"], d["series"], d["parallel"], case["preset"], cooling=d["cooling"],
                    ambient_c=p.get("ambient_c"), cell_overrides=ov, max_points=800,
                    active_parallel_protection=bool(p.get("active_parallel_protection")))
    return _summarise(job, d, r)


def _event_groups(events: List[dict]) -> List[dict]:
    out: Dict[str, dict] = {}
    for e in events:
        g = out.setdefault(e["event"], {"event": e["event"], "count": 0, "first_min": e["t_s"] / 60.0, "times_min": []})
        g["count"] += 1
        g["last_min"] = e["t_s"] / 60.0
        g["times_min"].append(e["t_s"] / 60.0)
    return list(out.values())


def _summarise(job: dict, d: dict, r: dict) -> dict:
    tchg = r["derived"]["t_charge_max_c"]
    findings = r["checks"]["findings"]
    fails = [f for f in findings if f["severity"] == "fail"]
    warns = [f for f in findings if f["severity"] == "warn" and f["id"] not in DECLARATION_ONLY]
    blocked = r["kpi"]["regen_or_charge_blocked"]
    above = r["derived"]["minutes_above_charge_limit"]
    cls = "fail" if r["checks"]["status"] == "REJECTED" else ("warn" if warns or blocked or above > 0 else "pass")
    peak = r["sim"]["summary"]["t_cell_peak_c"]
    first = r["derived"]["first_above_charge_limit_s"]
    label = "Baseline" if d["tag"] == "Baseline" else f"{d['name']} ({d['tag']})"
    if r["preset"]["mission"] != "e2w" and d["tag"] == "Baseline":
        label += f" ({r['design']['chemistry']})"
    if job["sweep_value"] is not None:
        label += f" at {job['sweep_value']:g} mΩ"
    return {
        "key": job["key"], "design": job["design"], "name": d["name"], "short": d["short"], "tag": d["tag"], "label": d["label"],
        "decision_label": label, "sweep_value": job["sweep_value"], "params": job["params"],
        "class": cls, "class_text": CLASS_TEXT[cls],
        "peak_c": peak, "hotspot_c": r["layout"]["t_hottest_c"], "t_charge_max_c": tchg, "margin_k": tchg - peak,
        "minutes_above_charge_limit": above, "first_above_charge_limit_min": None if first is None else first / 60.0,
        "mass_kg": r["kpi"]["mass_total_kg"], "bom": bom(d, r["sizing"]["n_cells"]["value"] if isinstance(r["sizing"]["n_cells"], dict) else r["sizing"]["n_cells"]),
        "events": _event_groups(r["sim"]["events"]),
        "advisories": [f for f in findings if f["severity"] == "warn" and f["id"] in DECLARATION_ONLY],
        "failed": fails, "warnings": warns,
        "run": r,
    }


# ------------------------------------------------------------------ decision (rule-based, deterministic)
def _fail_reason(x: dict) -> str:
    r = x["run"]
    parts = []
    ids = {f["id"] for f in x["failed"]}
    for f in x["failed"]:
        i = f["id"]
        if i == "AIS156_IPX7_COOLING":
            parts.append("open air over the cells cannot be sealed to IPX7")
        elif i == "MASS_PACK":
            parts.append(f"the pack weighs {f['value']:.1f} kg against the {f['limit']:g} kg target")
        elif i == "MASS_CELLS_ONLY" and "MASS_PACK" not in ids:
            parts.append(f"the cells alone weigh {f['value']:.1f} kg against the {f['limit']:g} kg target")
        elif i == "SIM_SAFETY_STOP":
            parts.append(f"the BMS cut the run at {r['sim']['stop_time_s'] / 60:.0f} min ({r['sim']['stop_reason']})")
        elif i == "SIM_PEAK_TEMPERATURE" and "SIM_SAFETY_STOP" not in ids:
            parts.append(f"peak {x['peak_c']:.1f} °C is above the discharge limit")
        elif i == "CHARGE_STANDARD_0P5C":
            parts.append("the 0.5C charge stops on temperature")
        elif i not in ("MASS_CELLS_ONLY", "SIM_PEAK_TEMPERATURE"):
            parts.append(f["message"].split(" (")[0].rstrip(".").lower())
    return "; ".join(parts) or "a constraint failed"


def _warn_reason(x: dict, e2w: bool) -> str:
    bits = []
    if x["first_above_charge_limit_min"] is not None:
        fa = x["first_above_charge_limit_min"]
        when = "from the start" if fa < 1.0 else f"from {fa:.0f} min"
        bits.append(f"it exceeds the {x['t_charge_max_c']:g} °C charge limit {when}")
    if x["run"]["kpi"]["regen_or_charge_blocked"]:
        bits.append("blocks regen" if e2w else "blocks charging")
    for w in x["warnings"]:
        if w["id"] == "CHARGE_FAST_1C":
            bits.append("its 1C fast charge stops on temperature")
        elif not w["id"].startswith("CHARGE_"):
            bits.append(w["message"].split(" (")[0].rstrip(".").lower())
    if not bits:
        return "it raises an advisory warning"
    return bits[0] if len(bits) == 1 else ", ".join(bits[:-1]) + " and " + bits[-1]


def _strength(x: dict, e2w: bool, focus: str) -> str:
    cost = f"₹{x['bom']['total_inr']:,.0f} (assumed)"
    if focus == "life_cost":
        a = x["run"]["ageing"]
        return (f"with {a['years_to_eol_cycling_only']:.1f} years to 80 % capacity, ₹{a['inr_per_kwh_delivered']:.0f} per kWh "
                f"delivered (assumed prices), peak {x['peak_c']:.1f} °C")
    lim = f"{abs(x['margin_k']):.1f} K {'below' if x['margin_k'] >= 0 else 'above'} the {x['t_charge_max_c']:g} °C charge limit"
    return f"peaks at {x['peak_c']:.1f} °C ({lim}), weighs {x['mass_kg']:.1f} kg and costs {cost}"


def _rank_key(x: dict, focus: str):
    if focus == "life_cost":
        a = x["run"]["ageing"]
        return (CLASS_RANK[x["class"]], round(a["inr_per_kwh_delivered"] or 1e9, 2),
                -round(a["years_to_eol_cycling_only"] or 0, 2), len(x["failed"]), -round(x["margin_k"], 2), x["key"])
    return (CLASS_RANK[x["class"]], len(x["failed"]), -round(x["margin_k"], 1), round(x["mass_kg"], 2),
            round(x["bom"]["total_inr"]), x["key"])


def _lost_on(best: dict, x: dict, focus: str) -> str:
    if focus == "life_cost":
        a, b = x["run"]["ageing"], best["run"]["ageing"]
        return (f"loses on cost and life: ₹{a['inr_per_kwh_delivered']:.0f} vs ₹{b['inr_per_kwh_delivered']:.0f} per kWh "
                f"delivered, {a['years_to_eol_cycling_only']:.1f} vs {b['years_to_eol_cycling_only']:.1f} years")
    if round(x["margin_k"], 1) != round(best["margin_k"], 1):
        return f"loses on temperature margin: peak {x['peak_c']:.1f} °C vs {best['peak_c']:.1f} °C"
    if round(x["mass_kg"], 2) != round(best["mass_kg"], 2):
        return f"loses on mass: {x['mass_kg']:.1f} kg vs {best['mass_kg']:.1f} kg"
    return f"loses on cost: ₹{x['bom']['total_inr']:,.0f} vs ₹{best['bom']['total_inr']:,.0f} (assumed)"


def decide(case: dict, results: List[dict]) -> dict:
    e2w = case["preset"] == "e2w_discharge"
    focus = case.get("focus", "thermal")
    if case["kind"] == "sweep":
        return _decide_sweep(case, results)
    ranked = sorted(results, key=lambda x: _rank_key(x, focus))
    best = ranked[0]
    lines = []
    if best["class"] == "fail":
        lines.append(f"No design passes. Least bad: {best['decision_label']}, which fails because {_fail_reason(best)}.")
    else:
        verdict = "passes every check" if best["class"] == "pass" else f"passes with warnings ({_warn_reason(best, e2w)})"
        lines.append(f"Recommended: {best['decision_label']}. It {verdict}, {_strength(best, e2w, focus)}.")
    for x in ranked[1:]:
        if x["class"] == "fail":
            lines.append(f"{x['decision_label']} fails: {_fail_reason(x)}.")
        elif x["class"] == "warn" and best["class"] == "pass":
            lines.append(f"{x['decision_label']} passes with warnings: {_warn_reason(x, e2w)}.")
        else:
            lines.append(f"{x['decision_label']} {x['class_text']} but {_lost_on(best, x, focus)}.")
    if focus == "events":
        for x in ranked:
            evs = [f"{g['event'].replace('CHARGE_BLOCKED_TEMPERATURE', 'regen blocked' if e2w else 'charge blocked').lower()} "
                   f"{g['count']}× from {g['first_min']:.0f} min" for g in x["events"]]
            stop = x["run"]["sim"]
            evs.append(f"run ends at {stop['stop_time_s'] / 60:.0f} min on {stop['stop_reason']}")
            lines.append(f"BMS log, {x['decision_label']}: " + "; ".join(evs) + ".")
    adv = sorted({a["id"] for x in results for a in x["advisories"]})
    if adv:
        lines.append("Open item for every design: active parallel-circuit protection is not declared (AIS 156 advisory); "
                     "declare it in the design inputs once the BMS supplier confirms it.")
    return {"recommended": best["key"] if best["class"] != "fail" else None, "ranking": [x["key"] for x in ranked],
            "lines": lines, "text": " ".join(lines),
            "rule": ("rank: passes > passes with warnings > fails (fewer failed checks first); then " +
                     ("₹ per kWh delivered, life, temperature margin" if focus == "life_cost"
                      else "temperature margin to the charge limit, mass, cost"))}


def _decide_sweep(case: dict, results: List[dict]) -> dict:
    param = case["sweep"]["param"]
    lines, score = [], {}
    for d in case_designs(case, results):
        rs = sorted([x for x in results if x["design"] == d], key=lambda x: x["sweep_value"])
        inside = [x for x in rs if x["class"] != "fail" and x["first_above_charge_limit_min"] is None]
        name = rs[0]["decision_label"].split(" at ")[0]
        lo, hi = rs[0], rs[-1]
        rng = f"range {lo['run']['kpi']['indicative_range_km']:.1f} → {hi['run']['kpi']['indicative_range_km']:.1f} km"
        if len(inside) == len(rs):
            lines.append(f"{name} stays below the {lo['t_charge_max_c']:g} °C charge limit at every DCIR up to "
                         f"{hi['sweep_value']:g} mΩ (peak {lo['peak_c']:.1f} → {hi['peak_c']:.1f} °C, {rng}).")
        elif not inside:
            lines.append(f"{name} exceeds the {lo['t_charge_max_c']:g} °C charge limit at every DCIR from "
                         f"{lo['sweep_value']:g} mΩ (peak {lo['peak_c']:.1f} → {hi['peak_c']:.1f} °C, {rng}).")
        else:
            last = inside[-1]["sweep_value"] if inside[0] is rs[0] else None
            first_bad = next(x for x in rs if x not in inside)
            lines.append(f"{name} stays below the charge limit up to {last:g} mΩ and exceeds it from "
                         f"{first_bad['sweep_value']:g} mΩ (peak {lo['peak_c']:.1f} → {hi['peak_c']:.1f} °C, {rng})."
                         if last is not None else
                         f"{name} exceeds the charge limit at {first_bad['sweep_value']:g} mΩ (peak {lo['peak_c']:.1f} → {hi['peak_c']:.1f} °C, {rng}).")
        score[d] = (len(inside), round(hi["margin_k"], 1), d)
    best = max(score, key=lambda k: score[k])
    hi = max((x for x in results if x["design"] == best), key=lambda x: x["sweep_value"])
    lines.insert(0, f"Most robust to ageing: {hi['decision_label'].split(' at ')[0]}. At {hi['sweep_value']:g} mΩ it still "
                    f"peaks at {hi['peak_c']:.1f} °C ({hi['margin_k']:.1f} K margin to the charge limit).")
    return {"recommended": best, "ranking": sorted(score, key=lambda k: score[k], reverse=True), "lines": lines,
            "text": " ".join(lines), "rule": f"most {param} values inside the charge limit, then margin at the highest value"}


def case_designs(case: dict, results: List[dict]) -> List[str]:
    seen = []
    for x in results:
        if x["design"] not in seen:
            seen.append(x["design"])
    return seen


# ------------------------------------------------------------------ entry points
def _prepare(case_id: str, design_ids: Optional[List[str]], ambient_c, dcir_mohm):
    if case_id not in CASES:
        raise KeyError(f"case_id must be one of {sorted(CASES)}")
    case = CASES[case_id]
    ids = design_ids or case["designs"]
    bad = [d for d in ids if d not in DESIGNS]
    if bad:
        raise KeyError(f"unknown design(s) {bad}; known: {sorted(DESIGNS)}")
    params = _effective_params(case, ambient_c, dcir_mohm)
    return case, ids, params, _jobs(case, ids, params)


def _envelope(case_id, case, ids, params, results, t0):
    out = {
        "run_id": uuid.uuid4().hex[:12],
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "compute_ms": (time.perf_counter() - t0) * 1000.0,
        "case": public_case(case_id), "design_ids": ids, "params": params,
        "results": results, "decision": decide(case, results),
        "cost_assumptions": bom_config(),
    }
    if case["kind"] == "sweep":
        out["sweep"] = {"param": case["sweep"]["param"], "label": case["sweep"]["label"],
                        "values": case["sweep"]["values"],
                        "series": {d: [{"value": x["sweep_value"], "peak_c": x["peak_c"], "hotspot_c": x["hotspot_c"],
                                        "range_km": x["run"]["kpi"].get("indicative_range_km"),
                                        "minutes_above_charge_limit": x["minutes_above_charge_limit"]}
                                       for x in results if x["design"] == d] for d in ids}}
    return out


def run_case(case_id: str, design_ids: Optional[List[str]] = None, ambient_c: Optional[float] = None,
             dcir_mohm: Optional[float] = None) -> dict:
    t0 = time.perf_counter()
    case, ids, params, jobs = _prepare(case_id, design_ids, ambient_c, dcir_mohm)
    with ThreadPoolExecutor(max_workers=min(8, len(jobs))) as ex:
        results = list(ex.map(lambda j: _run_job(case, j), jobs))
    return _envelope(case_id, case, ids, params, results, t0)


def run_case_stream(case_id: str, design_ids: Optional[List[str]] = None, ambient_c: Optional[float] = None,
                    dcir_mohm: Optional[float] = None) -> Iterator[str]:
    """NDJSON: one 'status' line per job as it starts computing and finishes, then the full 'result'."""
    t0 = time.perf_counter()
    case, ids, params, jobs = _prepare(case_id, design_ids, ambient_c, dcir_mohm)
    yield json.dumps({"type": "plan", "jobs": [{"key": j["key"], "design": j["design"]} for j in jobs]}) + "\n"
    results = []
    with ThreadPoolExecutor(max_workers=min(8, len(jobs))) as ex:
        futs = {}
        for j in jobs:
            futs[ex.submit(_run_job, case, j)] = j
            yield json.dumps({"type": "status", "key": j["key"], "design": j["design"], "state": "computing"}) + "\n"
        for f in as_completed(futs):
            r = f.result()
            results.append(r)
            yield json.dumps({"type": "status", "key": r["key"], "design": r["design"], "state": "done",
                              "compute_ms": r["run"]["compute_ms"]}) + "\n"
    order = {j["key"]: i for i, j in enumerate(jobs)}
    results.sort(key=lambda x: order[x["key"]])
    yield json.dumps({"type": "result", **_envelope(case_id, case, ids, params, results, t0)}) + "\n"
