"""Mission presets: current profiles expressed in C-rate of the selected pack.

Both profiles are SYNTHETIC and labelled assumed. They are shaped to exercise the model
(pulses, regen, solar bell, evening load, storage), not taken from a standard drive cycle
or a measured household. An IDC/MIDC trace or a measured load file can replace them later.
"""
from __future__ import annotations

import math
from typing import Dict, List

from .ecm_thermal import Segment

# one 120 s urban micro-trip, (duration_s, C-rate, label); + discharge / - regen charge
E2W_MICROTRIP = [
    (8, 1.6, "accelerate"),
    (32, 0.7, "cruise"),
    (8, 1.2, "accelerate"),
    (32, 0.6, "cruise"),
    (10, -0.25, "regen"),
    (30, 0.0, "stop at signal"),
]
E2W_WH_PER_KM = 30.0  # assumed consumption at the pack terminals, for an indicative range only


def e2w_drive_cycle(capacity_ah: float, max_hours: float = 4.0) -> List[Segment]:
    segs: List[Segment] = []
    n = int(max_hours * 3600 / sum(d for d, _, _ in E2W_MICROTRIP))
    for k in range(n):
        for d, c, lab in E2W_MICROTRIP:
            # regen: if the BMS must refuse charge (hot cell, full), it blocks regen and the trip continues
            segs.append(Segment(d, c * capacity_ah, on_limit="rest" if c < 0 else "stop", label=f"trip{k+1}:{lab}"))
    return segs


SOLAR_PEAK_C = 0.45   # array current at noon, in C of the pack (assumed sizing)
DAY_LOAD_C = 0.08     # daytime household base load
EVENING_LOAD_C = 0.12  # 18:00-23:00
NIGHT_LOAD_C = 0.03    # 23:00-06:00
SOLAR_START_SOC = 0.20


def solar_day(capacity_ah: float, step_min: int = 15) -> List[Segment]:
    """24 h starting 06:00: solar charge with curtailment, evening load, overnight storage."""
    segs: List[Segment] = []
    n = 12 * 60 // step_min
    for k in range(n):  # 06:00-18:00
        tmid = (k + 0.5) * step_min / 60.0  # hours after 06:00
        solar = SOLAR_PEAK_C * math.sin(math.pi * tmid / 12.0)
        net = DAY_LOAD_C - solar  # + discharge, - charge
        hh = 6 + tmid
        segs.append(Segment(step_min * 60, net * capacity_ah, cv_hold=net < 0, on_limit="rest",
                            label=f"{int(hh):02d}:{int((hh % 1) * 60):02d} solar"))
    segs.append(Segment(5 * 3600, EVENING_LOAD_C * capacity_ah, on_limit="rest", label="18:00 evening load"))
    segs.append(Segment(7 * 3600, NIGHT_LOAD_C * capacity_ah, on_limit="rest", label="23:00 overnight storage"))
    return segs


PRESETS: Dict[str, dict] = {
    "e2w_discharge": {
        "label": "Two-wheeler urban drive (discharge)",
        "mission": "e2w",
        "soc0": 1.0,
        "ambient_c": 35.0,
        "dt": 1.0,
        "builder": e2w_drive_cycle,
        "default_design": "option_c",
        "description": "Repeated 120 s micro-trips: 1.6C / 1.2C pulses, 0.6-0.7C cruise, -0.25C regen, idle. "
                       "Runs until the first hard stop (normally DOD_LIMIT: SOC reaches the 10 % floor of the 90 % DoD window). Synthetic, assumed.",
    },
    "solar_storage": {
        "label": "Stationary solar day (charge + storage)",
        "mission": "stationary_ess",
        "soc0": SOLAR_START_SOC,
        "ambient_c": 30.0,
        "dt": 5.0,
        "builder": solar_day,
        "default_design": "option_b",
        "description": "06:00 start at 20 % SOC. Solar bell peaking at 0.45C minus 0.08C base load, CC-CV with "
                       "curtailment when full, 0.12C evening load, 0.03C overnight. Synthetic, assumed.",
    },
}


def build(preset: str, capacity_ah: float) -> List[Segment]:
    return PRESETS[preset]["builder"](capacity_ah)
