# Stage 2: browser prototype, reconciliation and heat benchmark

## What the prototype does

`python launch.py` starts the FastAPI engine and opens `http://127.0.0.1:8000/ui/`. The UI is plain
HTML/JS/canvas with no CDN or build step, so it works offline. Every number on screen comes from the
engine's API.

| Area | What you can do |
|---|---|
| Configure | Cell, S, P, inline/staggered, gap, cooling, ambient, DCIR override, parallel-protection flag. Live sizing with datasheet/derived/assumed badges |
| Missions | **Two-wheeler drive** (13S9P 50E): 120 s micro-trips with 1.6C/1.2C pulses, cruise, −0.25C regen, idle, until the end of range. **Solar day** (15S13P 33A): 06:00 start at 20 % SOC, solar bell with CC-CV and curtailment, evening load, overnight storage, 24 h |
| Simulation | V, I, SOC and T against time with limit lines and event markers. Named stop reason, BMS events (regen blocked, solar curtailed, load shed), limit violations, constraint table with basis |
| Layout & sensors | Top view of every cell coloured by an illustrative 2D heat-spread screen. Click cells to add or remove thermistors. Coverage checks (≥4 sensors, hottest cell within 2 K of a sensor, perimeter reference). Export/import layout JSON |
| Compare | Baseline + Options A, B and C (plus any custom config) for the active mission: cooling, dimensions, volume, mass incl. cooling hardware, delivered energy, peak and hotspot temperature, thermistors, EFC, years, pack cost, ₹/kWh, status and failed constraints. Editable weights and cost placeholders. Infeasible designs are never ranked |
| Assumptions | Heat benchmark explanation, LFP and cooling reconciliation, full cell provenance, model limits |
| Export | Results JSON (config + mission + comparison), time-series CSV, comparison CSV, layout JSON |

## Current results (from `scripts/run_presets.py`)

| Mission | Baseline | Option A open air | Option B LFP | Option C sealed plate | Recommendation |
|---|---|---|---|---|---|
| Two-wheeler | passes, <!--n:b_peak_c-->46.8<!--/n--> °C peak, regen blocked <!--n:b_regen_blocked-->25<!--/n-->× when the cell is above 45 °C | **rejected**: open air vs IPX7 | **rejected**: 17.16 kg cells alone | passes, <!--n:c_peak_c-->40.1<!--/n--> °C, no blocked regen | **Option C** |
| Solar day | passes | passes (6 W fan counted) | passes, <!--n:lfp_years-->7.5<!--/n--> years, ₹<!--n:lfp_inr_kwh-->11<!--/n-->/kWh | passes | **Option B (LFP)** |

The two missions recommend different designs. This matches the blueprint's "no single chemistry
winner" argument, and the platform now shows it from its own runs.

## Reconciling the LFP cells

| Cell | Who used it | 15S13P energy | Cell mass | Data quality |
|---|---|---|---|---|
| PLB IFR26650-33A, 3.3 Ah | Round 1 deck, research report, **VoltTwin default** | 2059 Wh | 17.16 kg (88 g reseller) / 16.67 kg (85.5 g PLB spec) | datasheet (mass: vendor vs spec) |
| A123 ANR26650M1-B, 2.5 Ah | Blueprint (it never saw the deck) | 1609 Wh | 14.82 kg | datasheet |
| Generic IFR26650-3200 | Blueprint alternative | 1997 Wh | 16.38 kg | vendor only |

The blueprint's "LFP is 20 % below 2 kWh" correction applies only to the A123 cell, and the deck
never used that cell. Every LFP option is too heavy for a 15 kg two-wheeler pack once BoP is added
(A123: 14.82 kg cells → ~19 kg pack), and all of them are fine for stationary storage.

## Reconciling the cooling scenarios

Pack R_th = 1 / (N·h·A_lateral). For 13S9P 50E (N·A = 0.553 m²):

| Scenario | Pack R_th (K/W) | Equivalent h (W/m²K) |
|---|---|---|
| Deck "passive" | 0.35 | 5.2 |
| Blueprint natural convection | 0.226 | 8 |
| Deck "forced air" | 0.12 | 15.1 |
| Option C sealed plate (new, assumed) | 0.090 | 20 |
| Blueprint forced air 7 m/s | 0.040 | 45 |

The deck's "forced air" behaves like a modest h of 15, which is closer to a sealed plate than to the
blueprint's open forced air. Option C makes that explicit and keeps the pack sealed. The deck's R_th
values are still available as `round1_passive` and `round1_forced`, so the Round 1 numbers can be
reproduced.

## Why 70.23 W here and 87.09 W / 90.675 W in the Phase 1 benchmark

All three come from the same formula, Q = N·I_cell²·R_cell = I_pack²·(S/P)·R_cell, with N = 117 and S/P = 13/9.

| Case | R_cell | R_pack | I_pack | Heat |
|---|---|---|---|---|
| Stage 1 / Round 1 | 25 mΩ (R0 15 + R1 10) | 36.11 mΩ | 44.1 A (4.9 A/cell) | **70.229 W** |
| Phase 1 benchmark | 31 mΩ DCIR | 44.78 mΩ | 44.1 A | **87.084 W** (87.09 W if R_pack is rounded to 44.78 mΩ first) |
| Phase 1 benchmark | 31 mΩ DCIR | 44.78 mΩ | 45 A (5.0 A/cell = 1.02C) | **90.675 W** |

1. **The only difference is the assumed resistance.** 87.084 / 70.229 = 1.240 = 31 / 25.
2. **45 A is not 1C.** For a 44.1 Ah pack, 1C is 44.1 A. 45 A gives (45/44.1)² = 1.041× more heat.
3. **R0 vs DCIR.** In the ECM, R0 is the instant ohmic step and R1 is polarization that builds up
   with τ1 = 40 s. A pulse DCIR reads DCIR(t_p) = R0 + R1·(1 − e^(−t_p/τ1)), plus slower diffusion
   that a 1RC model leaves out. With Stage 1 values, a 10 s DCIR would read 17.2 mΩ and a 30 s DCIR
   20.3 mΩ. The full 25 mΩ is reached only in steady state. So 31 mΩ is a higher resistance
   assumption (the blueprint used 30 mΩ), not a different formula. None of these values was measured
   on a 50E.
4. **ACIR is not DCIR.** The Samsung 1 kHz ACIR (≤14 ± 5 mΩ) is closest to R0 and must not be used
   for heat.
5. **The dynamic model generates more heat than either hand number.** Over a 1C discharge at 25 °C,
   the mean is 37.2 W ohmic + 24.4 W polarization = 61.6 W irreversible. That is below 70.23 W
   because R1 heat builds up slowly and R falls as the cell warms. The entropic term adds 53.4 W,
   for 115 W in total. The entropic coefficient is an assumption and is now the biggest sensitivity.
6. **To run the benchmark resistance:** enter DCIR = 31 mΩ in the configurator. It is split 60/40
   into R0/R1, live sizing shows 87.08 W, and the simulation runs with it.

The Phase 1 benchmark code is not in this workspace. These figures were reproduced from the inputs
you stated (31 mΩ, 44.1 A, 45 A).
