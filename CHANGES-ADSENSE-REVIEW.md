# Changes made for the AdSense "Low value content" review (23 Nov 2026)

Done in code
- Removed the fake bookmaker offers block and all empty ad placeholders from index.html.
- Added generate_static.py (run by the workflow) so index.html contains real, current predictions without JavaScript; app.js still replaces them on load.
- Hid the "Loading match data" banner unless data is genuinely slow.
- ads.js: consentGranted now defaults to false; added consent.js (simple notice). Replace with a Google-certified CMP before enabling AdSense for EEA/UK.
- Reworded "Betting Tips" titles to "Match Statistics"; "AI consensus" to "ensemble consensus"; published the KPI weights on the page instead of pointing to the README.
- Privacy/Terms dates updated; privacy wording says ads "may" be shown. README renamed to GoalPre. sitemap lastmod refreshed.

Still needs YOU (cannot be done honestly in code)
- Real named authors/reviewers with bios (how-we-write.html says named humans write and review).
- Fresh match-analysis and Insights articles (current previews are dated 26-28 Oct); aim for 15-20 Insights.
- Replace the illustrative Arsenal v Newcastle example with real analysis.
- data.js is ~75 MB; slim it (e.g. only upcoming fixtures + recent history) to improve speed.
- Check the repo is private or contains no secrets; consider removing model-comparison-internal.docx and internal notes from it.
- Get organic traffic/indexing via Search Console, wait a few weeks, then request review.

Bug fix (27 Nov 2026): "Yesterday's Best Choice result"
- fetch_data.py stored the in-play score as the full-time score (fh/fa) for live matches, so a game caught mid-match (e.g. Plzen v Benfica at 1-0) showed as a final result until the next refresh. fh/fa are now set only for finished matches (FT/AET/PEN); live goals stay in currentHome/currentAway.
- app.js: the table now lists only finished matches, and the half-time column reads the correct field (f.ht), so HT scores show.

Trend cards fix (27 Nov 2026): "Top trend matches"
- app.js: trending cards skip outlier fixtures whose projected total exceeds 4.5 goals (raw Poisson blows up on lopsided/small-sample games and ranking by highest probability was picking exactly those). Wording changed from "Lean ... Confidence" to "Model favours ... Model strength"; "Projected goals" is now "Expected goals".
- index.html: removed the inaccurate claim that the cards use "odds"; they use form and league goal averages.
- generate_static.py: same outlier guard for the no-JS trending list.

Trend card links (29 Nov 2026)
- Cards on the home page used to open match-analysis.html (fixed October articles), which never matched the card. Clicking a card now opens that match in the live predictions table (search = home team, day = match day, filters reset).
- match-analysis.html intro rewritten to say these are dated reference write-ups that are not updated after kick-off, and points to the predictions table for current numbers.

Second rejection ("Low value content") - 3 Dec 2026
- New generated, data-driven pages (rebuilt by generate_pages.py on every data update, linked from every footer and the sitemap):
  * track-record.html: honest hit rates and calibration of every saved pre-match Poisson prediction vs real results, by confidence band and league, with baselines.
  * league-stats.html: goals/game, home/draw/away split, Over 2.5 and BTTS rates per league from the last 12 months.
- index.html: "Loading yesterday's results / Loading TOP 20" placeholders now contain real static content (filled by generate_static.py).
- Workflow runs generate_static.py then generate_pages.py before deploy.
- Finding worth knowing: Over/Under 2.5 predictions at 80%+ confidence landed only ~72% (about 12 points overconfident); 1X2 is well calibrated (within ~3 points). Consider recalibrating the O/U probabilities.

Weekly previews + named analysts (3 Dec 2026)
- authors.json: Adrian, Boiko, Daniel, Micini (Expert Analysis). Listed on about.html; how-we-write.html explains automated vs analyst previews.
- generate_previews.py (runs in the data workflow, before the commit step): each ISO week picks up to 6 top trend matches (popular leagues, next 7 days, max 2 per league, outlier totals excluded) and writes preview-<date>-<home>-vs-<away>.html from real data (model view, standings, form, last-5 results, head-to-head, goal profile). After full time the page adds the real result and whether the model's call landed.
- Byline honesty: "Analysis by <name>, Expert Analysis" appears ONLY if commentary/<slug>.txt has a valid author line and 40+ words; otherwise the page says "Automated statistical preview". See commentary/README.md.
- previews-index.json, commentary stubs, match-analysis.html listing and sitemap.xml entries are committed by the workflow.

Today list fix (5 Dec 2026)
- app.js: matches are now grouped into Today/Tomorrow/day pills by the visitor's chosen time zone (the same one used for the kick-off time shown), instead of the data's UTC date. Before, a visitor in UTC+7 saw "06/12 02:45" matches listed under Today 05.12 and lost the evening-UTC matches that are really on their today.
- app.js: a leftover team search (e.g. "Lecce" after clicking a trend card) is cleared when you click Today/Tomorrow/Weekend/Yesterday/a day pill, so the list shows every match again. Trend cards still open their match with the search applied.
- app.js: changing the time zone in Settings reloads the page so the day strip, counts and "today" rebuild.

Cards open the preview article (5 Dec 2026)
- Home "Top trend matches" cards now link to that match's preview article (preview-*.html) when one exists, with a "Read the full preview" line; cards for fixtures without an article still open the predictions table. Fixtures with a published preview are shown first.
- generate_previews.py now keeps 6 UNPLAYED previews available at all times (max 12 new per ISO week) and writes previews-map.js (fixture id -> page) which index.html loads. The workflow ships and commits previews-map.js.
- generate_static.py links the static (no-JS) trend list to the preview pages.
- index.html: app.js cache-buster changed to ?v=20261205a so browsers fetch the new script.

Today list = 11:00 -> 10:59, live and upcoming only (11 Dec 2026)
- app.js: a "football day" now runs from 11:00 to 10:59 the next morning in the visitor's chosen time zone (kick-off times are shown in the same zone). Today, Tomorrow, Yesterday, Weekend and the day pills all use it, so a 02:45 kick-off stays with the previous evening's day.
- Today shows only live and not-yet-played matches (finished games are under Yesterday); anything live right now is always included. The sidebar counters use the same rule. The date label shows the window, e.g. "11.12.2026 · 11:00 11.12 -> 10:59 12.12 · live & upcoming".
- index.html: app.js cache-buster changed to ?v=20261211a.

Preview clarity (15 Dec 2026)
- generate_previews.py: labels now say "(all competitions)" for last-5 tables and goal profile windows, and explain that league form chips come from the standings snapshot and may lag the results. Removes apparent contradictions on preview pages.


## 26 Dec 2026 - UI/math consistency refactor
- One canonical Poisson baseline: KPI and Ensemble reuse the saved forecast (expected goals, score). Numbers move a few points.
- New compact one-line rows with accessible accordion (Compact/Detailed switch, `pb_density`). Detailed view unchanged.
- Badges redefined: "Ensemble details", "index NN%" (1X2 only), neutral "Gap vs market +x pts"; "Models diverge" note.
- Collapsible "How to read this tab" drawer; bookmaker status line; Data & model scope note.
- How it works rebuilt: three engine cards + collapsible Math & formulas; stale text removed.
- Insight cards: tag links deep-link to tabs (`#view=predictions&mode=ou`). Results & accuracy strip written by `generate_pages.py`.
- Added `prototype/`, `qa/`, `docs/`.
