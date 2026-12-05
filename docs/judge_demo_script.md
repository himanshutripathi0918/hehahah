# Judge demo script (about 6 minutes)

Start: `./run_mac_linux.sh` (macOS/Linux) or `run_windows.bat` (Windows) or `python launch.py`. The browser opens
`http://127.0.0.1:8000/ui/`. No internet is needed once the dependencies are installed. If the laptop fails, open
`demo_fallback/index.html` (saved screenshots and exports from the verified run).

| Time | Click | Say |
|---|---|---|
| 0:00 | Header: **Two-wheeler drive** is selected; the page opens on our pick, **★ Option C** (13S9P Samsung 50E, sealed aluminium plate, no fan) | "One 48 V, ~2 kWh module. The verdict line says it in one sentence: it completes the <!--n:ride_min-->105<!--/n-->-minute ride with no failed checks. Below it are the four numbers that matter, each next to its limit: about <!--n:c_range_km-->62<!--/n--> km, <!--n:c_peak_c-->40.1<!--/n--> °C peak against 60 °C, <!--n:c_delivered_wh-->1,872<!--/n--> Wh delivered, <!--n:c_fast_min-->59<!--/n--> min fast charge." |
| 0:30 | **3D ride playback** card plays by itself after the page loads (press **▶ Play** or **↺ Replay**; ⛶ for full screen) | "Same <!--n:ride_min-->105<!--/n-->-minute ride, played back on the real 117-cell layout. Left is the Round 1 baseline, right is Option C. Watch the baseline turn orange and flash REGEN BLOCKED once it passes 45 °C, while Option C stays teal: <!--n:end_delta_k-->7.0<!--/n--> K cooler by the end (<!--n:peak_delta_k-->6.7<!--/n--> K lower peak). Colours come from the engine's results; the spatial spread is a 2D screen, not CFD." Then point at the temperature and SOC charts. |
| 1:00 | **Design** > **Baseline**, then back to **Option C** | "For contrast, the Round 1 baseline peaks at <!--n:b_peak_c-->46.8<!--/n--> °C, passes 45 °C from minute <!--n:b_first_above_45_min-->53<!--/n-->, so the BMS blocks regen <!--n:b_regen_blocked-->25<!--/n--> times above the 45 °C charge limit. The verdict turns amber and says why. Each check below shows its basis. AIS-156 items are advisory evidence, not compliance." |
| 1:30 | **3 · Sensors & heat map** tab. Click a cell to add or remove a thermistor | "Illustrative heat-spread screen, centre runs hotter than edge. Coverage rules: at least 4 sensors, hottest cell within 2 K of a sensor. Not CFD." |
| 2:00 | **2 · Why this design** > **Run comparison** | "Baseline vs three alternatives on cooling, size, mass, delivered energy, temperature, 0.5C and 1C charge time, life and cost. Option A, our Round 1 pick, is rejected: open forced air conflicts with an IPX7 sealed pack. Option B (LFP) is rejected: 22 kg pack. Option C, a sealed conduction plate, wins: <!--n:c_peak_c-->40.1<!--/n--> °C peak, no blocked regen." Point at the next bench step in the banner. |
| 3:00 | Robustness card: ambient **45 °C** > **Run robustness check** | "We reran Option C over DCIR 20–37.5 mΩ, plate h 10–30 W/m²K and with or without entropic heat. At 35–40 °C it is feasible in every case. At 45 °C with no entropic cooling, even 0.5C charging hits the 45 °C charge limit, and the baseline fails the same way. That is a design limit: charging needs a cool-down or a charge-time thermal strategy in 45 °C weather." |
| 4:00 | Header: **Solar day** > **Run mission** | "Same platform, different mission: 24 h from 20 % SOC with CC-CV charging, curtailment and an evening load." |
| 4:30 | **2 · Why this design** > **Run comparison**, then **Run robustness check** | "Here LFP Option B wins: <!--n:lfp_years-->7.5<!--/n--> years vs <!--n:nmc_years-->1.6<!--/n--> for NMC, about ₹<!--n:lfp_inr_kwh-->11<!--/n--> per kWh delivered vs ₹<!--n:nmc_inr_kwh-->45–47<!--/n-->. Across <!--n:solar_cases-->288<!--/n--> price and ageing cases LFP wins <!--n:lfp_wins-->217<!--/n-->. It only loses if NMC lasts at least twice as long as our illustrative NMC model. That is the assumption the bench must check." |
| 5:15 | **4 · Brief & evidence** tab | "Each item of the brief maps to where it is in the app and to a file or test. Gaps are marked: no bench data yet, placeholder prices, synthetic profiles." |
| 5:40 | **Export JSON** / **Export CSV** | "Every run exports config, results and checks for traceability." |
| 6:00 | Close | "Recommendation: sealed NMC for the scooter, LFP for solar, no single chemistry winner. Next: HPPC on both cells and a sealed-plate thermal test on a 1S9P block." |

## Likely judge questions

- **Why 70.23 W here and 87.09 W in Phase 1?** Same formula, different resistance: 25 mΩ (R0+R1) vs 31 mΩ DCIR, ratio 1.24. 45 A is 1.02C, not 1C. See `docs/stage2.md`.
- **Is this AIS-156 compliant?** No claim. It is an advisory evidence map; physical tests (IPX7, propagation, crush) are marked not verifiable.
- **Where do the numbers come from?** Assumptions tab and `docs/assumptions.md`. ECM and thermal parameters are assumed until HPPC and thermal bench tests.
