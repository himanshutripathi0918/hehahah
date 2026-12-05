# Stage 3 handoff: verification, offline demo, robustness, claims and bench plan

## 1. What changed in Stage 3

Reviewed against the Case Study 2 brief and the Round 1 deck (full map: `docs/requirements_evidence.md`).

| Gap found | Fix |
|---|---|
| Charging time is a brief indicator but was not in the comparison | Every design now runs a 0.5C CC-CV charge (must finish, else `CHARGE_STANDARD_0P5C` fail) and a 1C charge (temperature stop is a warning). Shown in the status bar and compare table |
| No place where a judge sees brief vs evidence | New **Brief & evidence** tab and `GET /requirements` |
| "Explain the recommended next step" | The recommendation banner names the next bench step |
| Round 1 promised "one slider move updates everything" | Compute time is shown in the status bar (about 0.1–0.4 s for a full mission with charge tests) |
| Min-max scoring turned 0.1 K differences into large swings | Ratio-to-best normalisation; stated in the ranking basis |
| Robustness of both recommendations not tested | `volttwin/sensitivity.py`, Robustness card in Compare, `docs/sensitivity.md` |

## 2. Robustness results (actual runs)

Full tables: `docs/sensitivity.md`; raw rows: `outputs/sensitivity_*.json/.csv`.

**Two-wheeler, sealed Option C** (<!--n:e2w_cases-->96<!--/n--> cases: ambient 35/40/45 °C × DCIR 20/25/31/37.5 mΩ × plate h_eff 10/15/20/30 W/m²K × entropic term on/off)

- Feasible in **<!--n:e2w_feasible-->80<!--/n--> of <!--n:e2w_cases-->96<!--/n-->**. All <!--n:e2w_infeasible-->16<!--/n--> failures are at **45 °C ambient with the entropic term off**: the 0.5C charge cannot finish below the 45 °C charge limit. The baseline fails in the same <!--n:e2w_infeasible-->16<!--/n--> conditions, so this is a limit of charging any sealed 50E pack in 45 °C air, not a reason to go back to the baseline.
- **Ranking reversals:** the baseline outscores Option C in <!--n:e2w_baseline_wins-->5 cases, all with weak plate cooling (h_eff 10 W/m²K), entropic term off, DCIR 20–31 mΩ, at 35–40 °C<!--/n-->. A plate that only achieves passive-level h gives no benefit for its 0.9 kg.
- **Design limits:** at 45 °C regen is blocked for almost the whole trip in all 32 cases (the cell starts at the 45 °C charge limit). 1C fast charge stops on temperature in <!--n:e2w_fast_fail-->44 of 96 cases (3 at 35 °C, 13 at 40 °C, 28 at 45 °C)<!--/n-->. Hotspot estimate: <!--n:e2w_hotspot_nominal_c-->41.1<!--/n--> °C nominal at 35 °C ambient, <!--n:e2w_hotspot_worst-->58.4 °C worst case (45 °C, 37.5 mΩ, h 10)<!--/n-->, still below the 60 °C discharge limit.

**Solar, LFP Option B** (<!--n:solar_cases-->288<!--/n--> cases: ambient 30/40 °C × NMC life ×0.5–4 × LFP life ×0.5–1 × LFP price ₹200–450 × NMC price ₹250–450)

- LFP wins **<!--n:lfp_wins-->217<!--/n--> of <!--n:solar_cases-->288<!--/n-->**; <!--n:solar_other_winners-->option A 38; baseline 33<!--/n-->.
- **No reversal while NMC life is at or below the illustrative model.** Price changes alone never flip it.
- Reversals need NMC life ≥ 2× the model: at ×2 LFP wins <!--n:lfp_wins_at_nmc_x2-->12, 23, 24 of 24<!--/n--> (LFP life ×0.5, ×0.75, ×1); at ×4 it wins <!--n:lfp_wins_at_nmc_x4-->0, 2, 12 of 24<!--/n-->.
- The illustrative NMC model gives only ~<!--n:nmc_efc-->520<!--/n--> EFC (<!--n:nmc_years-->1.6<!--/n--> years) in this duty, which is pessimistic for a 50E at moderate DoD, so a 2× longer NMC life is plausible. **The solar recommendation is robust to price but not to the NMC ageing assumption.** That is the first ageing data to obtain.

## 3. Verification performed (Linux only)

| Check | Result |
|---|---|
| Full pytest suite from the unzipped final ZIP, including the browser journey for both missions | see `outputs/pytest_output.txt` (exact output) and `outputs/pytest_report.xml` |
| Browser journey (Playwright, Chromium) | `outputs/e2e_results.json`, screenshots `outputs/screenshots/01–09`, exports `outputs/exports/` |
| Offline: external requests during the browser journey | 0 (the E2E blocks and counts any non-localhost request) |
| Clean first run with `run_mac_linux.sh` on a fresh Python 3.11 venv | created `.venv`, downloaded ~26 MB of wheels (Linux x86_64), `.venv` 102 MB, `/health` OK |
| Python versions | 3.13 (main runs) and 3.11 (clean venv) |
| **macOS** | **Not tested.** Instructions below follow the same script, which uses only POSIX shell and `python3 -m venv` |
| **Windows** | **Not tested.** `run_windows.bat` is provided |

## 4. Internet requirement and offline demo

- **First run needs internet once** to install numpy, FastAPI, pydantic and uvicorn (~26 MB download on Linux; similar on macOS). After that, no internet is needed: the UI has no CDN, fonts or analytics, and the engine runs locally.
- **Low-data option:** on the demo laptop, while online, download wheels once, then install offline any time:
  ```bash
  python3 -m pip download -r requirements.txt -d wheels          # online, on the same OS/Python as the demo
  python3 -m pip install --no-index --find-links wheels -r requirements.txt   # offline
  ```
  Wheels are OS- and Python-version specific, so download them on the machine you will present from.
- **Rehearsal rule:** run the app once with Wi-Fi off the day before the demo.

## 5. Launch instructions

| OS | Command | Status |
|---|---|---|
| Linux | `./run_mac_linux.sh` (creates `.venv` on first run) or `python3 launch.py` | tested |
| macOS | `chmod +x run_mac_linux.sh && ./run_mac_linux.sh` or `python3 launch.py`. Needs Python ≥ 3.10 (python.org installer or Homebrew). If macOS blocks the script, run `bash run_mac_linux.sh` | **not tested** |
| Windows | double-click `run_windows.bat` or `py launch.py` | **not tested** |

Options: `--port 8080`, `--no-browser`. If port 8000 is busy, use `--port`. Stop with Ctrl+C.

## 6. Fallback if the laptop or Python fails

Open `demo_fallback/index.html` in any browser (no server needed). It shows the saved screenshots of both missions,
compare and robustness views, and links the exported JSON/CSV from the verified run. The judge demo script
(`docs/judge_demo_script.md`) can be followed on the screenshots. Keep a copy of the ZIP on a USB stick.

## 7. Claims the team can defend

1. The platform sizes, simulates and compares 48 V-class modules for two missions from one engine; every displayed number comes from that engine and is reproducible from the exports.
2. The reference 13S9P 50E pack matches the hand calculation exactly (`outputs/reference_pack_vs_hand_calc.csv`).
3. Voltage, current and temperature limits are enforced with named stop reasons, and BMS behaviour (regen block, curtailment, load shed) is tested.
4. Our Round 1 pick, open forced air (Option A), conflicts with an IPX7 sealed pack; the tool caught this and proposes a sealed plate instead.
5. LFP is too heavy for a 15 kg scooter pack with any of the three LFP cells considered (22 kg with the 33A).
6. The 70.23 W vs 87.09 W difference is purely the resistance assumption (25 vs 31 mΩ), and 45 A is 1.02C.
7. Within our model, sealed Option C stays feasible from 35 to 40 °C across ±50 % resistance and h_eff 10–30 W/m²K; charging a sealed pack in 45 °C air is a design limit for every design.
8. The solar LFP recommendation survives all price variation tested and holds unless NMC life is at least 2× the illustrative model.
9. The design-option recommendation differs by mission ("no single chemistry winner"), shown from the tool's own runs.

**Do not claim:** AIS-156 or IPX7 compliance, measured thermal performance, real lifetime, real cost, or validated ECM parameters.

## 8. Validation gaps (explicitly marked)

| Area | Status |
|---|---|
| IPX7, AIS-156 (propagation, crush, vibration, ingress) | Advisory evidence map only; physical tests not done |
| Mission profiles | Synthetic (two-wheeler micro-trips, solar bell curve), not logged data |
| Prices | Placeholders (₹/cell, BoP, cooling extra) |
| ECM parameters (R0, R1, τ1), entropic coefficient dU/dT, c_p | Assumed |
| Sealed-plate h_eff = 20 W/m²K, cooling masses | Assumed |
| 2D heat-spread layout screen | Illustrative conductances, not CFD |
| NMC ageing | Illustrative model; LFP uses Wang 2011 transferred to the 33A |
| Thermal runaway, PyBaMM cell model | Not modelled |

## 9. Bench measurements needed next (in priority order)

1. **HPPC** (10 s and 30 s pulses, 10 % SOC steps, 25 and 45 °C) on the INR21700-50E and IFR26650-33A to replace assumed R0/R1/τ1 and settle the 25 vs 31 mΩ question.
2. **C/20 OCV curve** on both cells (charge and discharge) to replace the tabulated OCV.
3. **Entropic coefficient dU/dT** (potentiometric method: OCV at 15/25/35 °C at several SOCs). The sensitivity study shows this term changes the 45 °C charge result.
4. **Heat capacity c_p** (simple adiabatic heating or calorimeter) for both cells.
5. **Sealed-plate effective h** on a 1S9P 50E sub-block in a sealed housing at 35 and 45 °C ambient (thermocouples centre and edge, 1C discharge and 0.5C charge). Option C needs h_eff ≥ 15 W/m²K to beat the baseline robustly.
6. **Cycle-ageing check** at 25 and 45 °C (a few hundred cycles, solar-like DoD) on both cells, or a fitted public dataset for the 50E, to replace the illustrative NMC model that drives the solar ranking.
7. **OEM datasheet** for the PLB IFR26650-33A (mass, DCIR, cycle life) instead of reseller data.
8. **Price quotes** for cells, BMS, enclosure and plate.

### Safety precautions for bench work

- Work on single cells or a 1S9P block (≤ 4.2 V) only; no 13S series string until a qualified supervisor signs off.
- Use a programmable cycler with independent voltage, current and temperature cut-offs set inside the datasheet limits (50E: 2.5–4.2 V, ≤ 4.9 A charge at 0–45 °C, discharge −20 to 60 °C; 33A: 2.0–3.65 V, ≤ 3.3 A charge).
- Fused leads, insulated tools, no rings or watches; spot-welded or properly clamped connections only, never soldered to the cell.
- Thermocouple on every cell under test; stop the test above 60 °C.
- Test inside a fire-resistant enclosure or on a non-flammable tray with a sand bucket or Class D/lithium-rated extinguisher nearby; never leave tests unattended.
- Inspect cells for dents, wrap damage or swelling first; quarantine and dispose of damaged cells through a proper recycler.
