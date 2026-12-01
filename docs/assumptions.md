# Assumptions register

The full per-parameter provenance is in `outputs/cell_library.json` and at `GET /cells`. In that data,
`datasheet` means an OEM spec, `vendor` means a reseller listing, and `assumed` means a modelling input.
No value in this repository was measured by the team.

| Parameter | Value | Kind | Why / replace with |
|---|---|---|---|
| R0 / R1 / τ1, 50E | 15 mΩ / 10 mΩ / 40 s | assumed | Sum matches Round 1's 25 mΩ. Replace with an HPPC pulse fit |
| R0 / R1 / τ1, 33A | 12 mΩ / 8 mΩ / 40 s | assumed | Sum matches Round 1's 20 mΩ. Replace with an HPPC pulse fit |
| R0(T) | linear β = 0.008 /K for 20–60 °C, Arrhenius 30 kJ/mol below 20 °C | assumed | From the blueprint. Replace with HPPC at several temperatures |
| OCV(SOC) | generic NMC / LFP shape, ends pinned to V_min+0.1 and V_max | assumed | Replace with a C/20 OCV test |
| dU/dT | NMC −0.25 mV/K × (1+0.3 sin πz); LFP −0.05 mV/K | assumed | The NMC value dominates low-rate heat, so it is the most sensitive input |
| c_p | 1000 J/(kg·K) | assumed | Replace with calorimetry |
| h | 8 (natural) / 45 / 75 W/(m²·K) | assumed | From the blueprint's Zhukauskas range. Isolated-cylinder area, not a packed module |
| Round 1 R_th | 0.35 / 0.12 K/W | assumed (unsupported) | Kept only to reproduce the poster |
| BoP mass factor | 0.28 × cell mass | assumed | Round 1 used 25–32 %. Replace with a CAD BOM |
| Cell gap / axial allowance | 2.0 mm / 15 mm | project rule | |
| 48 V-class bus window | 44–52 V nominal | project rule | |
| Pack mass target (e-2W) | 15 kg | project rule | From Round 1 |
| Charge derate below 15 °C, block at ≤0 °C | — | project rule | Datasheet floor is 0 °C |
| Temperature warn margin | 5 K below hard limit | project rule | |
| ≥4 temperature sensors | — | AIS-156 advisory | This is the blueprint's reading of the standard. Confirm against the standard text |
| NMC ageing | 80 % at 500 EFC at 25 °C, ×2 per +10 K, plating penalty below 15 °C, DoD^0.5 | assumed (illustrative) | Anchored to the 50E datasheet and checked against the Preger 2020 band |
| LFP ageing | Wang 2011 coefficients, EFC = Ah / (2 × 2.3) | transferred | Fitted on A123 cells, not PLB. B(C) is interpolated between 0.5, 2, 6 and 10C |
| Wang B(C) table | 31630 / 21681 / 12934 / 15512 | literature | Only B(0.5C) was confirmed through the blueprint's reproduced numbers. Check the other values against the paper |
