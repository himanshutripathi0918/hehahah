# Stage 1 findings: Round 1 deck vs blueprint vs engine

Sources: the Case Study 2 brief, the OceanX Round 1 deck (read from slide images), the pasted Round 2
blueprint (written before the deck was available), and the VoltTwin research report.
All numbers below were produced by `scripts/run_demo.py` and checked in `tests/`.

## Where the blueprint and the Round 1 deck disagree

| # | Topic | Round 1 deck | Blueprint | What the engine uses |
|---|---|---|---|---|
| 1 | LFP cell | PLB IFR26650-33A, 3.3 Ah, 3.2 V, 88 g → 15S13P = 48 V, 42.9 Ah, 2.059 kWh | Assumed A123 2.5 Ah (1.609 kWh) or a 3.2 Ah vendor cell; its "20 % energy gap" correction does not apply to the deck | 33A as default; A123 and 3200 kept only to reproduce blueprint cases |
| 2 | 50E nominal voltage / mass | 3.63 V, 69.5 g → 47.2 V | 3.6 V, 69.0 g (2018 tentative spec) → 46.8 V | 3.63 V / 69.5 g (2021 spec); blueprint values available via override |
| 3 | Effective cell resistance | 25 mΩ NMC, 20 mΩ LFP | 30 mΩ NMC | R0+R1 = 25 / 20 mΩ, labelled assumed (datasheet only gives 1 kHz ACIR) |
| 4 | Thermal model | Steady state, pack R_th 0.35 / 0.12 K/W | Transient per-cell h·A (h = 8 / 45) | Both modes; R_th constants flagged as unsupported assumptions |
| 5 | Screening condition | 35 °C ambient, 1C **charge**, 55 °C limit | 45 °C ambient, discharge, 60 °C limit | Datasheet: charge 0–45 °C, discharge −20–60 °C. A 55 °C limit while charging is above the 45 °C charge limit |
| 6 | Charge rate | Heat chart runs to 2C "charge rate" | 2C discharge | 50E max charge is 1C (4.9 A). 1.5C and 2C charge are rejected with `OVERCURRENT_CHARGE` |
| 7 | Recommended design | Option A (13S9P NMC, forced air) for the two-wheeler | Sealed IPX7 pack cannot blow open air over cells | Option A fails the advisory `AIS156_IPX7_COOLING` check |
| 8 | LFP mass | 21.4 kg "fail" vs 15 kg | 16.38 kg cells (3.2 Ah cell) | 195 × 88 g = 17.16 kg **cells alone** exceed 15 kg, so the design is infeasible before any thermal ranking |
| 9 | Ageing | "+10 °C doubles ageing" | Wang 2011 for LFP, Preger band for NMC | Wang gives 2.12× (25→35 °C) and 2.02× (35→45 °C), so the deck's rule of thumb holds for LFP |
| 10 | Centre vs edge heatmap (58.3 / 50.6 °C) | Shown on the poster | 0D model cannot produce it | Not reproduced in Stage 1. Needs a row or grid thermal network |
| 11 | Stack | MongoDB, Recharts | SQLite/Postgres, Plotly | Not decided in Stage 1 (backend only) |

## Round 1 designs re-checked at deck conditions (35 °C, 1C)

| Design | Poster T_peak | Poster formula re-run | Full transient model, 1C discharge | Advisory status |
|---|---|---|---|---|
| Baseline 13S9P NMC passive | 59.6 °C | 59.58 °C | hits 60 °C, `T_MAX_DISCHARGE` | REJECTED (temperature) |
| Option A 13S9P NMC forced air | 43.4 °C | 43.43 °C | 48.1 °C | REJECTED (open-air cooling vs IPX7) |
| Option B 15S13P LFP passive | 49.9 °C | 49.86 °C | 42.5 °C | REJECTED (mass) |

So none of the three Round 1 designs passes for the two-wheeler mission. Stage 2 needs a fourth option
that is sealed and still cools, for example a conduction plate or finned housing on the 13S9P NMC.

## Blueprint scenarios

The blueprint's own assumptions (constant 30 mΩ, I²R heat only) reproduce every hand number:
92.78 °C (blueprint 92.8), 58.49 (58.5), 61.40 (61.4), τ 1825 s → 324 s (5.6×), and Wang EFC 3629 / 1714 / 849.

With the full model (R(T), polarization heat, and the blueprint's own entropic dU/dT):
- **S1 fails its <5 K criterion for NMC.** 0.5C at 25 °C gives a 9.5 K rise, because the entropic heat
  (−0.25 mV/K × (1+0.3 sin πz)) is larger than the ohmic heat. Either the dU/dT assumption is too
  high or the criterion is too tight. This should be fixed with real dU/dT data or a PyBaMM comparison.
- S3 is 65.9 °C, not 61.4 °C, for the same reason. The 60 °C trip comes after 28 min.
- S2 passive trips at 60 °C after 7.3 min. Forced air gives 57.9 °C peak, which is a pass.
