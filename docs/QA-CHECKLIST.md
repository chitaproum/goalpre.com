# QA checklist: tips vs probabilities vs odds

Automated: `NODE_PATH=$(npm root -g) node qa/consistency.js` and `node qa/ui.js` (serve the folder on 127.0.0.1:8765 first). Last run (local 23 Nov snapshot, 3,000 fixtures):

| # | Check | Result |
|---|---|---|
| 1 | Each engine's 1X2 probabilities sum to 100% (±1 pt rounding) | 0 failures |
| 2 | All probabilities within 0–100% | 0 failures |
| 3 | Tip = highest probability, in every engine | 0 failures |
| 4 | KPI and Ensemble expected goals = Poisson expected goals | 0 differences (was mean abs 0.096, max 1.54) |
| 5 | Ensemble (no odds) = 0.533·Poisson + 0.467·KPI (±2 pts) | 0 failures |
| 6 | Compact-row Ensemble call = Ensemble chip tip (first 200 1X2, 300 O/U rows) | 0 mismatches |
| 7 | "Models diverge" note present exactly when the three tips differ | 0 mismatches |
| 8 | O/U row where xG ≥ 3.0 but KPI says Under | 1,379 rows still exist by design; every one now carries a "Models diverge" explanation |
| 9 | Layout shift (layout-shift observer), view switch + row expand, light and dark | 0.00 |
| 10 | Text contrast for notes, call, legend (light / dark) | ≥ 14:1 / ≥ 14:1 |
| 11 | JS page errors | none |
| 12 | Row height compact vs detailed | 63 px vs 159 px (≈ 2.5× more fixtures per screen) |

Manual, before each release:
- [ ] Odds shown are > 1.00 and belong to the Ensemble tip; "—" appears when no quote is < 24 h old.
- [ ] Bookmaker status line count matches the number of priced rows.
- [ ] Tab through the table with the keyboard: checkbox → expand button; Enter/Space toggles; `aria-expanded` flips.
- [ ] Insight tag links land on the right tab (`#view=predictions&mode=ou|1x2|stats`).
- [ ] After the workflow runs, the Results & accuracy strip numbers equal the Track record page.
- [ ] Never say "value"/"edge" language beside a pick without the "informational only" qualifier.
