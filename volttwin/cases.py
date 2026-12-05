"""Demo Lab case registry.

A case is data only: one mission preset, a title, a description, run parameters and a design list.
Adding a case here makes it appear in the Demo Lab tab with no UI code change.

kind:
  compare  one run per design under the same parameters (2-3 designs fit the 3D view)
  sweep    one run per design per value of `sweep.param` (e.g. DCIR), charted against that value
"""
from __future__ import annotations

from typing import Dict

from .pack_sizing import DOD

CASES: Dict[str, dict] = {
    "featured": {
        "title": "Featured: 48 V e-2W pack on a hot day",
        "description": "The Round 2 question: which cooling concept keeps a sealed 13S9P NMC pack inside its limits "
                       "on the e-2W drive cycle at 35 °C? Passive sealed, open forced air and the sealed aluminium "
                       "plate run on the same inputs.",
        "featured": True,
        "kind": "compare",
        "preset": "e2w_discharge",
        "params": {"ambient_c": 35.0, "dcir_mohm": 25.0, "active_parallel_protection": False},
        "designs": ["baseline", "option_a", "option_c"],
        "focus": "thermal",
    },
    "hot_weather": {
        "title": "Hot-weather operation (45 °C ambient)",
        "description": "Same pack and drive cycle at 45 °C ambient: the cells start at the 45 °C charge limit, so the "
                       "BMS blocks regen and the charge-limit hits show how much each cooling concept recovers.",
        "kind": "compare",
        "preset": "e2w_discharge",
        "params": {"ambient_c": 45.0, "dcir_mohm": 25.0, "active_parallel_protection": False},
        "designs": ["baseline", "option_a", "option_c"],
        "focus": "thermal",
    },
    "dcir_sweep": {
        "title": "Resistance and ageing sensitivity (DCIR 25 → 50 mΩ)",
        "description": "Cell DC resistance rises as cells age. The sweep reruns the drive cycle at 35 °C with DCIR "
                       "from 25 mΩ (library value) to 50 mΩ, for the passive and the sealed-plate pack, and charts "
                       "peak temperature and range against DCIR.",
        "kind": "sweep",
        "preset": "e2w_discharge",
        "params": {"ambient_c": 35.0, "dcir_mohm": 25.0, "active_parallel_protection": False},
        "designs": ["baseline", "option_c"],
        "sweep": {"param": "dcir_mohm", "label": "Cell DCIR (mΩ)", "values": [25.0, 30.0, 35.0, 40.0, 45.0, 50.0]},
        "focus": "sweep",
    },
    "bms_protection": {
        "title": "BMS protection demonstration",
        "description": "An aged pack (DCIR 50 mΩ) on the drive cycle at 45 °C ambient drives the cells into their "
                       "limits: the BMS blocks regen above 45 °C and cuts the discharge at the 60 °C limit. The "
                       "events timeline shows every protection action the engine logged.",
        "kind": "compare",
        "preset": "e2w_discharge",
        "params": {"ambient_c": 45.0, "dcir_mohm": 50.0, "active_parallel_protection": False},
        "designs": ["baseline", "option_a", "option_c"],
        "focus": "events",
    },
    "solar_nmc_lfp": {
        "title": "NMC vs LFP for solar storage",
        "description": "The Solar day mission (charge from a solar bell, evening load, overnight storage) for the "
                       "13S9P NMC pack and the 15S13P LFP pack. Life and ₹ per kWh delivered come from the engine's "
                       "ageing model (the same numbers as docs/generated/engine_numbers.json).",
        "kind": "compare",
        "preset": "solar_storage",
        "params": {"ambient_c": 30.0, "dcir_mohm": None, "active_parallel_protection": False},
        "designs": ["baseline", "option_b"],
        "focus": "life_cost",
    },
}

PARAM_LABELS = {
    "ambient_c": ("Ambient", "°C"),
    "dcir_mohm": ("Cell DCIR", "mΩ"),
    "active_parallel_protection": ("Active parallel protection declared", ""),
}


def public_case(cid: str) -> dict:
    c = CASES[cid]
    return {"id": cid, **c, "dod": DOD}


def list_cases() -> list:
    order = sorted(CASES, key=lambda k: (not CASES[k].get("featured", False), list(CASES).index(k)))
    return [public_case(k) for k in order]
