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
