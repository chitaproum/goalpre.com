# GoalPre copy edits (26 Dec 2026)

Every string below is live in `app.js` / `index.html`. Each replaces text that contradicted the real math.

## 1. Over/Under tab: one-line summary (always visible)
> **Over/Under 2.5** — will the match have three or more goals (Over) or two or fewer (Under)? Expected goals come from one Poisson baseline shared by all three engines; KPI and Ensemble re-weigh it with form and head-to-head over-rates, so their tips can differ. Differences are flagged in the details row.

Replaces: "KPI and the ensemble share the locally calculated Poisson expected-goals estimate, while the Poisson line may use the saved forecast… Filters use the Poisson baseline." (Untrue as written: the Poisson row and the other two used different Dixon-Coles / plain-Poisson calculations.)

## 2. Agreement legend (always visible)
- 1X2: ★ Low — all three tips differ; ★★ Medium — two agree; ★★★ High — all three agree. Agreement is not a win probability.
- O/U: ★★ Medium — two of three engines agree; ★★★ High — all three agree (with two outcomes, at least two always match). Agreement is not a probability.

## 3. Badges
| Old | New | Why |
|---|---|---|
| "Model insight 44%" (also on O/U tab) | "Ensemble details" + "index 44%" (1X2 only) | The 44% was a 1X2 confidence index shown against the wrong market. |
| "★ Model edge" (gold) | "Gap vs market +6 pts" (neutral, only when \|gap\| ≥ 2 pts and fresh odds exist) | Plain statement of a number; no "value" claim. |
| "Clear value / Slight value / No value" sentences | "Gap vs market: +6 pts (Ensemble probability for the pick minus the bookmaker's margin-free probability; model fair odds ≈ 2.10). Informational only." | Avoids tout-style language; lower AdSense gambling-content risk. |
| "Model confidence: High (62%)" | "1X2 confidence index 62% (high; a ranking aid, not a probability)" | It is 0.65·top + 0.35·top·agreement, not a probability. |

## 4. Bookmaker filter
- Options: "Compare all books (best price)" / "Only: <bookmaker>".
- Status line, best-price mode: "**Odds = reference prices.** Showing the best price found across all N bookmakers returned by API-Football for each match, for comparison only. X of Y listed matches have a quote under 24 h old; "—" means none. GoalPre is not a bookmaker and takes no bets."
- Status line, single-book mode: "**Odds filtered to <name> only.** "—" means that bookmaker has no quote under 24 h old for the match (X of Y listed matches are priced). Switch to "Compare all books" for best prices."

## 5. Data & model scope (under the table)
> **Data & model scope.** Pre-match statistical baseline. Feed: API-Football, updated <UTC timestamp> (flags >2 h as stale). Models use results, form, head-to-head and (when fresh) bookmaker prices. They do not know injuries, line-ups, rotation, weather or motivation, and they are not updated in play. Poisson is the saved pre-match forecast; KPI is a form index; Ensemble = 40% Poisson + 35% KPI + 25% market (53/47 Poisson/KPI without odds). Estimates only — not betting advice. 18+.

## 6. Landing ("How it works")
- Removed: "Every tip on this site is produced by a Poisson statistical model" and "Switch the Data toggle to KPI" (no such toggle exists).
- Added: three engine cards and three collapsible Math & formulas blocks, including the honest note that KPI's Over/Under already contains 25% Poisson (effective Over/Under Ensemble weights ≈ 49% / 26% / 25%).
- Hero tiles renamed "…hit rate · latest rounds"; full-archive numbers live in the new Results & accuracy strip (with sample size) that links to the Track record.
