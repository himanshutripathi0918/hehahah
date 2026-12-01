# Reference pack hand calculation: 13S9P Samsung INR21700-50E

Datasheet inputs: 3.63 V nominal, 4.20 V max, 2.50 V min, 4.9 Ah, 9.8 A continuous, 69.5 g, Ø21.25 × 70.80 mm.
Assumed inputs: effective R = 25 mΩ (R0 15 + R1 10), cell gap 2.0 mm, axial allowance 15 mm, 3 A/mm² busbar.

| Quantity | Hand calculation | Result | Engine | Error |
|---|---|---|---|---|
| Cells | 13 × 9 | 117 | 117 | 0 |
| V nominal | 13 × 3.63 | 47.19 V | 47.19 | 0 |
| V max / min | 13 × 4.20 / 13 × 2.50 | 54.60 / 32.50 V | same | 0 |
| Capacity | 9 × 4.9 | 44.10 Ah | 44.10 | 0 |
| Energy (nameplate) | 47.19 × 44.10 | 2081.08 Wh | 2081.079 | 0 |
| Usable at 90 % DoD | 2081.08 × 0.9 | 1872.97 Wh | 1872.97 | 0 |
| Cell mass | 117 × 69.5 g | 8.1315 kg | 8.1315 | 0 |
| Continuous current | 9 × 9.8 | 88.2 A (2.0C) | 88.2 | 0 |
| Pack resistance | 13/9 × 25 mΩ | 36.11 mΩ | 36.11 | 0 |
| 1C Joule heat | 44.1² × 0.036111 = 117 × 4.9² × 0.025 | 70.23 W | 70.229 | 0 |
| 2C Joule heat | 4 × 70.23 | 280.9 W | 280.92 | 0 |
| Pitch | 21.25 + 2.0 | 23.25 mm | 23.25 | 0 |
| Inline L × W × H | 13·23.25+2, 9·23.25+2, 70.8+15 | 304.25 × 211.25 × 85.8 mm | same | 0 |
| Busbar area | 88.2 / 3 | 29.4 mm² | 29.4 | 0 |

These numbers are checked in `tests/test_pack_sizing.py::test_reference_13s9p_50e_matches_hand_calc`
and exported to `outputs/reference_pack_vs_hand_calc.csv`.
