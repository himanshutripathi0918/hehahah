"""Parametric module layout, thermistor placement and a 2D heat-spread screen.

Coordinates (mm, top view): series group i = 0..S-1 runs along X (length),
parallel cell j = 0..P-1 runs across Y (width). Staggered rows are offset by p/2 in X
and spaced sqrt(3)/2 p in Y, matching pack_sizing's footprint formulas.

2D screen (ILLUSTRATIVE, assumed conductances): each cell is a node with heat q.
Neighbours exchange heat through G_nb; each cell loses heat to ambient through
G_i = h A w_i, where perimeter cells get twice the exposure weight of interior cells and
the weights are normalised so the total equals the 0D model's N h A. The mean therefore
matches the 0D model, and the result adds the centre-to-edge spread the 0D model cannot see.
"""
from __future__ import annotations

import math
from typing import Dict, List, Optional, Tuple

import numpy as np

from .cells import Cell

G_NEIGHBOUR_W_K = 0.10  # assumed: holder/spacer contact + still air across a 2 mm gap
PERIMETER_WEIGHT = 2.0  # assumed exposure ratio perimeter : interior


def cell_positions(cell: Cell, S: int, P: int, gap_mm: float, layout: str) -> List[dict]:
    d = cell.v("diameter_mm")
    p = d + gap_mm
    out = []
    for i in range(S):
        for j in range(P):
            if layout == "staggered":
                x = gap_mm + d / 2 + i * p + (j % 2) * p / 2
                y = gap_mm + d / 2 + j * math.sqrt(3) / 2 * p
            else:
                x = gap_mm + d / 2 + i * p
                y = gap_mm + d / 2 + j * p
            out.append({"i": i, "j": j, "x": x, "y": y,
                        "perimeter": i in (0, S - 1) or j in (0, P - 1)})
    return out


def neighbours(S: int, P: int, layout: str) -> List[Tuple[int, int]]:
    idx = lambda i, j: i * P + j  # noqa: E731
    pairs = set()
    for i in range(S):
        for j in range(P):
            cand = [(i + 1, j), (i, j + 1)]
            if layout == "staggered":
                # row j odd is shifted +p/2: its diagonal neighbours in row j+1 are (i, j+1) and (i+1, j+1)
                cand.append((i + 1, j + 1) if j % 2 == 1 else (i - 1, j + 1))
            for a, b in cand:
                if 0 <= a < S and 0 <= b < P:
                    pairs.add(tuple(sorted((idx(i, j), idx(a, b)))))
    return sorted(pairs)


def default_thermistors(S: int, P: int, open_air: bool) -> List[dict]:
    """Blueprint heuristics: centre, downstream/second hot zone, collector busbar, coolest corner."""
    picks = [
        ((S // 2, P // 2), "S1 centre interior cell (highest resistance to ambient)"),
        ((S - 2 if S > 2 else S - 1, P // 2) if open_air else (max(S // 4, 0), P // 2),
         "S2 downstream/exhaust side" if open_air else "S2 second interior hot zone"),
        ((S - 1, 0), "S3 next to main + collector busbar"),
        ((0, P - 1), "S4 coolest perimeter corner (gradient reference)"),
    ]
    out, seen = [], set()
    for (i, j), why in picks:
        if (i, j) in seen:
            continue
        seen.add((i, j))
        out.append({"i": int(i), "j": int(j), "role": why})
    return out


def heat_spread(cell: Cell, S: int, P: int, layout: str, q_cell_w: float, h_w_m2k: float,
                ambient_c: float) -> np.ndarray:
    N = S * P
    pos = cell_positions(cell, S, P, 2.0, layout)
    w = np.array([PERIMETER_WEIGHT if c["perimeter"] else 1.0 for c in pos])
    w = w * N / w.sum()
    hA = h_w_m2k * cell.surface_area_m2
    G = np.zeros((N, N))
    for a, b in neighbours(S, P, layout):
        G[a, a] += G_NEIGHBOUR_W_K; G[b, b] += G_NEIGHBOUR_W_K
        G[a, b] -= G_NEIGHBOUR_W_K; G[b, a] -= G_NEIGHBOUR_W_K
    G[np.diag_indices(N)] += hA * w
    rhs = np.full(N, q_cell_w)
    rise = np.linalg.solve(G, rhs)
    return ambient_c + rise


def evaluate_layout(cell: Cell, S: int, P: int, *, gap_mm: float = 2.0, layout: str = "staggered",
                    thermistors: Optional[List[dict]] = None, open_air: bool = False,
                    q_cell_w: float = 0.5, h_w_m2k: float = 8.0, ambient_c: float = 35.0,
                    t_peak_0d_c: Optional[float] = None) -> Dict:
    pos = cell_positions(cell, S, P, gap_mm, layout)
    sensors = thermistors if thermistors is not None else default_thermistors(S, P, open_air)
    errors = []
    valid = []
    seen = set()
    for s in sensors:
        i, j = int(s["i"]), int(s["j"])
        if not (0 <= i < S and 0 <= j < P):
            errors.append(f"Sensor at ({i},{j}) is outside the {S}x{P} array")
            continue
        if (i, j) in seen:
            errors.append(f"Duplicate sensor at ({i},{j})")
            continue
        seen.add((i, j))
        valid.append({"i": i, "j": j, "role": s.get("role", "user placed")})
    T = heat_spread(cell, S, P, layout, q_cell_w, h_w_m2k, ambient_c)
    t_mean = float(T.mean())
    offset = (t_peak_0d_c - t_mean) if t_peak_0d_c is not None else 0.0  # anchor mean to 0D peak
    T_abs = T + offset
    for k, c in enumerate(pos):
        c["t_c"] = float(T_abs[k])
    hot = int(np.argmax(T_abs))
    readings = [float(T_abs[s["i"] * P + s["j"]]) for s in valid]
    for s, r in zip(valid, readings):
        s["t_c"] = r
    gap = float(T_abs[hot] - max(readings)) if readings else float("inf")
    findings = []
    findings.append({"id": "SENSOR_COUNT", "severity": "pass" if len(valid) >= 4 else "fail",
                     "basis": "ais156_advisory", "message": f"{len(valid)} valid thermistors (>= 4 per blueprint reading)"})
    findings.append({"id": "HOTTEST_CELL_OBSERVED", "severity": "pass" if gap <= 2.0 else "warn",
                     "basis": "project_rule",
                     "message": f"Hottest cell ({pos[hot]['i']},{pos[hot]['j']}) is {gap:.2f} K above the hottest sensor "
                                "(limit 2 K = AIS-156 sensor tolerance per blueprint)"})
    has_perim = any(pos[s['i'] * P + s['j']]["perimeter"] for s in valid)
    findings.append({"id": "GRADIENT_REFERENCE", "severity": "pass" if has_perim else "warn", "basis": "project_rule",
                     "message": "A perimeter sensor gives the module dT reference" if has_perim
                     else "No perimeter sensor: module dT cannot be monitored"})
    for e in errors:
        findings.append({"id": "SENSOR_INPUT", "severity": "fail", "basis": "project_rule", "message": e})
    d = cell.v("diameter_mm")
    return {
        "cells": pos, "thermistors": valid, "findings": findings,
        "bbox_mm": {"length": max(c["x"] for c in pos) + d / 2 + gap_mm,
                    "width": max(c["y"] for c in pos) + d / 2 + gap_mm},
        "cell_diameter_mm": d,
        "busbar_groups": [{"series_group": i, "x_mm": pos[i * P]["x"]} for i in range(S)],
        "terminals": {"negative_group": 0, "positive_group": S - 1},
        "t_hottest_c": float(T_abs[hot]), "t_coolest_c": float(T_abs.min()),
        "spread_k": float(T_abs.max() - T_abs.min()), "sensor_gap_k": gap,
        "sensor_dT_k": (max(readings) - min(readings)) if readings else 0.0,
        "anchored_to_0d_peak": t_peak_0d_c is not None,
        "note": "Illustrative 2D screen with assumed conductances (G_nb = 0.10 W/K, perimeter exposure x2). "
                "Mean anchored to the 0D model; spread is a screening estimate, not CFD.",
    }
