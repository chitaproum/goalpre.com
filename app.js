/* GoalPre - front-end logic with API-Football data.
   Two prediction engines:
   (1) Poisson model (Dixon-Coles corrected) : expected goals from att/def ratings -> score grid with tau adjustment + normalization.
   (2) KPI framework  : stats-weighted confidence index (PDF-style method).
   Model estimates and market odds are not guarantees. No inline event handlers are used;
   everything is wired with addEventListener. */
(function () {
  function startGoalPre() {
  'use strict';
  var DATA = window.DATA || {};
  var AI_INSIGHTS = window.AI_INSIGHTS || {};  // LLM-written per-fixture previews (optional, server-generated)
  var TEAMS = DATA.teams || {};
  var FIXTURES = DATA.fixtures || [];
  var HISTORY = DATA.history || [];
  var LEAGUE_AVG = DATA.leagueAvgGoals || 2.7;
  var HOME_ADV = DATA.homeAdvantage || 1.15;
  var CATALOG = DATA.leagues || DATA.popularLeagues || [];
  var activeLeague = null;
  function teamRating(name) { return ((DATA.teamsByLeague || {})[activeLeague] || TEAMS)[name]; }
  var COUNTRY_LABELS = { 'South-Korea': 'South Korea', 'Czech-Republic': 'Czech Republic', 'Saudi-Arabia': 'Saudi Arabia', 'Costa-Rica': 'Costa Rica', 'Faroe-Islands': 'Faroe Islands', 'Northern-Ireland': 'Northern Ireland', 'South-Africa': 'South Africa' };
  function countryLabel(name) { return COUNTRY_LABELS[name] || name; }

  /* ---------- tiny DOM helpers ---------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function pct(x) { return Math.round(x * 100); }
  function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }

  /* ---------- Poisson engine (Dixon-Coles corrected) ---------- */
  var DC_RHO = -0.13;   // low-score dependency parameter
  var DC_XI  = 0.003;   // time-decay per day (for future parameter fitting)

  function factorial(n) { var f = 1; for (var i = 2; i <= n; i++) f *= i; return f; }
  function poissonPmf(k, lambda) { return Math.pow(lambda, k) * Math.exp(-lambda) / factorial(k); }

  // Dixon-Coles tau correction for low scorelines
  function dcTau(x, y, lambda, mu, rho) {
    if (x === 0 && y === 0) return 1.0 - (lambda * mu * rho);
    if (x === 0 && y === 1) return 1.0 + (lambda * rho);
    if (x === 1 && y === 0) return 1.0 + (mu * rho);
    if (x === 1 && y === 1) return 1.0 - rho;
    return 1.0; // x >= 2 or y >= 2
  }

  // Exponential time-decay weight (for future parameter fitting from historical matches)
  // days = days elapsed since match; xi = decay rate per day
  function dcTimeWeight(days, xi) { return Math.exp(-xi * days); }

  function lambdas(home, away) {
    var h = teamRating(home) || { att: 1, def: 1 };
    var a = teamRating(away) || { att: 1, def: 1 };
    var base = ((DATA.leagueAvgGoalsByLeague || {})[h.league] || LEAGUE_AVG) / 2;
    var lh = h.att * a.def * base * HOME_ADV;
    var la = a.att * h.def * base;
    return { lh: clamp(lh, 0.15, 6), la: clamp(la, 0.15, 6) };
  }

  function predictPoisson(home, away) {
    var L = lambdas(home, away), N = 7, rho = DC_RHO;
    var pH = 0, pD = 0, pA = 0, pOver = 0, total = 0;
    // Track the most likely exact scoreline WITHIN each outcome bucket, so the
    // displayed "predicted score" matches the 1X2 tip instead of always
    // collapsing onto the global mode (which is 1-1 for most balanced games).
    var bHp = 0, bHh = 1, bHa = 0;   // best home-win score
    var bDp = 0, bDh = 1, bDa = 1;   // best draw score
    var bAp = 0, bAh = 0, bAa = 1;   // best away-win score
    for (var i = 0; i <= N; i++) {
      for (var j = 0; j <= N; j++) {
        var p = dcTau(i, j, L.lh, L.la, rho) * poissonPmf(i, L.lh) * poissonPmf(j, L.la);
        // tau can push (0,0) slightly negative for large rho*lambda*mu — clamp to 0
        if (p < 0) p = 0;
        total += p;
        if (i > j) { pH += p; if (p > bHp) { bHp = p; bHh = i; bHa = j; } }
        else if (i === j) { pD += p; if (p > bDp) { bDp = p; bDh = i; bDa = j; } }
        else { pA += p; if (p > bAp) { bAp = p; bAh = i; bAa = j; } }
        if (i + j > 2) pOver += p;
      }
    }
    // Normalize so all outcome probabilities sum strictly to 1.0
    if (total > 0) { pH /= total; pD /= total; pA /= total; pOver /= total; }
    // Pick the predicted scoreline from the most likely outcome's bucket.
    var bh, ba;
    if (pH >= pD && pH >= pA) { bh = bHh; ba = bHa; }
    else if (pA >= pH && pA >= pD) { bh = bAh; ba = bAa; }
    else { bh = bDh; ba = bDa; }
    return {
      pHome: pH, pDraw: pD, pAway: pA,
      scoreH: bh, scoreA: ba,
      expH: L.lh, expA: L.la, expTotal: L.lh + L.la,
      pOver: clamp(pOver, 0.02, 0.98)
    };
  }
  /* ---------- KPI stats (computed from HISTORY) ---------- */
  var _statsCache = null;
  var _statsLeague = null;
  function buildStats() {
    if (_statsCache && _statsLeague === activeLeague) return _statsCache;
    _statsLeague = activeLeague;
    var map = {};
    function ensure(t) {
      if (!map[t]) map[t] = {
        games: [], gf: 0, ga: 0, w: 0, d: 0, l: 0,
        hGames: [], hw: 0, hd: 0, hl: 0,
        aGames: [], aw: 0, ad: 0, al: 0
      };
      return map[t];
    }
    // chronological order (oldest first) so "recent" = tail
    var hist = HISTORY.slice().sort(function (x, y) { return x.date < y.date ? -1 : 1; });
    hist.forEach(function (m) {
      if (activeLeague && m.league !== activeLeague) return;
      var H = ensure(m.home), A = ensure(m.away);
      var res = m.fh > m.fa ? 'H' : (m.fh < m.fa ? 'A' : 'D');
      H.gf += m.fh; H.ga += m.fa; A.gf += m.fa; A.ga += m.fh;
      var hRec = { res: res === 'H' ? 'W' : (res === 'A' ? 'L' : 'D'), gf: m.fh, ga: m.fa, date: m.date, opp: m.away, venue: 'H' };
      var aRec = { res: res === 'A' ? 'W' : (res === 'H' ? 'L' : 'D'), gf: m.fa, ga: m.fh, date: m.date, opp: m.home, venue: 'A' };
      H.games.push(hRec); A.games.push(aRec);
      H.hGames.push(hRec); A.aGames.push(aRec);
      if (res === 'H') { H.w++; H.hw++; A.l++; A.al++; }
      else if (res === 'A') { A.w++; A.aw++; H.l++; H.hl++; }
      else { H.d++; H.hd++; A.d++; A.ad++; }
    });
    _statsCache = map;
    return map;
  }
  function teamStat(t) {
    var m = buildStats()[t];
    if (!m) return null;
    var n = m.games.length || 1;
    return {
      n: m.games.length,
      winRate: m.w / n,
      ppg: (m.w * 3 + m.d) / n,
      aGF: m.gf / n, aGA: m.ga / n,
      net: (m.gf - m.ga) / n,
      overRate: m.games.filter(function (g) { return g.gf + g.ga > 2.5; }).length / n,
      recent6: m.games.slice(-6),
      raw: m
    };
  }
  function venuePPG(t, venue) {
    var m = buildStats()[t]; if (!m) return null;
    var g = venue === 'H' ? m.hGames : m.aGames;
    if (!g.length) return null;
    var pts = g.reduce(function (s, x) { return s + (x.res === 'W' ? 3 : x.res === 'D' ? 1 : 0); }, 0);
    return { ppg: pts / g.length, winRate: g.filter(function (x) { return x.res === 'W'; }).length / g.length, n: g.length };
  }
  function h2h(home, away) {
    var ids = [teamRating(home) && teamRating(home).id, teamRating(away) && teamRating(away).id].sort(function(a,b){return a-b;}).join('-');
    var rows = (DATA.demo === false ? ((DATA.h2h || {})[ids] || []) : HISTORY).filter(function (m) {
      return (m.home === home && m.away === away) || (m.home === away && m.away === home);
    }).sort(function (x, y) { return x.date < y.date ? 1 : -1; });
    var hp = 0, ap = 0;
    rows.forEach(function (m) {
      var hs = m.home === home ? m.fh : m.fa, as = m.home === home ? m.fa : m.fh;
      if (hs > as) hp += 3; else if (hs < as) ap += 3; else { hp++; ap++; }
    });
    return { rows: rows, hp: hp, ap: ap, n: rows.length };
  }

  /* ---------- KPI engine (reviewed & updated) ----------
     Two separate, transparent weighting frameworks whose weights each sum to 1:
       (A) WIN prediction  — 8 team-strength KPIs -> per-team score -> 1X2.
       (B) OVER 2.5 goals  — 10 goal-environment KPIs -> match P(Over 2.5).
     Hard yes/no thresholds from the source tables (e.g. "AGF > 1.80",
     "AGA > 1.50") are implemented as SMOOTH ramps centred on the threshold,
     so a team on 1.99 vs 2.01 is not flipped from 0 to full credit (avoids a
     cliff / knife-edge). One correction was applied: in the Over-2.5 table the
     venue "Defensive Tightness (AGA < 0.80)" row rewards Over when defences are
     TIGHT, which is backwards — leaky defences (high AGA) produce goals. It is
     reimplemented as "Defensive Leakiness" (high combined AGA favours Over),
     consistent with the "Overall AGA > 1.50" row in the same table. */

  // (A) WIN prediction KPI weights (sum = 1.00).
  var KPI_WIN_WEIGHTS = {
    venueWin: 0.20,      // Venue-specific win rate (home W% at home vs away W% away)
    venueAppg: 0.15,     // Points-per-game at the relevant venue
    overallWin: 0.12,    // Overall season win rate
    recentForm: 0.17,    // Recent 6-match form (points-based: W% + unbeaten credit)
    h2hDom: 0.10,        // Head-to-head dominance in recent meetings
    lossAvoid: 0.10,     // Venue loss avoidance (1 - L%)
    net: 0.09,           // Net goal differential margin (AGF - AGA)
    overallAppg: 0.07    // Overall APPG level
  };
  // (B) OVER 2.5 goals KPI weights (sum = 1.00).
  var KPI_OVER_WEIGHTS = {
    combVenueOver: 0.20, // Combined Over-2.5 % (home team at home + away team away)
    overallOver: 0.08,   // Overall Over-2.5 % (both teams)
    pace: 0.15,          // Combined goal pace / total AG+ (AGF+AGA of both)
    recentOver: 0.11,    // Recent 6-match Over-2.5 frequency
    h2hOver: 0.10,       // Head-to-head Over-2.5 rate
    atkPower: 0.08,      // Venue attacking power (home & away AGF vs 1.80)
    leaky: 0.08,         // Venue defensive leakiness (home & away AGA high)  [corrected]
    atkOverall: 0.05,    // Overall AGF vs 2.00
    defOverall: 0.05,    // Overall AGA vs 1.50 (leaky = more goals)
    recentBtts: 0.10     // Recent 6-match both-teams-scoring trend
  };

  function _norm(x, lo, hi) { return clamp((x - lo) / (hi - lo), 0, 1); }
  // Smooth 0..1 ramp: 0.5 at the threshold, saturating within +/- width.
  function _ramp(x, center, width) { return clamp(0.5 + (x - center) / width, 0, 1); }
  function _form(games) {
    if (!games.length) return 0.5;
    return games.reduce(function (t, g) { return t + (g.res === 'W' ? 3 : g.res === 'D' ? 1 : 0); }, 0) / (3 * games.length);
  }
  function _overRate(games) {
    if (!games.length) return 0.5;
    return games.filter(function (g) { return g.gf + g.ga > 2.5; }).length / games.length;
  }
  function _bttsRate(games) {
    if (!games.length) return 0.5;
    return games.filter(function (g) { return g.gf > 0 && g.ga > 0; }).length / games.length;
  }
  function _avgKey(games, key) {
    if (!games.length) return null;
    return games.reduce(function (t, g) { return t + g[key]; }, 0) / games.length;
  }

  // (A) Per-team WIN score in [0,1] from the 8 weighted KPIs.
  function winScore(stat, venue, dominance) {
    var games = stat ? (venue === 'H' ? stat.raw.hGames : stat.raw.aGames) : [];
    var n = games.length;
    var venueWins = n ? games.filter(function (g) { return g.res === 'W'; }).length / n : 0.5;
    var venueLoss = n ? games.filter(function (g) { return g.res === 'L'; }).length / n : 0.5;
    var venuePts = n ? games.reduce(function (t, g) { return t + (g.res === 'W' ? 3 : g.res === 'D' ? 1 : 0); }, 0) / n : (stat ? stat.ppg : 1.0);
    // Recent form blends points-based form with an unbeaten-rate credit.
    var r6 = stat ? stat.recent6 : [];
    var unbeaten = r6.length ? r6.filter(function (g) { return g.res !== 'L'; }).length / r6.length : 0.5;
    var recentForm = clamp(0.65 * _form(r6) + 0.35 * unbeaten, 0, 1);
    var c = {
      venueWin: venueWins,
      venueAppg: clamp(venuePts / 3, 0, 1),
      overallWin: stat ? stat.winRate : 0.5,
      recentForm: recentForm,
      h2hDom: dominance,
      lossAvoid: n ? 1 - venueLoss : 0.5,
      net: stat ? _norm(stat.net, -2, 2) : 0.5,
      overallAppg: stat ? clamp(stat.ppg / 3, 0, 1) : 0.5
    };
    var score = 0; for (var k in KPI_WIN_WEIGHTS) score += KPI_WIN_WEIGHTS[k] * c[k];
    return { score: score, components: c };
  }

  // (B) Match-level P(Over 2.5) in [0,1] from the 10 weighted KPIs.
  function overScore(hs, as, h2hRows) {
    var hHome = hs ? hs.raw.hGames : [];   // home team's HOME matches
    var aAway = as ? as.raw.aGames : [];   // away team's AWAY matches
    var hVenueAGF = _avgKey(hHome, 'gf'), aVenueAGF = _avgKey(aAway, 'gf');
    var hVenueAGA = _avgKey(hHome, 'ga'), aVenueAGA = _avgKey(aAway, 'ga');
    var pace = (hs ? hs.aGF + hs.aGA : 2.6) + (as ? as.aGF + as.aGA : 2.6);
    var h2hOver = h2hRows && h2hRows.length
      ? h2hRows.filter(function (m) { return (m.fh + m.fa) > 2.5; }).length / h2hRows.length : 0.5;
    var c = {
      combVenueOver: (_overRate(hHome) + _overRate(aAway)) / 2,
      overallOver: ((hs ? hs.overRate : 0.5) + (as ? as.overRate : 0.5)) / 2,
      pace: _ramp(pace, 5.2, 2.0),
      recentOver: (_overRate(hs ? hs.recent6 : []) + _overRate(as ? as.recent6 : [])) / 2,
      h2hOver: h2hOver,
      atkPower: (_ramp(hVenueAGF == null ? 1.4 : hVenueAGF, 1.80, 0.9) + _ramp(aVenueAGF == null ? 1.2 : aVenueAGF, 1.80, 0.9)) / 2,
      leaky: (_ramp(hVenueAGA == null ? 1.1 : hVenueAGA, 1.30, 0.9) + _ramp(aVenueAGA == null ? 1.3 : aVenueAGA, 1.30, 0.9)) / 2,
      atkOverall: (_ramp(hs ? hs.aGF : 1.4, 2.00, 0.9) + _ramp(as ? as.aGF : 1.2, 2.00, 0.9)) / 2,
      defOverall: (_ramp(hs ? hs.aGA : 1.1, 1.50, 0.9) + _ramp(as ? as.aGA : 1.3, 1.50, 0.9)) / 2,
      recentBtts: (_bttsRate(hs ? hs.recent6 : []) + _bttsRate(as ? as.recent6 : [])) / 2
    };
    var p = 0; for (var k in KPI_OVER_WEIGHTS) p += KPI_OVER_WEIGHTS[k] * c[k];
    return { p: clamp(p, 0.02, 0.98), components: c };
  }

  // Canonical Poisson baseline for a fixture: the forecast saved before kick-off (the one the
  // Track record page scores) when it exists, otherwise the in-browser Dixon-Coles fallback.
  // KPI and Ensemble build on this SAME object, so Exp. goals and the Poisson leg of the
  // blend are identical to what the Poisson line shows.
  function poissonBase(home, away, f) {
    return (f && f.prediction && f.prediction.pHome != null) ? f.prediction : predictPoisson(home, away);
  }
  function predictKpi(home, away, f) {
    var model = poissonBase(home, away, f); // shared Poisson score and expected-goals baseline
    var hs = teamStat(home), as = teamStat(away), hh = h2h(home, away);
    var h2hTot = hh.hp + hh.ap;
    var hH2H = h2hTot ? hh.hp / h2hTot : 0.5;
    var aH2H = h2hTot ? hh.ap / h2hTot : 0.5;
    // (A) WIN framework -> 1X2
    var hWin = winScore(hs, 'H', hH2H), aWin = winScore(as, 'A', aH2H);
    var hConf = hWin.score, aConf = aWin.score;
    var closeness = 1 - clamp(Math.abs(hConf - aConf) / 0.5, 0, 1);
    var pDraw = clamp(0.08 + (0.34 - 0.08) * closeness, 0.08, 0.34);
    var rem = 1 - pDraw, tot = hConf + aConf;
    var pHome = rem * (tot > 0 ? hConf / tot : 0.5);
    var pAway = rem * (tot > 0 ? aConf / tot : 0.5);
    // (B) OVER 2.5 framework -> P(Over), lightly stabilised with the Poisson model.
    var over = overScore(hs, as, hh.rows);
    var pOver = clamp(0.75 * over.p + 0.25 * model.pOver, 0.02, 0.98);
    return {
      pHome: pHome, pDraw: pDraw, pAway: pAway,
      scoreH: model.scoreH, scoreA: model.scoreA,
      expH: model.expH, expA: model.expA, expTotal: model.expTotal,
      pOver: pOver,
      _kpi: {
        version: 'kpi-v3-dual-framework',
        winWeights: KPI_WIN_WEIGHTS, overWeights: KPI_OVER_WEIGHTS,
        hConf: hConf, aConf: aConf, hH2H: hH2H, aH2H: aH2H, h2hN: hh.n,
        overP: over.p,
        homeWinComponents: hWin.components, awayWinComponents: aWin.components,
        overComponents: over.components
      }
    };
  }

  /* ---------- AI Consensus engine ----------
     Blends the Poisson (Dixon-Coles) model, the KPI stats model and the live
     de-margined market odds into one consensus probability, measures the value
     edge (model vs market) and writes a plain-English model insight.
     100% client-side — no API key, no backend, GitHub-Pages safe. */
  var AI_W = { poisson: 0.40, kpi: 0.35, market: 0.25 };

  // De-margined (overround-removed) market-implied 1X2 probabilities, or null.
  function marketImplied1x2(f) {
    if (!f || !f.odds) return null;
    var h = oddsQuote(f, '1x2', '1'), d = oddsQuote(f, '1x2', 'X'), a = oddsQuote(f, '1x2', '2');
    if (!h || !d || !a) return null;
    var ih = 1 / h.value, id = 1 / d.value, ia = 1 / a.value, s = ih + id + ia;
    if (!(s > 0)) return null;
    return { pHome: ih / s, pDraw: id / s, pAway: ia / s };
  }
  // De-margined market-implied P(Over 2.5), or null.
  function marketImpliedOu(f) {
    if (!f || !f.odds) return null;
    var o = oddsQuote(f, 'ou', 'over'), u = oddsQuote(f, 'ou', 'under');
    if (!o || !u) return null;
    var io = 1 / o.value, iu = 1 / u.value, s = io + iu;
    if (!(s > 0)) return null;
    return io / s;
  }
  // Weighted blend of 1X2 probability sets, renormalized to sum to 1.
  function blend1x2(parts) {
    var tw = 0, h = 0, d = 0, a = 0;
    parts.forEach(function (x) { tw += x.w; h += x.w * x.pHome; d += x.w * x.pDraw; a += x.w * x.pAway; });
    if (tw <= 0) return null;
    h /= tw; d /= tw; a /= tw;
    var s = h + d + a;
    return s > 0 ? { pHome: h / s, pDraw: d / s, pAway: a / s } : null;
  }

  function predictAi(home, away, f) {
    var pois = poissonBase(home, away, f);
    var kpi = predictKpi(home, away, f);
    var mkt = f ? marketImplied1x2(f) : null;
    var mktOver = f ? marketImpliedOu(f) : null;

    var parts = [
      { w: AI_W.poisson, pHome: pois.pHome, pDraw: pois.pDraw, pAway: pois.pAway },
      { w: AI_W.kpi,     pHome: kpi.pHome,  pDraw: kpi.pDraw,  pAway: kpi.pAway }
    ];
    if (mkt) parts.push({ w: AI_W.market, pHome: mkt.pHome, pDraw: mkt.pDraw, pAway: mkt.pAway });
    var cons = blend1x2(parts) || { pHome: pois.pHome, pDraw: pois.pDraw, pAway: pois.pAway };

    var ouParts = [{ w: AI_W.poisson, v: pois.pOver }, { w: AI_W.kpi, v: kpi.pOver }];
    if (mktOver != null) ouParts.push({ w: AI_W.market, v: mktOver });
    var owt = 0, osum = 0;
    ouParts.forEach(function (x) { owt += x.w; osum += x.w * x.v; });
    var pOver = clamp(owt > 0 ? osum / owt : pois.pOver, 0.02, 0.98);

    // Model agreement between Poisson and KPI (0..1): 1 = identical distribution.
    var agree1 = clamp(1 - (Math.abs(pois.pHome - kpi.pHome) + Math.abs(pois.pDraw - kpi.pDraw) + Math.abs(pois.pAway - kpi.pAway)) / 2, 0, 1);
    var top = Math.max(cons.pHome, cons.pDraw, cons.pAway);
    var confidence = clamp(0.65 * top + 0.35 * (top * agree1), 0, 1);

    var pickKey = cons.pHome >= cons.pDraw && cons.pHome >= cons.pAway ? '1'
                : (cons.pAway >= cons.pHome && cons.pAway >= cons.pDraw ? '2' : 'X');
    var pickProb = pickKey === '1' ? cons.pHome : pickKey === '2' ? cons.pAway : cons.pDraw;
    var edge = null, fairOdds = pickProb > 0 ? 1 / pickProb : null;
    if (mkt) {
      var mktProb = pickKey === '1' ? mkt.pHome : pickKey === '2' ? mkt.pAway : mkt.pDraw;
      edge = pickProb - mktProb;
    }

    return {
      pHome: cons.pHome, pDraw: cons.pDraw, pAway: cons.pAway,
      scoreH: pois.scoreH, scoreA: pois.scoreA,
      expH: pois.expH, expA: pois.expA, expTotal: pois.expTotal,
      pOver: pOver,
      _ai: {
        confidence: confidence, agreement: agree1, edge: edge, fairOdds: fairOdds,
        pickKey: pickKey, hasMarket: !!mkt, hasMarketOu: mktOver != null
      }
    };
  }

  // Plain-English AI insight for a match. Prefers the server-side LLM-written
  // preview (window.AI_INSIGHTS, generated at update time with the key kept
  // server-side) when available, and always falls back to the deterministic,
  // in-browser text so the site works even without the LLM step.
  function aiInsightText(f, p, market, lean) {
    var ai = p._ai || {}, home = f.home, away = f.away, out = [];
    var llm = f && f.id != null ? AI_INSIGHTS[String(f.id)] : null;
    if (llm && llm.text) {
      out.push(llm.text);
      if (lean) return out.join(' ');
      if (market !== 'ou') {
        var lconf = ai.confidence != null ? ai.confidence : 0.5;
        out.push('1X2 confidence index ' + pct(lconf) + '% (a ranking aid, not a probability).');
      }
      out.push('Model estimate, not betting advice.');
      return out.join(' ');
    }
    if (market === 'ou') {
      var over = p.pOver >= 0.5;
      var ouProb = over ? p.pOver : 1 - p.pOver;
      out.push('The ensemble consensus leans ' + (over ? 'Over 2.5 goals' : 'Under 2.5 goals') + ' at ' + pct(ouProb)
        + '%, from an expected ' + p.expTotal.toFixed(2) + ' total goals (' + home + ' ' + p.expH.toFixed(2) + ', ' + away + ' ' + p.expA.toFixed(2) + ').');
    } else {
      var k = ai.pickKey || bestKey(p);
      var pickLabel = k === '1' ? home + ' to win' : k === '2' ? away + ' to win' : 'a draw';
      var pp = k === '1' ? p.pHome : k === '2' ? p.pAway : p.pDraw;
      out.push('Ensemble consensus favours ' + pickLabel + ' at ' + pct(pp) + '%, blending the Poisson, KPI and market signals. Most likely score ' + p.scoreH + '\u2013' + p.scoreA + '.');
    }
    if (!lean && ai.agreement != null && market !== 'ou') {
      out.push(ai.agreement >= 0.8 ? 'Poisson and KPI strongly agree on the 1X2 call.'
        : ai.agreement >= 0.6 ? 'Poisson and KPI broadly agree on the 1X2 call.'
        : 'Poisson and KPI partly disagree on the 1X2 call.');
    }
    if (lean) return out.join(' ');
    if (market !== 'ou' && ai.hasMarket && ai.edge != null) {
      var e = ai.edge, pts = Math.round(e * 100);
      out.push('Gap vs market: ' + (pts > 0 ? '+' : '') + pts + ' pts (Ensemble probability for the pick minus the bookmaker\u2019s margin-free probability'
        + (ai.fairOdds ? '; model fair odds \u2248 ' + ai.fairOdds.toFixed(2) : '') + '). Informational only.');
    } else if (market !== 'ou') {
      out.push('No fresh market odds, so no gap vs market can be shown for this pick.');
    }
    if (market !== 'ou') {
      var conf = ai.confidence != null ? ai.confidence : 0.5;
      out.push('1X2 confidence index ' + pct(conf) + '% (' + (conf >= 0.62 ? 'high' : conf >= 0.5 ? 'medium' : 'low') + '; a ranking aid, not a probability).');
    }
    return out.join(' ');
  }

  // Extra block injected into the Match cell when the AI engine is active:
  // a confidence pill, an optional value flag and an expandable AI insight.
  function aiRowExtra(f, p, market) {
    if (!p || !p._ai) return '';
    var ai = p._ai, conf = ai.confidence != null ? ai.confidence : 0;
    var tag = conf >= 0.62 ? 'high' : conf >= 0.5 ? 'med' : 'low';
    var valueFlag = (market !== 'ou' && ai.hasMarket && ai.edge != null && Math.abs(ai.edge) >= 0.02)
      ? '<span class="ai-value" title="Ensemble probability for its pick minus the bookmaker\u2019s margin-free probability. Informational only.">Gap vs market ' + signedPts(ai.edge) + '</span>' : '';
    var confChip = market !== 'ou'
      ? '<span class="ai-conf ai-' + tag + '" title="1X2 confidence index: a ranking aid, not a probability">index ' + pct(conf) + '%</span>' : '';
    return '<div class="ai-badges"><details class="ai-insight"><summary>Ensemble details '
      + confChip + valueFlag + '</summary>'
      + '<p>' + esc(aiInsightText(f, p, market)) + '</p></details></div>';
  }

  function predict(home, away, league, f) {
    activeLeague = league || null;
    if (state.engine === 'ai') return predictAi(home, away, f);
    return state.engine === 'random' ? predictKpi(home, away, f) : poissonBase(home, away, f);
  }
  /* ---------- state ---------- */
  var state = {
    mode: '1x2',        // 1x2 | ou | stats | selection
    engine: 'poisson',  // poisson | random(KPI) | ai(AI consensus)
    league: 'all',
    tip: 'all',
    minProb: 0,
    search: '',
    country: 'all',
    period: 'today',    // today | live | tomorrow | weekend | yesterday | all | top | day
    day: null,          // 'YYYY-MM-DD' when period === 'day'
    selection: {}       // key -> true
  };
  function fxKey(f) { return f.home + '|' + f.away + '|' + f.date; }

  /* ---------- date periods (sidebar + Featured matches strip) ---------- */
  var TOP_MIN = 60;       // "TOP predictions" = best 1X2 probability >= this %
  var LIVE_MINUTES = 110; // a match counts as live for this long after kick-off
  function p2(n) { return (n < 10 ? '0' : '') + n; }
  function isoDate(d) { return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()); }
  function parseDay(s) { var a = s.split('-'); return new Date(+a[0], +a[1] - 1, +a[2]); }
  function addDays(s, n) { var d = parseDay(s); d.setDate(d.getDate() + n); return isoDate(d); }
  // Visitor's chosen display time zone (Settings). Read straight from storage because
  // dayOf() is first used before userSettings is initialised further down.
  function tzSetting() {
    try { return localStorage.getItem('pb_tz') || 'default'; } catch (e) { return 'default'; }
  }
  // A "football day" runs from DAY_START_HOUR (11:00) to 10:59 the next morning, in the
  // time zone the visitor sees kick-off times in. So "Today" is 11:00 today -> 10:00
  // tomorrow, and late-night matches stay with the day they belong to.
  var DAY_START_HOUR = 11;
  var _partFmt = {};
  function wallMs(date, tz) {   // wall-clock time in tz, expressed as a UTC timestamp
    var fmt = _partFmt[tz] || (_partFmt[tz] = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz === 'local' ? undefined : tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
    var o = {};
    fmt.formatToParts(date).forEach(function (x) { o[x.type] = x.value; });
    return Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour % 24, +o.minute);
  }
  function footballDay(ms) { return new Date(ms - DAY_START_HOUR * 3600000).toISOString().slice(0, 10); }
  function dayOf(f) {
    var tz = tzSetting();
    var c = f._dk;
    if (c && c.tz === tz) return c.d;
    var ms = null;
    try {
      if (tz !== 'default' && f.kickoffUtc) {
        var t = new Date(f.kickoffUtc);
        if (!isNaN(t.getTime())) ms = wallMs(t, tz);
      }
      if (ms === null) {   // data's own time zone: use the wall-clock string as given
        var m = /(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(f.date));
        if (m) ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
      }
    } catch (e) {}
    var d = ms === null ? String(f.date).slice(0, 10) : footballDay(ms);
    f._dk = { tz: tz, d: d };
    return d;
  }
  function showDay(s) { var a = s.split('-'); return a[2] + '.' + a[1] + '.' + a[0]; }
  var REAL_TODAY = (function () {
    var tz = tzSetting();
    try { return footballDay(tz === 'default' ? Date.now() : wallMs(new Date(), tz)); } catch (e) {}
    return isoDate(new Date());
  })();
  /* "Today" always follows the visitor's real clock, so the Today panel stops
     showing matches that have already been played once the data snapshot ages.
     The data is refreshed a few times a day by the workflow; between refreshes
     we still want the calendar to be right.

     Rule: use the real date. Only fall back to the snapshot's own date when the
     feed has clearly not caught up with the clock yet (an old snapshot whose
     fixtures all sit in the past would otherwise leave every panel empty).
     Static demo data keeps the old behaviour (first fixture day) so the page
     is never empty. */
  var REF = (function () {
    if (DATA.demo !== false) {
      var days = FIXTURES.map(dayOf).sort(), near = [];
      for (var i = -2; i <= 2; i++) near.push(addDays(REAL_TODAY, i));
      if (days.some(function (d) { return near.indexOf(d) !== -1; })) return REAL_TODAY;
      return days[0] || REAL_TODAY;
    }
    var all = FIXTURES.map(dayOf).sort();
    var first = all[0], last = all[all.length - 1];
    if (!first) return REAL_TODAY;
    // If the real date falls inside the snapshot window, or the snapshot still
    // has fixtures ahead of us, trust the real clock.
    if (REAL_TODAY >= first && REAL_TODAY <= last) return REAL_TODAY;
    if (last > REAL_TODAY) return REAL_TODAY;
    // Snapshot is entirely in the past (stale feed): keep the clock only if
    // there is still something unplayed today, otherwise pin to the snapshot's
    // own "today" so the day strip and Today panel remain meaningful.
    var todayPlayed = FIXTURES.some(function (f) {
      return dayOf(f) === REAL_TODAY && !matchFinished(f);
    });
    if (todayPlayed) return REAL_TODAY;
    return DATA.today || first;
  })();
  // Reference "today" string used for hero counters and the Today day-pill.
  // (Was referenced by init() but never defined, which threw a ReferenceError
  //  and aborted init() before any buttons/menus/tabs got their click handlers.)
  function todayStr() { return REF; }
  function weekendRange() {
    var dow = parseDay(REF).getDay();            // 0 Sun .. 6 Sat
    // Always the UPCOMING weekend, never the one that has already passed:
    //   Mon–Fri -> this week's coming Saturday;
    //   Saturday -> today (Sat) + tomorrow (Sun);
    //   Sunday   -> NEXT week's Saturday (this weekend's Saturday is already over).
    var sat = dow === 6 ? REF : (dow === 0 ? addDays(REF, 6) : addDays(REF, 6 - dow));
    return [sat, addDays(sat, 1)];
  }
  function allRange() {
    var days = FIXTURES.map(dayOf).sort();
    return [days[0] || REF, days[days.length - 1] || REF];
  }
  function isLive(f) {
    if (f.status) return f.live === true;
    if (f.live === true) return true;
    if (REF !== REAL_TODAY) return false;        // demo dates: nothing is really live
    var t = String(f.date).split(' ')[1];
    if (!t) return false;
    var a = String(f.date).slice(0, 10).split('-'), h = t.split(':');
    var ko = new Date(+a[0], +a[1] - 1, +a[2], +h[0], +h[1]).getTime();
    var diff = (Date.now() - ko) / 60000;
    return diff >= 0 && diff <= LIVE_MINUTES;
  }
  function periodRange(period, day) {
    switch (period) {
      case 'tomorrow':  return [addDays(REF, 1), addDays(REF, 1)];
      case 'yesterday': return [addDays(REF, -1), addDays(REF, -1)];
      case 'weekend':   return weekendRange();
      case 'all': case 'top': return allRange();
      case 'day':       return [day, day];
      default:          return [REF, REF];       // today, live
    }
  }
  function inPeriod(f, p, period, day) {
    if (period === 'live') return isLive(f);
    if (period === 'top') return Math.max(p.pHome, p.pDraw, p.pAway) * 100 >= TOP_MIN;
    if (period === 'all') return true;
    if (period === 'today' && isLive(f)) return true;   // anything live right now belongs on Today
    var r = periodRange(period, day), d = dayOf(f);
    if (!(d >= r[0] && d <= r[1])) return false;
    // Today shows only what is live or still to be played; finished games live under Yesterday.
    if (period === 'today' && matchFinished(f) && !isLive(f)) return false;
    return true;
  }
  function matchesPeriod(f, p) { return inPeriod(f, p, state.period, state.day); }
  function currentDay() {
    switch (state.period) {
      case 'today': return REF;
      case 'tomorrow': return addDays(REF, 1);
      case 'yesterday': return addDays(REF, -1);
      case 'day': return state.day;
      default: return null;
    }
  }
  function clearSearch() { state.search = ''; var sb = $('#searchBox'); if (sb) sb.value = ''; }
  function setPeriod(period, keepSearch) { if (!keepSearch) clearSearch(); state.period = period; state.day = null; renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
 }
  function setDay(d, keepSearch) {
    if (d === REF) { setPeriod('today', keepSearch); return; }
    if (d === addDays(REF, 1)) { setPeriod('tomorrow', keepSearch); return; }
    if (d === addDays(REF, -1)) { setPeriod('yesterday', keepSearch); return; }
    if (!keepSearch) clearSearch();
    state.period = 'day'; state.day = d; renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }

  }
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function buildDayStrip() {
    var el = $('#dayStrip');
    if (!el) return;
    var html = '';
    for (var i = -2; i <= 2; i++) {
      var d = addDays(REF, i);
      html += '<button type="button" class="day-pill" data-day="' + d + '" title="' + showDay(d) + '">'
        + (i === 0 ? 'Today' : DOW[parseDay(d).getDay()]) + '</button>';
    }
    el.innerHTML = html;
    el.addEventListener('click', function (e) {
      var b = e.target.closest('.day-pill');
      if (b) setDay(b.getAttribute('data-day'));
    });
  }
  function syncPeriodUI() {
    var cd = currentDay();
    $all('.day-pill').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-day') === cd); });
    $all('.side-item[data-period]').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-period') === state.period);
    });
    var r = periodRange(state.period, state.day), dr = $('#dateRange');
    if (dr) {
      dr.textContent = (r[0] === r[1] || showDay(r[0]) === showDay(r[1])) ? showDay(r[0]) : showDay(r[0]) + ' - ' + showDay(r[1]);
      // Make the window explicit: a football day is 11:00 -> 10:59 next morning.
      if (['today', 'tomorrow', 'yesterday', 'day'].indexOf(state.period) >= 0) {
        var nx = addDays(r[0], 1), win = '11:00 ' + showDay(r[0]).slice(0, 5) + ' \u2192 10:59 ' + showDay(nx).slice(0, 5);
        dr.textContent += ' \u00b7 ' + win + (state.period === 'today' ? ' \u00b7 live & upcoming' : '');
      }
    }
    var counts = { today: 0, live: 0, tomorrow: 0, weekend: 0, yesterday: 0, all: 0 };
    FIXTURES.forEach(function (f) {
      var p = (state.engine === 'poisson' && f.prediction ? f.prediction : predict(f.home, f.away, f.league, f));
      Object.keys(counts).forEach(function (k) { if (inPeriod(f, p, k)) counts[k]++; });
    });
    Object.keys(counts).forEach(function (k) {
      var c = $('[data-period="' + k + '"] .cnt');
      if (!c) return;
      c.textContent = counts[k];
      c.hidden = counts[k] === 0;
    });
  }

  /* ---------- table headers per mode ---------- */
  var HEADS = {
    '1x2': '<tr><th class="col-pick">Pick</th><th class="col-date">Date</th><th class="col-league">League</th>'
      + '<th class="col-match">Match</th><th class="col-live">Result/Live</th><th>1</th><th>X</th><th>2</th><th>Tip</th><th>Score</th><th title="Decimal bookmaker odds for each method’s tip">Coef.</th></tr>',
    'ou': '<tr><th class="col-pick">Pick</th><th class="col-date">Date</th><th class="col-league">League</th>'
      + '<th class="col-match">Match</th><th class="col-live">Result/Live</th><th>Exp. goals</th><th>Over 2.5</th><th>Under 2.5</th><th>Tip</th><th title="Decimal bookmaker odds for the displayed tip">Coef.</th></tr>',
    'stats': '<tr><th>Date</th><th class="col-league">League</th><th class="col-match">Match</th>'
      + '<th>Exp. H</th><th>Exp. A</th><th>Exp. total</th><th>Score</th><th>Over 2.5</th></tr>',
    'selection': '<tr><th class="col-date">Date</th><th class="col-league">League</th><th class="col-match">Match</th>'
      + '<th class="col-prob">Probabilities</th><th>Tip</th><th>Score</th><th></th></tr>'
  };

  /* ---------- Editorial intros per prediction section ----------
     Original human-written context so each section explains what the numbers
     mean and how to read them, rather than presenting a bare table. Plain
     markup only (no inline handlers). */
  function predIntroHtml(mode) {
    if (mode === '1x2') {
      return '<p class="pi-summary"><strong>1 X 2</strong> \u2014 each engine\u2019s chance of a home win (1), draw (X) or away win (2). The three figures add to 100% (rounding aside); the highest is the tip.</p>';
    }
    if (mode === 'ou') {
      return '<p class="pi-summary"><strong>Over/Under 2.5</strong> \u2014 will the match have three or more goals (Over) or two or fewer (Under)? Expected goals come from one Poisson baseline shared by all three engines; KPI and Ensemble re-weigh it with form and head-to-head over-rates, so their tips can differ. Differences are flagged in the details row.</p>';
    }
    if (mode === 'stats') {
      return '<p class="pi-summary"><strong>Stats</strong> \u2014 the form behind the tips: projected goals, most likely score and expandable season table, last-six, home/away and head-to-head records.</p>';
    }
    if (mode === 'selection') {
      return '<p class="pi-summary"><strong>Your Selection</strong> \u2014 tick predictions to collect them here and review them side by side. Model estimates only, not betting advice.</p>';
    }
    return '';
  }
  function predDrawerHtml(mode) {
    var avg = (Math.round((LEAGUE_AVG || 2.7) * 100) / 100).toFixed(2);
    var engines = '<h3>Three engines, one baseline</h3><ul>'
      + '<li><strong>Poisson</strong> \u2014 attack and defence strengths from goals scored and conceded give each side\u2019s expected goals; a score matrix turns them into 1/X/2, the most likely score and Over/Under 2.5. This is the pre-match forecast we save and score on the <a href="track-record.html">Track record</a> page.</li>'
      + '<li><strong>KPI</strong> \u2014 a weighted form index, not a goals model. 1X2: venue win rate 20%, recent form 17%, venue points per game 15%, overall win rate 12%, head-to-head 10%, venue loss avoidance 10%, goal difference 9%, points per game 7%. Over 2.5 uses ten goal-pattern measures, blended 75% KPI + 25% Poisson. KPI reuses the Poisson expected goals and score.</li>'
      + '<li><strong>Ensemble</strong> \u2014 40% Poisson + 35% KPI + 25% margin-free bookmaker odds. With no fresh odds the weights re-balance to Poisson 53% and KPI 47%. Filters and Your Selection use the Poisson baseline.</li></ul>';
    var badges = '<h3>What each badge means</h3><dl class="how-badges">'
      + '<dt>\u2605 Agree n/3</dt><dd>How many engines give the same tip. Stars show agreement, not a win probability.</dd>'
      + '<dt>P \u00b7 K \u00b7 E chips</dt><dd>The tip of Poisson, KPI and Ensemble on one line. Hover a chip for its probability.</dd>'
      + '<dt>Ensemble call + bar</dt><dd>The Ensemble\u2019s tip and its probability for that tip. The bar splits 100% across the outcomes.</dd>'
      + '<dt>Odds</dt><dd>Reference price for the Ensemble tip: best price across all bookmakers returned, or only the bookmaker you filtered to. For comparison only; quotes older than ' + Number((DATA.oddsConfig || {}).maxDisplayAgeHours || 24) + ' h are hidden.</dd>'
      + '<dt>Gap vs market (details)</dt><dd>Ensemble probability for its 1X2 pick minus the bookmaker\u2019s margin-free probability. Shown only when fresh odds exist. Informational, not a recommendation.</dd>'
      + '<dt>Confidence index (details)</dt><dd>A 1X2 ranking aid: 65% of the top outcome\u2019s probability + 35% of it scaled by how closely Poisson and KPI agree. It is not a probability.</dd></dl>';
    var body = '';
    if (mode === '1x2') {
      body = '<p>A home win is 1, a draw is X and an away win is 2. Each engine\u2019s three probabilities add to 100%; displayed percentages can differ by a point from rounding. The highlighted figure is that engine\u2019s most likely result and the tip repeats it.</p>'
        + engines + badges
        + '<p class="pi-note">Draws are the hardest outcome to call, so even a leading draw probability rarely passes 40%. Treat a gap of a few points against the bookmaker\u2019s price as noise, not a signal.</p>';
    } else if (mode === 'ou') {
      body = '<p><strong>Over 2.5</strong> needs three or more goals; <strong>Under 2.5</strong> needs two or fewer. The 2.5 line is the market standard because it splits a typical match almost in half; across the fixtures in this dataset the average is about <strong>' + avg + ' goals</strong> per game.</p>'
        + '<h3>Reading the numbers</h3><ul>'
        + '<li><strong>Expected goals</strong> is one number per match: the Poisson baseline\u2019s projected total. All three engines use it, so it is shown once, in the details row.</li>'
        + '<li><strong>Over/Under %</strong> is calculated differently per engine. Poisson: from the score matrix. KPI: 75% weighted over-index + 25% Poisson. Ensemble: 40% Poisson + 35% KPI + 25% margin-free Over/Under 2.5 odds.</li>'
        + '<li><strong>Why can KPI say Under when expected goals look high?</strong> KPI measures how often these teams\u2019 matches have actually gone Over (venue, recent and head-to-head over-rates, goal pace, attack and defence leakiness). When that disagrees with the expected-goals number, the row is marked \u201cModels diverge\u201d and explained \u2014 it is a different-inputs signal, not a calculation error.</li></ul>'
        + engines + badges
        + '<p class="pi-note">Goal totals swing on team news \u2014 a missing striker or a rested defence can move a projection after it is published. Check the Stats tab for each side\u2019s recent scoring before trusting a line.</p>';
    } else if (mode === 'stats') {
      body = '<p>Every prediction is only as good as the form underneath it. Each row carries projected goals for the home side, the away side and the match total, plus the most likely scoreline. <strong>Click any row</strong> to expand season table position, last-six form, separate home and away records, and head-to-head history.</p>'
        + '<p>Use it as a sanity check: a side tipped to win that has lost its last four away and sits mid-table deserves caution.</p>'
        + '<p class="pi-note">Form figures come from completed matches in the dataset, so early-season and lower-division samples are small \u2014 read them as a trend, not a guarantee.</p>';
    } else if (mode === 'selection') {
      body = '<p>Tick the checkbox on any prediction and it collects here. Combining several tips into one accumulator multiplies the odds but also the risk: every leg has to land, so the chance of the whole slip winning falls fast with each selection you add.</p>'
        + '<p>Compare each pick\u2019s model probability with its price, lean on the Stats tab for the shakier legs, keep the slip short, and export it to PDF to keep a record.</p>'
        + '<p class="pi-note">Model estimates for information only, not betting advice. Odds change, no outcome is guaranteed, and you should only stake what you can afford to lose. 18+ \u2014 please gamble responsibly.</p>';
    }
    return '<details class="how-drawer"' + (howOpen ? ' open' : '') + '><summary><span>How to read this tab</span><span class="how-hint">engines, badges and formulas</span></summary><div class="how-body">' + body + '</div></details>';
  }
  var howOpen = (function () { try { return localStorage.getItem('pb_how_open') === '1'; } catch (e) { return false; } })();

  function renderPredIntro(mode) {
    var el = $('#predIntro');
    if (!el) return;
    var legend = '';
    if (mode === '1x2') legend = '<p class="confidence-legend"><strong>Agreement:</strong> \u2605 Low \u2014 all three tips differ; \u2605\u2605 Medium \u2014 two agree; \u2605\u2605\u2605 High \u2014 all three agree. Agreement is not a win probability.</p>';
    if (mode === 'ou') legend = '<p class="confidence-legend"><strong>Agreement:</strong> \u2605\u2605 Medium \u2014 two of three engines agree; \u2605\u2605\u2605 High \u2014 all three agree (with two outcomes, at least two always match). Agreement is not a probability.</p>';
    el.innerHTML = predIntroHtml(mode) + legend + predDrawerHtml(mode);
    var dr = el.querySelector('details.how-drawer');
    if (dr) dr.addEventListener('toggle', function () { howOpen = dr.open; try { localStorage.setItem('pb_how_open', howOpen ? '1' : '0'); } catch (e) {} });
    var il = el.querySelector('.inline-link[data-view]');
    if (il) il.addEventListener('click', function () { showView(il.getAttribute('data-view')); });
  }

  // Ad placeholders removed for AdSense re-approval. Kept as a no-op so any
  // caller stays harmless; re-introduce real ad markup only after approval.
  function adRowHtml(cols) {
    return '';
  }

  // Offset (ms) of a named IANA zone from UTC at a given instant: wallclock - utc.
  function zoneOffsetMs(instantMs, tzName) {
    var dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tzName, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    var map = {};
    dtf.formatToParts(new Date(instantMs)).forEach(function (p) {
      if (p.type !== 'literal') map[p.type] = p.value;
    });
    var hour = map.hour === '24' ? 0 : +map.hour;
    var asUTC = Date.UTC(+map.year, +map.month - 1, +map.day, hour, +map.minute, +map.second);
    return asUTC - instantMs;
  }
  // Interpret a stored "YYYY-MM-DD HH:MM" wall-clock string expressed in the
  // data's base timezone (DATA.timezone) and return the matching UTC instant.
  // Used only as a fallback when a fixture has no explicit kickoffUtc.
  function baseZoneToDate(str) {
    var m = String(str).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    if (!m) { var g = new Date(str); return isNaN(g.getTime()) ? null : g; }
    var utcGuess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    var baseTz = DATA.timezone || 'UTC';
    if (baseTz === 'UTC') return new Date(utcGuess);
    try { return new Date(utcGuess - zoneOffsetMs(utcGuess, baseTz)); }
    catch (e) { return new Date(utcGuess); }
  }
  function fmtDate(d, utcIso) {
    if (!d) return '<span class="date-cell"><b>—</b></span>';
    var str = String(d);

    if (userSettings.timezone !== 'default') {
      try {
        // Prefer the authoritative UTC kickoff instant; otherwise interpret the
        // stored string as the data's base timezone (NOT blindly as UTC).
        var parsed = utcIso ? new Date(utcIso) : null;
        if (!parsed || isNaN(parsed.getTime())) parsed = baseZoneToDate(str);
        if (parsed && !isNaN(parsed.getTime())) {
          var tzOpt = userSettings.timezone === 'local' ? undefined : userSettings.timezone;
          var dFmt = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: '2-digit', timeZone: tzOpt });
          var tFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tzOpt });
          return '<span class="date-cell"><b>' + esc(dFmt.format(parsed)) + '</b><span class="time">' + esc(tFmt.format(parsed)) + '</span></span>';
        }
      } catch (e) {}
    }

    var parts2 = str.split(' ');
    var dd = parts2[0] ? parts2[0].slice(5) : '';
    return '<span class="date-cell"><b>' + esc(dd.split('-').reverse().join('/')) + '</b>'
      + (parts2[1] ? '<span class="time">' + esc(parts2[1]) + '</span>' : '') + '</span>';
  }
  function initials(name) {
    var w = String(name).replace(/\./g, '').split(/\s+/).filter(Boolean);
    return (w.length > 1 ? w[0].charAt(0) + w[1].charAt(0) : String(name).slice(0, 2)).toUpperCase();
  }
  function matchCell(f) {
    return '<div class="match-cell">'
      + '<span class="mc-team"><span class="crest" aria-hidden="true">' + esc(initials(f.home)) + '</span>' + esc(f.home) + '</span>'
      + '<span class="mc-team"><span class="crest" aria-hidden="true">' + esc(initials(f.away)) + '</span>' + esc(f.away) + '</span>'
      + '<span class="mc-meta"><span class="mc-date">' + fmtDate(f.date, f.kickoffUtc) + '</span></span>'
      + '<span class="mc-league">' + esc(f.league) + '</span></div>';
  }
  // Result / Live cell: final score for finished games, live score + clock for
  // in-play games, and a neutral dash for matches that have not kicked off.
  function resultLiveCell(f) {
    var hasScore = f && f.currentHome != null && f.currentAway != null;
    if (f && f.live && hasScore) {
      var el = f.elapsed != null ? ' ' + esc(f.elapsed) + "'" : '';
      return '<span class="rl rl-live"><span class="rl-score">' + esc(f.currentHome) + '\u2013' + esc(f.currentAway) + '</span>'
        + '<span class="rl-clk">' + (f.status ? esc(f.status) : 'LIVE') + el + '</span></span>';
    }
    if (f && f.status && f.status !== 'NS' && hasScore) {
      return '<span class="rl rl-final"><span class="rl-score">' + esc(f.currentHome) + '\u2013' + esc(f.currentAway) + '</span>'
        + '<span class="rl-clk">' + esc(f.status) + '</span></span>';
    }
    return '<span class="rl rl-pending">\u2013</span>';
  }
  function bestKey(p) {
    if (p.pHome >= p.pDraw && p.pHome >= p.pAway) return '1';
    if (p.pAway >= p.pHome && p.pAway >= p.pDraw) return '2';
    return 'X';
  }
  function probCell(val, key, best) {
    return '<span class="prob ' + (key === best ? 'best-' + best : '') + '">' + pct(val) + '<span class="pct-sym">%</span>'
      + '<span class="bar" style="width:' + Math.max(6, pct(val)) + '%"></span></span>';
  }
  function tipBadge(key) {
    var cls = key === '1' ? 't1' : key === '2' ? 't2' : 'tX';
    return '<span class="tip ' + cls + '">' + key + '</span>';
  }

  /* Decimal bookmaker odds: separate from the model probability. */
  var selectedBookmaker = String((DATA.oddsConfig || {}).defaultBookmaker || 'best');
  function oddsQuote(f, market, outcome) {
    if (f.status !== 'NS' || !f.odds || Date.parse(f.kickoffUtc) <= Date.now()) return null;
    var maxAge = Number((DATA.oddsConfig || {}).maxDisplayAgeHours || 24) * 3600000;
    var fetched = Date.parse(f.odds.fetchedAt), updated = Date.parse(f.odds.providerUpdatedAt || f.odds.fetchedAt);
    if (!isFinite(fetched) || !isFinite(updated) || Date.now()-fetched > maxAge || Date.now()-updated > maxAge) return null;
    var best = null;
    (f.odds.bookmakers || []).forEach(function (b) {
      if (selectedBookmaker !== 'best' && String(b.id) !== selectedBookmaker) return;
      var value = Number(((b.markets || {})[market] || {})[outcome]);
      if (isFinite(value) && value > 1 && (!best || value > best.value)) best = {value:value, name:b.name, updated:f.odds.providerUpdatedAt || f.odds.fetchedAt, cached:f.odds.cached};
    });
    return best;
  }
  
  var userSettings = {
    timezone: localStorage.getItem('pb_tz') || 'default',
    oddsFormat: localStorage.getItem('pb_odds_fmt') || 'decimal'
  };

  function decToFractional(dec) {
    if (!dec || dec <= 1) return '—';
    var val = dec - 1;
    var bestN = 1, bestD = 1, minDiff = 999;
    for (var d = 1; d <= 20; d++) {
      var n = Math.round(val * d);
      var diff = Math.abs(val - (n / d));
      if (diff < minDiff) {
        minDiff = diff;
        bestN = n;
        bestD = d;
      }
    }
    return bestN + '/' + bestD;
  }

  function decToAmerican(dec) {
    if (!dec || dec <= 1) return '—';
    if (dec >= 2.0) {
      return '+' + Math.round((dec - 1) * 100);
    } else {
      return '-' + Math.round(100 / (dec - 1));
    }
  }

  function formatOddsVal(dec) {
    if (dec == null || isNaN(dec) || dec <= 0) return '—';
    var fmt = userSettings.oddsFormat;
    if (fmt === 'fractional') return decToFractional(dec);
    if (fmt === 'american') return decToAmerican(dec);
    if (fmt === 'prob') return (100 / dec).toFixed(1) + '%';
    return Number(dec).toFixed(2);
  }

  function oddsCell(f, market, tip) {
    var q = oddsQuote(f, market, tip);
    if (!q) return '<td class="col-odds"><span class="odds-missing" title="No recent pre-match odds available from the selected bookmaker">—</span></td>';
    var title = 'Decimal market odds for the tip. ' + q.name + '. Provider update: ' + q.updated + '. Implied probability: ' + (100/q.value).toFixed(1) + '% (includes bookmaker margin). ' + (q.cached ? 'Cached quote. ' : '') + 'Not a guaranteed result.';
    var keys = market === '1x2' ? ['1','X','2'] : ['over','under'];
    var detail = keys.map(function (key) {
      var x = oddsQuote(f, market, key), label = key === 'over' ? 'Over 2.5' : key === 'under' ? 'Under 2.5' : key;
      return '<span>' + label + ': <b>' + (x ? x.value.toFixed(2) : '—') + '</b>' + (x ? ' · ' + esc(x.name) : '') + '</span>';
    }).join('');
    return '<td class="col-odds"><span class="odds-badge" title="' + esc(title) + '">' + q.value.toFixed(2) + '</span><small class="odds-book">' + esc(q.name) + '</small><details class="odds-detail"><summary>Market odds</summary>' + detail + '<small>Updated: ' + esc(q.updated) + '</small></details></td>';
  }
  function initBookmakers() {
    var el = $('#bookmakerFilter'); if (!el) return;
    var names = {};
    FIXTURES.forEach(function (f) { ((f.odds || {}).bookmakers || []).forEach(function (b) { names[String(b.id)] = b.name; }); });
    el.innerHTML = '<option value="best">Compare all books (best price)</option>' + Object.keys(names).sort(function (a,b) { return names[a].localeCompare(names[b]); }).map(function (id) { return '<option value="' + esc(id) + '">Only: ' + esc(names[id]) + '</option>'; }).join('');
    if (selectedBookmaker !== 'best' && !names[selectedBookmaker]) selectedBookmaker = 'best';
    el.value = selectedBookmaker;
    el.addEventListener('change', function () { selectedBookmaker = el.value; renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
 });
  }

  /* ---------- row builders per mode ---------- */
  // Compare the existing engines without changing their calculations.
  var comparisonCache = {};
  function comparisonModels(f) {
    var key = fxKey(f) + '|' + selectedBookmaker;
    if (comparisonCache[key]) return comparisonCache[key];
    activeLeague = f.league;
    return comparisonCache[key] = [
      {name: 'Poisson', cls: 'poisson', p: f.prediction || predictPoisson(f.home, f.away)},
      {name: 'KPI', cls: 'kpi', p: predictKpi(f.home, f.away, f)},
      {name: 'Ensemble', cls: 'ai', p: predictAi(f.home, f.away, f)}
    ];
  }
  // Stars measure agreement of the three selected outcomes, not win probability.
  function methodAgreement(keys) {
    if (keys.length !== 3 || keys.some(function (k) { return k == null; })) return null;
    var counts = {}, max = 0;
    keys.forEach(function (k) { counts[k] = (counts[k] || 0) + 1; max = Math.max(max, counts[k]); });
    return {stars: max, level: max === 3 ? 'High' : max === 2 ? 'Medium' : 'Low', keys: keys};
  }
  function agreementBadge(keys) {
    var rating = methodAgreement(keys);
    if (!rating) return '<span class="method-confidence confidence-unavailable">Agreement unavailable</span>';
    var stars = new Array(rating.stars + 1).join('★');
    var detail = 'Model agreement: ' + rating.level + '. Poisson: ' + keys[0] + '; KPI: ' + keys[1] + '; Ensemble: ' + keys[2] + '. Stars indicate agreement, not a calibrated winning probability or guarantee.';
    return '<span class="method-confidence confidence-' + rating.level.toLowerCase() + '" title="' + esc(detail) + '" aria-label="' + esc(detail) + '">'
      + '<span class="confidence-stars" aria-hidden="true">' + stars + '</span>'
      + '<span class="confidence-label">' + rating.level + ' · ' + rating.stars + '/3 agree</span></span>';
  }
  function comparisonConfidence(models, market) {
    return agreementBadge(models.map(function (m) { return market === 'ou' ? (m.p.pOver >= 0.5 ? 'Over 2.5' : 'Under 2.5') : bestKey(m.p); }));
  }
  function comparisonStack(models, cls, make) {
    return '<td class="cmp-col ' + cls + '"><div class="cmp-stack">' + models.map(function (m) {
      return '<div class="cmp-line cmp-' + m.cls + '" data-method="' + m.name + '">' + make(m.p, m) + '</div>';
    }).join('') + '</div></td>';
  }
  /* ---------- Compact matchday rows (default density) ----------
     One line per fixture: the Ensemble verdict, the three engines' tips as chips and an
     agreement rating. The full Poisson / KPI / Ensemble numbers sit in an accessible
     accordion (button + aria-expanded) under each row. Same engines, same numbers as the
     Detailed view - only the layout differs. */
  var density = (function () {
    try { return localStorage.getItem('pb_density') === 'detailed' ? 'detailed' : 'compact'; } catch (e) { return 'compact'; }
  })();
  var HEAD_COMPACT = '<tr><th class="cx-pick"><span class="sr-only">Pick</span></th><th class="cx-time">Time</th><th class="cx-lg">League</th>'
    + '<th class="cx-match">Match</th><th class="cx-ens" title="Ensemble probability of its own tip">Ensemble call</th>'
    + '<th class="cx-eng" title="Tip of each engine: Poisson, KPI, Ensemble">P · K · E tips</th>'
    + '<th class="cx-agree" title="How many of the three engines give the same tip">Agree</th>'
    + '<th class="cx-odds" title="Reference price for the Ensemble tip (best available or the selected bookmaker)">Odds</th><th class="cx-tg"><span class="sr-only">Details</span></th></tr>';

  function engineTip(p, market) {
    if (market === 'ou') {
      var over = p.pOver >= 0.5;
      return { key: over ? 'over' : 'under', label: over ? 'Over 2.5' : 'Under 2.5', short: over ? 'O' : 'U', prob: over ? p.pOver : 1 - p.pOver };
    }
    var k = bestKey(p);
    return { key: k, label: k === '1' ? 'Home win' : k === '2' ? 'Away win' : 'Draw', short: k, prob: k === '1' ? p.pHome : k === '2' ? p.pAway : p.pDraw };
  }
  function signedPts(x) { var v = Math.round(x * 100); return (v > 0 ? '+' : '') + v + ' pts'; }

  function cxBar(p, market) {
    if (market === 'ou') {
      return '<span class="cx-bar" aria-hidden="true"><i class="o" style="width:' + pct(p.pOver) + '%"></i><i class="u" style="width:' + (100 - pct(p.pOver)) + '%"></i></span>';
    }
    var h = pct(p.pHome), d = pct(p.pDraw);
    return '<span class="cx-bar" aria-hidden="true"><i class="h" style="width:' + h + '%"></i><i class="d" style="width:' + d + '%"></i><i class="a" style="width:' + Math.max(0, 100 - h - d) + '%"></i></span>';
  }
  function cxDivergenceNote(f, models, market, tips) {
    var keys = tips.map(function (t) { return t.key; });
    if (keys[0] === keys[1] && keys[1] === keys[2]) return '';
    var names = ['Poisson', 'KPI', 'Ensemble'], parts = tips.map(function (t, i) { return names[i] + ' ' + t.label + ' ' + pct(t.prob) + '%'; });
    var out = '<p class="cx-note cx-diverge"><strong>Models diverge:</strong> ' + esc(parts.join(' \u00b7 ')) + '. ';
    if (market === 'ou') {
      out += 'Poisson reads the expected-goals baseline (' + models[0].p.expTotal.toFixed(2) + ' goals). KPI scores how often these teams\u2019 matches actually go Over (venue, recent and head-to-head over-rates, goal pace, attack and defence leakiness; 75% KPI + 25% Poisson). '
        + 'A KPI tip that points the other way from the expected-goals number is a different-inputs signal, not a calculation error. The Ensemble then blends both.';
    } else {
      out += 'Poisson ranks teams on goals scored and conceded; KPI ranks them on win rate, venue and recent form, head-to-head and points per game. The Ensemble blends both with the market when fresh odds exist.';
    }
    return out + '</p>';
  }
  function cxEngineTable(f, models, market) {
    var head, rows;
    if (market === 'ou') {
      head = '<tr><th scope="col">Engine</th><th scope="col">Over 2.5</th><th scope="col">Under 2.5</th><th scope="col">Tip</th><th scope="col">Odds</th></tr>';
      rows = models.map(function (m) {
        var t = engineTip(m.p, 'ou'), q = oddsQuote(f, 'ou', t.key);
        return '<tr class="cx-e-' + m.cls + '"><th scope="row">' + m.name + '</th><td>' + pct(m.p.pOver) + '%</td><td>' + pct(1 - m.p.pOver) + '%</td>'
          + '<td><span class="ou ' + t.key + '">' + t.label + '</span></td><td>' + (q ? '<span class="odds-badge" title="' + esc(q.name) + '">' + formatOddsVal(q.value) + '</span>' : '<span class="odds-missing">\u2014</span>') + '</td></tr>';
      }).join('');
    } else {
      head = '<tr><th scope="col">Engine</th><th scope="col">1</th><th scope="col">X</th><th scope="col">2</th><th scope="col">Tip</th><th scope="col">Score</th><th scope="col">Odds</th></tr>';
      rows = models.map(function (m) {
        var k = bestKey(m.p), q = oddsQuote(f, '1x2', k);
        return '<tr class="cx-e-' + m.cls + '"><th scope="row">' + m.name + '</th><td>' + pct(m.p.pHome) + '%</td><td>' + pct(m.p.pDraw) + '%</td><td>' + pct(m.p.pAway) + '%</td>'
          + '<td>' + tipBadge(k) + '</td><td><span class="score">' + m.p.scoreH + '-' + m.p.scoreA + '</span></td>'
          + '<td>' + (q ? '<span class="odds-badge" title="' + esc(q.name) + '">' + formatOddsVal(q.value) + '</span>' : '<span class="odds-missing">\u2014</span>') + '</td></tr>';
      }).join('');
    }
    return '<table class="cx-engines"><caption class="sr-only">Poisson, KPI and Ensemble figures for ' + esc(f.home) + ' v ' + esc(f.away) + '</caption><thead>' + head + '</thead><tbody>' + rows + '</tbody></table>';
  }
  function cxDetailHtml(f, models, market, tips) {
    var base = models[0].p, ens = models[2].p, ai = ens._ai || {};
    var xg = '<p class="cx-note"><strong>Expected goals ' + base.expTotal.toFixed(2) + '</strong> (' + esc(f.home) + ' ' + base.expH.toFixed(2) + ' \u00b7 ' + esc(f.away) + ' ' + base.expA.toFixed(2)
      + ') \u2014 the Poisson baseline, shared by all three engines. Most likely score ' + base.scoreH + '\u2013' + base.scoreA + '.</p>';
    var gap = '';
    if (market !== 'ou' && ai.hasMarket && ai.edge != null) {
      gap = '<p class="cx-note"><strong>Gap vs market ' + signedPts(ai.edge) + '</strong> \u2014 Ensemble probability for its pick minus the bookmaker\u2019s margin-free implied probability'
        + (ai.fairOdds ? ' (model fair odds \u2248 ' + ai.fairOdds.toFixed(2) + ')' : '') + '. Informational only; it is not a recommendation.</p>';
    } else if (market === 'ou' && ai.hasMarketOu) {
      gap = '<p class="cx-note">The Ensemble includes the margin-free market probability for Over/Under 2.5 as 25% of its blend.</p>';
    } else {
      gap = '<p class="cx-note">No fresh bookmaker odds for this match, so the Ensemble blends Poisson and KPI only (re-weighted 53% / 47%).</p>';
    }
    var conf = ai.confidence != null ? ai.confidence : 0;
    var ci = '<p class="cx-note"><strong>Confidence index ' + pct(conf) + '%</strong> (' + (conf >= 0.62 ? 'high' : conf >= 0.5 ? 'medium' : 'low')
      + ') \u2014 a ranking aid for 1X2: 65% of the top outcome\u2019s probability plus 35% of it scaled by how closely Poisson and KPI agree. It is not a win probability.</p>';
    return '<div class="cx-detail-inner">' + cxEngineTable(f, models, market) + xg + cxDivergenceNote(f, models, market, tips) + gap
      + (market === 'ou' ? '' : ci) + '<p class="cx-note cx-insight">' + esc(aiInsightText(f, ens, market, true)) + '</p></div>';
  }
  function rowCompact(f, market, idx) {
    var k = fxKey(f), checked = state.selection[k] ? ' checked' : '';
    var models = comparisonModels(f);
    var tips = models.map(function (m) { return engineTip(m.p, market); });
    var ens = tips[2], ensP = models[2].p;
    var keys = tips.map(function (t) { return market === 'ou' ? t.label : t.key; });
    var rating = methodAgreement(keys);
    var chips = tips.map(function (t, i) {
      var cls = market === 'ou' ? 'cxc-' + t.key : (t.key === '1' ? 'cxc-h' : t.key === '2' ? 'cxc-a' : 'cxc-d');
      var nm = ['Poisson', 'KPI', 'Ensemble'][i];
      return '<span class="cx-chip ' + cls + '" title="' + esc(nm + ': ' + t.label + ' ' + pct(t.prob) + '%') + '" aria-label="' + esc(nm + ': ' + t.label + ' ' + pct(t.prob) + '%') + '"><b aria-hidden="true">' + 'PKE'.charAt(i) + '</b>' + esc(t.short) + '</span>';
    }).join('');
    var q = oddsQuote(f, market === 'ou' ? 'ou' : '1x2', ens.key);
    var live = (f.status && f.status !== 'NS') ? '<span class="cx-live">' + resultLiveCell(f) + '</span>' : '';
    var id = 'cxd-' + market + '-' + idx;
    var agreeTxt = rating ? rating.stars + '/3' : '\u2013';
    var agreeTip = rating ? 'Model agreement: ' + rating.level + ' (' + rating.stars + ' of 3 engines give the same tip). Not a probability.' : 'Agreement unavailable';
    var main = '<tr class="cx-row" data-detail="' + id + '">'
      + '<td class="cx-pick"><input type="checkbox" class="pick-cb" data-key="' + esc(k) + '"' + checked + ' aria-label="Add ' + esc(f.home + ' v ' + f.away) + ' to selection"></td>'
      + '<td class="cx-time">' + fmtDate(f.date, f.kickoffUtc) + '</td>'
      + '<td class="cx-lg">' + renderLeagueBadge(f) + '</td>'
      + '<td class="cx-match"><span class="cx-teams"><b>' + esc(f.home) + '</b><i>v</i><b>' + esc(f.away) + '</b></span>' + live + '</td>'
      + '<td class="cx-ens">' + cxBar(ensP, market) + '<span class="cx-call"><b>' + esc(market === 'ou' ? ens.label : (ens.key === '1' ? '1 \u00b7 ' + f.home : ens.key === '2' ? '2 \u00b7 ' + f.away : 'X \u00b7 Draw')) + '</b> ' + pct(ens.prob) + '%</span></td>'
      + '<td class="cx-eng"><span class="cx-chips">' + chips + '</span></td>'
      + '<td class="cx-agree"><span class="method-confidence confidence-' + (rating ? rating.level.toLowerCase() : 'unavailable') + '" title="' + esc(agreeTip) + '" aria-label="' + esc(agreeTip) + '"><span class="confidence-stars" aria-hidden="true">' + (rating ? new Array(rating.stars + 1).join('\u2605') : '') + '</span><span class="confidence-label">' + agreeTxt + '</span></span></td>'
      + '<td class="cx-odds">' + (q ? '<span class="odds-badge" title="' + esc(q.name + ': ' + ens.label) + '">' + formatOddsVal(q.value) + '</span><small class="odds-book">' + esc(q.name) + '</small>' : '<span class="odds-missing" title="No fresh pre-match quote from the selected source">\u2014</span>') + '</td>'
      + '<td class="cx-tg"><button type="button" class="cx-toggle" aria-expanded="false" aria-controls="' + id + '" aria-label="Show Poisson, KPI and Ensemble details for ' + esc(f.home + ' v ' + f.away) + '"><svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false"><path d="M5 7.5l5 5 5-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button></td></tr>';
    var detail = '<tr class="cx-detail" id="' + id + '" hidden><td colspan="9">' + cxDetailHtml(f, models, market, tips) + '</td></tr>';
    return main + detail;
  }
  function toggleCx(tr) {
    var d = document.getElementById(tr.getAttribute('data-detail')); if (!d) return;
    var open = d.hidden; d.hidden = !open; tr.classList.toggle('open', open);
    var b = tr.querySelector('.cx-toggle'); if (b) b.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  function setDensity(v) {
    density = v === 'detailed' ? 'detailed' : 'compact';
    try { localStorage.setItem('pb_density', density); } catch (e) {}
    $all('[data-density]').forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-density') === density ? 'true' : 'false'); });
    renderPredictions();
  }

  function row1x2(f, p) {
    var k = fxKey(f), checked = state.selection[k] ? ' checked' : '';
    var models = comparisonModels(f);
    return '<tr class="comparison-row">'
      + '<td class="col-pick"><input type="checkbox" class="pick-cb" data-key="' + esc(k) + '"' + checked + ' aria-label="Add to selection"></td>'
      + '<td class="col-date">' + fmtDate(f.date, f.kickoffUtc) + '</td>'
      + '<td class="col-league">' + renderLeagueBadge(f) + '</td>'
      + '<td class="col-match">' + matchCell(f) + comparisonConfidence(models, '1x2') + aiRowExtra(f, models[2].p, '1x2') + '</td>'
      + '<td class="col-live">' + resultLiveCell(f) + '</td>'
      + comparisonStack(models, 'col-method', function (p, m) { return '<span class="method-label">' + m.name + '</span>'; })
      + comparisonStack(models, 'cmp-home', function (p) { return probCell(p.pHome, '1', bestKey(p)); })
      + comparisonStack(models, 'cmp-draw', function (p) { return probCell(p.pDraw, 'X', bestKey(p)); })
      + comparisonStack(models, 'cmp-away', function (p) { return probCell(p.pAway, '2', bestKey(p)); })
      + comparisonStack(models, 'cmp-tip', function (p) { return tipBadge(bestKey(p)); })
      + comparisonStack(models, 'cmp-score', function (p) { return '<span class="score">' + p.scoreH + '-' + p.scoreA + '</span>'; })
      + comparisonStack(models, 'col-odds cmp-odds', function (p) {
          var q = oddsQuote(f, '1x2', bestKey(p));
          return q ? '<span class="odds-badge" title="' + esc(q.name + ': market odds for ' + bestKey(p)) + '">' + formatOddsVal(q.value) + '</span>' : '<span class="odds-missing" title="No recent pre-match odds available">—</span>';
        }) + '</tr>';
  }
  function rowOu(f, p) {
    var k = fxKey(f), checked = state.selection[k] ? ' checked' : '';
    var models = comparisonModels(f);
    return '<tr class="comparison-row ou-comparison-row">'
      + '<td class="col-pick"><input type="checkbox" class="pick-cb" data-key="' + esc(k) + '"' + checked + ' aria-label="Add to selection"></td>'
      + '<td class="col-date">' + fmtDate(f.date, f.kickoffUtc) + '</td>'
      + '<td class="col-league">' + renderLeagueBadge(f) + '</td>'
      + '<td class="col-match">' + matchCell(f) + comparisonConfidence(models, 'ou') + aiRowExtra(f, models[2].p, 'ou') + '</td>'
      + '<td class="col-live">' + resultLiveCell(f) + '</td>'
      + comparisonStack(models, 'col-method', function (p, m) { return '<span class="method-label">' + m.name + '</span>'; })
      + comparisonStack(models, 'cmp-exp', function (p) { return '<span class="score" title="KPI and the ensemble use the locally calculated Poisson expected-goals estimate; the saved Poisson forecast can differ.">' + p.expTotal.toFixed(2) + '</span>'; })
      + comparisonStack(models, 'cmp-over', function (p) { return '<span class="ou over">' + pct(p.pOver) + '<span class="pct-sym">%</span></span>'; })
      + comparisonStack(models, 'cmp-under', function (p) { return '<span class="ou under">' + pct(1 - p.pOver) + '<span class="pct-sym">%</span></span>'; })
      + comparisonStack(models, 'cmp-outip', function (p) {
          var tip = p.pOver >= 0.5 ? 'over' : 'under';
          return '<span class="ou ' + tip + '">' + (tip === 'over' ? 'Over 2.5' : 'Under 2.5') + '</span>';
        })
      + comparisonStack(models, 'col-odds cmp-ouodds', function (p) {
          var tip = p.pOver >= 0.5 ? 'over' : 'under', q = oddsQuote(f, 'ou', tip);
          return q ? '<span class="odds-badge" title="' + esc(q.name + ': market odds for ' + tip + ' 2.5') + '">' + formatOddsVal(q.value) + '</span>' : '<span class="odds-missing" title="No recent pre-match odds available">—</span>';
        }) + '</tr>';
  }
  function rowStats(f, p, idx) {
    return '<tr class="stats-row" data-idx="' + idx + '" tabindex="0" aria-expanded="false">'
      + '<td class="col-date">' + fmtDate(f.date, f.kickoffUtc) + '</td>'
      + '<td class="col-league">' + renderLeagueBadge(f) + '</td>'
      + '<td class="col-match"><span class="exp-caret">&#9662;</span><span class="sr-match">' + esc(f.home) + ' v ' + esc(f.away) + '</span></td>'
      + '<td><span class="sr-num">' + p.expH.toFixed(2) + '</span></td>'
      + '<td><span class="sr-num">' + p.expA.toFixed(2) + '</span></td>'
      + '<td><span class="sr-num sr-tot">' + p.expTotal.toFixed(2) + '</span></td>'
      + '<td><span class="score">' + p.scoreH + ':' + p.scoreA + '</span></td>'
      + '<td><span class="ou over">' + pct(p.pOver) + '%</span></td>'
      + '</tr>';
  }
  /* ---------- Stats detail panel ----------
     Season tables, last-6 form, home/away form and head-to-head, all computed
     in the browser from DATA.matches (falls back to DATA.history). */
  var MATCHES = (DATA.matches && DATA.matches.length ? DATA.matches : HISTORY).slice()
    .sort(function (x, y) { return x.date < y.date ? -1 : (x.date > y.date ? 1 : 0); });
  var CODES = {
    'Man City': 'MCI', 'Arsenal': 'ARS', 'Liverpool': 'LIV', 'Tottenham': 'TOT', 'Chelsea': 'CHE',
    'Man United': 'MUN', 'Brighton': 'BHA', 'Everton': 'EVE', 'Burnley': 'BUR', 'Sheffield Utd': 'SHU',
    'Real Madrid': 'RMA', 'Barcelona': 'BAR', 'Atletico': 'ATM', 'Girona': 'GIR', 'Sevilla': 'SEV',
    'Getafe': 'GET', 'Cadiz': 'CAD', 'Almeria': 'ALM', 'Inter': 'INT', 'Juventus': 'JUV',
    'Milan': 'MIL', 'Napoli': 'NAP', 'Roma': 'ROM', 'Lazio': 'LAZ', 'Salernitana': 'SAL', 'Empoli': 'EMP'
  };
  function teamCode(t) {
    return CODES[t] || String(t).replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase();
  }
  
  /* ---------- Compact League & Country Badging ---------- */
  var COUNTRY_DATA = {
    'England': { iso: 'gb-eng', code: 'En', flag: '🏴󠁧󠁢󠁥󠁮󠁧󠁿', icon: 'GB' },
    'Spain': { iso: 'es', code: 'Es', flag: '🇪🇸', icon: 'ES' },
    'Italy': { iso: 'it', code: 'It', flag: '🇮🇹', icon: 'IT' },
    'Germany': { iso: 'de', code: 'De', flag: '🇩🇪', icon: 'DE' },
    'France': { iso: 'fr', code: 'Fr', flag: '🇫🇷', icon: 'FR' },
    'Netherlands': { iso: 'nl', code: 'Nl', flag: '🇳🇱', icon: 'NL' },
    'Portugal': { iso: 'pt', code: 'Pt', flag: '🇵🇹', icon: 'PT' },
    'Argentina': { iso: 'ar', code: 'Ar', flag: '🇦🇷', icon: 'AR' },
    'Australia': { iso: 'au', code: 'Au', flag: '🇦🇺', icon: 'AU' },
    'Austria': { iso: 'at', code: 'At', flag: '🇦🇹', icon: 'AT' },
    'Belarus': { iso: 'by', code: 'By', flag: '🇧🇾', icon: 'BY' },
    'Belgium': { iso: 'be', code: 'Be', flag: '🇧🇪', icon: 'BE' },
    'Brazil': { iso: 'br', code: 'Br', flag: '🇧🇷', icon: 'BR' },
    'Bulgaria': { iso: 'bg', code: 'Bg', flag: '🇧🇬', icon: 'BG' },
    'Canada': { iso: 'ca', code: 'Ca', flag: '🇨🇦', icon: 'CA' },
    'Chile': { iso: 'cl', code: 'Cl', flag: '🇨🇱', icon: 'CL' },
    'China': { iso: 'cn', code: 'Cn', flag: '🇨🇳', icon: 'CN' },
    'Croatia': { iso: 'hr', code: 'Hr', flag: '🇭🇷', icon: 'HR' },
    'Cyprus': { iso: 'cy', code: 'Cy', flag: '🇨🇾', icon: 'CY' },
    'Czech-Republic': { iso: 'cz', code: 'Cz', flag: '🇨🇿', icon: 'CZ' },
    'Denmark': { iso: 'dk', code: 'Dk', flag: '🇩🇰', icon: 'DK' },
    'Estonia': { iso: 'ee', code: 'Ee', flag: '🇪🇪', icon: 'EE' },
    'Finland': { iso: 'fi', code: 'Fi', flag: '🇫🇮', icon: 'FI' },
    'Greece': { iso: 'gr', code: 'Gr', flag: '🇬🇷', icon: 'GR' },
    'Hungary': { iso: 'hu', code: 'Hu', flag: '🇭🇺', icon: 'HU' },
    'Iceland': { iso: 'is', code: 'Is', flag: '🇮🇸', icon: 'IS' },
    'Ireland': { iso: 'ie', code: 'Ie', flag: '🇮🇪', icon: 'IE' },
    'Israel': { iso: 'il', code: 'Il', flag: '🇮🇱', icon: 'IL' },
    'Japan': { iso: 'jp', code: 'Jp', flag: '🇯🇵', icon: 'JP' },
    'Mexico': { iso: 'mx', code: 'Mx', flag: '🇲🇽', icon: 'MX' },
    'Norway': { iso: 'no', code: 'No', flag: '🇳🇴', icon: 'NO' },
    'Poland': { iso: 'pl', code: 'Pl', flag: '🇵🇱', icon: 'PL' },
    'Romania': { iso: 'ro', code: 'Ro', flag: '🇷🇴', icon: 'RO' },
    'Russia': { iso: 'ru', code: 'Ru', flag: '🇷🇺', icon: 'RU' },
    'Saudi-Arabia': { iso: 'sa', code: 'Sa', flag: '🇸🇦', icon: 'SA' },
    'Scotland': { iso: 'gb-sct', code: 'Sc', flag: '🏴󠁧󠁢󠁳󠁣󠁴󠁿', icon: 'SC' },
    'Serbia': { iso: 'rs', code: 'Rs', flag: '🇷🇸', icon: 'RS' },
    'Slovakia': { iso: 'sk', code: 'Sk', flag: '🇸🇰', icon: 'SK' },
    'Slovenia': { iso: 'si', code: 'Si', flag: '🇸🇮', icon: 'SI' },
    'South-Korea': { iso: 'kr', code: 'Kr', flag: '🇰🇷', icon: 'KR' },
    'Sweden': { iso: 'se', code: 'Se', flag: '🇸🇪', icon: 'SE' },
    'Switzerland': { iso: 'ch', code: 'Ch', flag: '🇨🇭', icon: 'CH' },
    'Turkey': { iso: 'tr', code: 'Tr', flag: '🇹🇷', icon: 'TR' },
    'Ukraine': { iso: 'ua', code: 'Ua', flag: '🇺🇦', icon: 'UA' },
    'Uruguay': { iso: 'uy', code: 'Uy', flag: '🇺🇾', icon: 'UY' },
    'USA': { iso: 'us', code: 'Us', flag: '🇺🇸', icon: 'US' },
    'Wales': { iso: 'gb-wls', code: 'Wa', flag: '🏴󠁧󠁢󠁷󠁬󠁳󠁿', icon: 'WA' },
    'World': { iso: 'eu', code: 'Eu', flag: '🇪🇺', icon: 'EU' },
    'Armenia': { iso: 'am', code: 'Am', flag: '🇦🇲', icon: 'AM' },
    'Azerbaijan': { iso: 'az', code: 'Az', flag: '🇦🇿', icon: 'AZ' },
    'Bahrain': { iso: 'bh', code: 'Bh', flag: '🇧🇭', icon: 'BH' },
    'Bolivia': { iso: 'bo', code: 'Bo', flag: '🇧🇴', icon: 'BO' },
    'Cambodia': { iso: 'kh', code: 'Kh', flag: '🇰🇭', icon: 'KH' },
    'Colombia': { iso: 'co', code: 'Co', flag: '🇨🇴', icon: 'CO' },
    'Costa-Rica': { iso: 'cr', code: 'Cr', flag: '🇨🇷', icon: 'CR' },
    'Ecuador': { iso: 'ec', code: 'Ec', flag: '🇪🇨', icon: 'EC' },
    'Egypt': { iso: 'eg', code: 'Eg', flag: '🇪🇬', icon: 'EG' },
    'Faroe-Islands': { iso: 'fo', code: 'Fo', flag: '🇫🇴', icon: 'FO' },
    'Georgia': { iso: 'ge', code: 'Ge', flag: '🇬🇪', icon: 'GE' },
    'Indonesia': { iso: 'id', code: 'Id', flag: '🇮🇩', icon: 'ID' },
    'Kazakhstan': { iso: 'kz', code: 'Kz', flag: '🇰🇿', icon: 'KZ' },
    'Kuwait': { iso: 'kw', code: 'Kw', flag: '🇰🇼', icon: 'KW' },
    'Laos': { iso: 'la', code: 'La', flag: '🇱🇦', icon: 'LA' },
    'Latvia': { iso: 'lv', code: 'Lv', flag: '🇱🇻', icon: 'LV' },
    'Lithuania': { iso: 'lt', code: 'Lt', flag: '🇱🇹', icon: 'LT' },
    'Malaysia': { iso: 'my', code: 'My', flag: '🇲🇾', icon: 'MY' },
    'Malta': { iso: 'mt', code: 'Mt', flag: '🇲🇹', icon: 'MT' },
    'Northern-Ireland': { iso: 'gb-nir', code: 'NI', flag: '🇬🇧', icon: 'NIR' },
    'Paraguay': { iso: 'py', code: 'Py', flag: '🇵🇾', icon: 'PY' },
    'Peru': { iso: 'pe', code: 'Pe', flag: '🇵🇪', icon: 'PE' },
    'Qatar': { iso: 'qa', code: 'Qa', flag: '🇶🇦', icon: 'QA' },
    'Singapore': { iso: 'sg', code: 'Sg', flag: '🇸🇬', icon: 'SG' },
    'South-Africa': { iso: 'za', code: 'Za', flag: '🇿🇦', icon: 'ZA' },
    'Thailand': { iso: 'th', code: 'Th', flag: '🇹🇭', icon: 'TH' },
    'Uzbekistan': { iso: 'uz', code: 'Uz', flag: '🇺🇿', icon: 'UZ' },
    'Venezuela': { iso: 've', code: 'Ve', flag: '🇻🇪', icon: 'VE' },
    'Vietnam': { iso: 'vn', code: 'Vn', flag: '🇻🇳', icon: 'VN' }
  };

  function getLeagueShortCode(leagueName, countryName) {
    var raw = String(leagueName || '').trim();
    var cInfo = COUNTRY_DATA[countryName] || {};
    var prefix = cInfo.code || (countryName ? countryName.slice(0, 2).toUpperCase() : '');

    // Known specific league mappings
    var l = raw.toLowerCase();
    if (l.indexOf('premier league') !== -1 || l.indexOf('serie a') !== -1 || l.indexOf('la liga') !== -1 || l.indexOf('ligue 1') !== -1 || l.indexOf('bundesliga') !== -1 || l.indexOf('super lig') !== -1 || l.indexOf('super liga') !== -1 || l.indexOf('superliga') !== -1 || l.indexOf('eliteserien') !== -1 || l.indexOf('ekstraklasa') !== -1 || l.indexOf('eredivisie') !== -1 || l.indexOf('primeira liga') !== -1 || l.indexOf('hnl') !== -1 || l.indexOf('pro league') !== -1 || l.indexOf('first league') !== -1 || l.indexOf('1. division') !== -1 || l.indexOf('liga i') !== -1 || l.indexOf('liga profesional') !== -1) {
      if (l.indexOf('women') !== -1 || l.indexOf('feminine') !== -1) return (prefix || 'L') + 'W';
      if (l.indexOf('2. bundesliga') !== -1 || l.indexOf('bundesliga 2') !== -1) return (prefix || 'De') + '2';
      return (prefix || 'L') + '1';
    }
    if (l.indexOf('championship') !== -1 || l.indexOf('serie b') !== -1 || l.indexOf('ligue 2') !== -1 || l.indexOf('segunda') !== -1 || l.indexOf('2. liga') !== -1 || l.indexOf('first nl') !== -1 || l.indexOf('second league') !== -1 || l.indexOf('liga ii') !== -1 || l.indexOf('primera nacional') !== -1 || l.indexOf('challenge league') !== -1 || l.indexOf('i liga') !== -1) {
      return (prefix || 'L') + '2';
    }
    if (l.indexOf('league one') !== -1 || l.indexOf('serie c') !== -1 || l.indexOf('ligue 3') !== -1 || l.indexOf('3. liga') !== -1 || l.indexOf('second nl') !== -1 || l.indexOf('ii liga') !== -1 || l.indexOf('primera b') !== -1) {
      return (prefix || 'L') + '3';
    }
    if (l.indexOf('league two') !== -1 || l.indexOf('serie d') !== -1 || l.indexOf('national league') !== -1 || l.indexOf('third nl') !== -1 || l.indexOf('iii liga') !== -1 || l.indexOf('primera c') !== -1) {
      return (prefix || 'L') + '4';
    }
    if (l.indexOf('cup') !== -1 || l.indexOf('copa') !== -1 || l.indexOf('pokal') !== -1 || l.indexOf('kupas') !== -1) {
      return (prefix || 'C') + 'C';
    }
    if (l.indexOf('women') !== -1 || l.indexOf('feminin') !== -1 || l.indexOf('nwsl') !== -1) {
      return (prefix || 'W') + 'W';
    }

    // Default short code: prefix + number or first initials
    var numMatch = raw.match(/\b([1-4])\b/);
    if (numMatch) return (prefix || 'D') + numMatch[1];
    var words = raw.replace(/[^a-zA-Z0-9\s]/g, '').split(/\s+/).filter(Boolean);
    if (words.length >= 2) return (prefix ? prefix.charAt(0) : words[0].charAt(0)) + words[0].charAt(0).toUpperCase() + words[1].charAt(0).toUpperCase();
    return (prefix || '') + raw.slice(0, 2).toUpperCase();
  }

  // Render a real flag IMAGE (flagcdn) from an ISO code so flags show on every
  // platform. Windows desktop has no flag-emoji glyphs, so emoji flags fall
  // back to the two ISO letters there; an <img> fixes that everywhere.
  function flagImgIso(iso, altName) {
    if (!iso) return '';
    iso = String(iso).toLowerCase();
    var alt = esc(altName || iso.toUpperCase());
    return '<img class="flag-img" src="https://flagcdn.com/24x18/' + iso + '.png"'
      + ' srcset="https://flagcdn.com/48x36/' + iso + '.png 2x" width="24" height="18"'
      + ' alt="' + alt + '" loading="lazy" decoding="async">';
  }
  // Resolve a country ISO code from a league name via the CATALOG + COUNTRY_DATA.
  function isoForLeagueName(name) {
    if (typeof CATALOG !== 'undefined' && CATALOG.length) {
      for (var i = 0; i < CATALOG.length; i++) {
        if (CATALOG[i].name === name && CATALOG[i].country) {
          var c = COUNTRY_DATA[CATALOG[i].country];
          if (c && c.iso) return c.iso;
        }
      }
    }
    return '';
  }

  function renderLeagueBadge(f) {
    if (!f) return '';
    var leagueName = typeof f === 'string' ? f : (f.league || '');
    var countryName = (typeof f === 'object' && f.country) ? f.country : '';

    // If country is not on fixture, try to deduce from CATALOG or string
    if (!countryName && leagueName.indexOf(' · ') !== -1) {
      var parts = leagueName.split(' · ');
      leagueName = parts[0].trim();
      countryName = parts[1].trim();
    }
    if (!countryName && typeof CATALOG !== 'undefined' && CATALOG.length) {
      for (var i = 0; i < CATALOG.length; i++) {
        if (CATALOG[i].name === leagueName && CATALOG[i].country) {
          countryName = CATALOG[i].country;
          break;
        }
      }
    }

    var cInfo = COUNTRY_DATA[countryName] || {};
    var flag = cInfo.iso ? flagImgIso(cInfo.iso, countryName) : (cInfo.flag || '⚽');
    var shortCode = getLeagueShortCode(leagueName, countryName);
    var fullName = leagueName + (countryName ? ' · ' + countryLabel(countryName) : '');

    return '<div class="league-badge" title="' + esc(fullName) + '">'
      + '<span class="lb-flag" aria-hidden="true">' + flag + '</span>'
      + '<span class="lb-code">' + esc(shortCode) + '</span>'
      + '</div>';
  }

function leagueCode(l) {
    var w = String(l).split(/\s+/).filter(Boolean);
    return (w.length > 1 ? w[0].charAt(0) + w[1].charAt(0) : String(l).slice(0, 2)).toUpperCase();
  }
  function fmtFull(d) { return String(d).slice(0, 10).split('-').reverse().join('/'); }

  var _seasonStart = null;
  function seasonStart() {
    if (_seasonStart) return _seasonStart;
    var last = MATCHES.length ? MATCHES[MATCHES.length - 1].date : '';
    var y = parseInt(last.slice(0, 4), 10), mo = parseInt(last.slice(5, 7), 10);
    if (!y) { _seasonStart = '0000-00-00'; return _seasonStart; }
    _seasonStart = (mo < 7 ? y - 1 : y) + '-07-01';
    return _seasonStart;
  }

  /* one team's games, oldest first. venue: 'H' | 'A' */
  function teamGames(team, season) {
    var from = season ? seasonStart() : '';
    var out = [];
    MATCHES.forEach(function (m) {
      if (m.home !== team && m.away !== team) return;
      if (DATA.demo === false && season) {
        var lg = activeLeague || (TEAMS[team] && TEAMS[team].league);
        if (m.league !== lg || m.season !== (DATA.seasons || {})[lg]) return;
      } else if (from && m.date < from) return;
      var home = m.home === team;
      var gf = home ? m.fh : m.fa, ga = home ? m.fa : m.fh;
      out.push({ m: m, venue: home ? 'H' : 'A', gf: gf, ga: ga,
        res: gf > ga ? 'W' : (gf < ga ? 'L' : 'D') });
    });
    return out;
  }
  function aggregate(games) {
    var s = { p: games.length, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0, over: 0 };
    games.forEach(function (g) {
      if (g.res === 'W') { s.w++; s.pts += 3; } else if (g.res === 'D') { s.d++; s.pts++; } else s.l++;
      s.gf += g.gf; s.ga += g.ga;
      if (g.gf + g.ga > 2.5) s.over++;
    });
    var last8 = games.slice(-8);
    s.overTotal = s.p ? Math.round(100 * s.over / s.p) : null;
    s.overLast8 = last8.length ? Math.round(100 * last8.filter(function (g) { return g.gf + g.ga > 2.5; }).length / last8.length) : null;
    return s;
  }
  var _rankCache = {};
  function leagueRank(team, league) {
    if (DATA.demo === false) return ((DATA.standings || {})[league] || {})[team] || null;
    if (!_rankCache[league]) {
      var tbl = {};
      MATCHES.forEach(function (m) {
        if (m.league !== league || m.date < seasonStart()) return;
        [[m.home, m.fh, m.fa], [m.away, m.fa, m.fh]].forEach(function (x) {
          var r = tbl[x[0]] || (tbl[x[0]] = { t: x[0], pts: 0, gd: 0, gf: 0 });
          r.pts += x[1] > x[2] ? 3 : (x[1] === x[2] ? 1 : 0); r.gd += x[1] - x[2]; r.gf += x[1];
        });
      });
      var arr = Object.keys(tbl).map(function (k) { return tbl[k]; }).sort(function (a, b) {
        return (b.pts - a.pts) || (b.gd - a.gd) || (b.gf - a.gf);
      });
      var map = {};
      arr.forEach(function (r, i) { map[r.t] = i + 1; });
      _rankCache[league] = map;
    }
    return _rankCache[league][team] || null;
  }

  function dash(v, suffix) { return v == null ? '–' : v + (suffix || ''); }
  function per(n, d) { return d ? Math.round(100 * n / d) : 0; }
  function avg(n, d) { return d ? (n / d) : 0; }

  function statRow(team, league, games, tag) {
    var s = aggregate(games), rk = leagueRank(team, league);
    var agf = avg(s.gf, s.p), aga = avg(s.ga, s.p);
    return '<tr><td class="sp-team">' + (rk ? '<span class="sp-rank">' + rk + '</span>' : '')
      + '<span class="sp-name">' + esc(team) + '</span>' + (tag ? '<span class="sp-tag">' + tag + '</span>' : '') + '</td>'
      + '<td class="p2"><span class="sp-p">' + s.p + '</span></td><td>' + s.w + '</td><td>' + s.d + '</td><td>' + s.l + '</td>'
      + '<td>' + s.gf + '</td><td>' + s.ga + '</td>'
      + '<td>' + per(s.w, s.p) + '</td><td>' + per(s.d, s.p) + '</td><td>' + per(s.l, s.p) + '</td>'
      + '<td class="sp-agf">' + agf.toFixed(2) + '</td><td class="sp-aga">' + aga.toFixed(2) + '</td>'
      + '<td class="agg">' + (agf + aga).toFixed(2) + '</td><td class="sp-ppg">' + avg(s.pts, s.p).toFixed(2) + '</td>'
      + '<td class="sp-ov sp-ov-l">' + dash(s.overTotal, '%') + '</td><td class="sp-ov">' + dash(s.overLast8, '%') + '</td></tr>';
  }
  function statTable(title, rowsArr) {
    var rowsHtml = (rowsArr || []).join('').replace('</tr><tr>', '</tr><tr class="sp-tr-split">');
    return '<h3 class="sp-title">' + title + '</h3><table class="sp-table"><thead>'
      + '<tr><th rowspan="2" class="sp-th-team">Team</th><th rowspan="2">P</th><th rowspan="2">W</th><th rowspan="2">D</th>'
      + '<th rowspan="2">L</th><th rowspan="2">GF</th><th rowspan="2">GA</th><th rowspan="2">W%</th><th rowspan="2">D%</th>'
      + '<th rowspan="2">L%</th><th rowspan="2">AGF</th><th rowspan="2">AGA</th><th rowspan="2">AG+</th><th rowspan="2">APPG</th>'
      + '<th colspan="2" class="sp-th-ov">Over 2.5</th></tr>'
      + '<tr><th class="sp-th-ov2 sp-ov-l">Total</th><th class="sp-th-ov2">Last 8</th></tr>'
      + '</thead><tbody>' + rowsHtml + '</tbody></table>';
  }

  /* one match line: date | HOME score (ht) AWAY | league tag */
  function matchLine(m, focus, showLg) {
    var hw = m.fh > m.fa, aw = m.fh < m.fa;
    var hb = focus ? (m.home === focus) : hw, ab = focus ? (m.away === focus) : aw;
    var ht = m.ht && m.ht.length === 2 ? '<i>(' + m.ht[0] + '-' + m.ht[1] + ')</i>' : '';
    return '<div class="sp-mr' + (showLg ? ' has-lg' : '') + '"><span class="sp-d">' + fmtFull(m.date) + '</span>'
      + '<span class="sp-h' + (hb ? ' b' : '') + '">' + esc(teamCode(m.home)) + '</span>'
      + '<span class="sp-s"><b>' + m.fh + '-' + m.fa + '</b>' + ht + '</span>'
      + '<span class="sp-a' + (ab ? ' b' : '') + '">' + esc(teamCode(m.away)) + '</span>'
      + (showLg ? '<span class="sp-lg" title="' + esc(m.league) + '">' + esc(leagueCode(m.league)) + '</span>' : '') + '</div>';
  }
  function card(tag, title, rowsHtml, footHtml) {
    return '<div class="sp-card"><div class="sp-card-h">' + (tag ? '<span class="sp-pill">' + esc(tag) + '</span>' : '')
      + '<span class="sp-card-t">' + title + '</span><span class="sp-all">All</span></div>'
      + '<div class="sp-card-b">' + (rowsHtml || '<div class="sp-none">No matches in the data yet</div>') + '</div>'
      + '<div class="sp-card-f">' + (footHtml || '') + '</div></div>';
  }
  function foot(a, b, c, n, labels, cls) {
    return '<span class="' + cls[0] + '">' + labels[0] + ' ' + a + ' (' + per(a, n) + '%)</span>'
      + '<span class="sp-fd">' + labels[1] + ' ' + b + ' (' + per(b, n) + '%)</span>'
      + '<span class="' + cls[1] + '">' + labels[2] + ' ' + c + ' (' + per(c, n) + '%)</span>';
  }
  function formCard(team, games, title, count) {
    var g = games.slice(-count).reverse();
    var w = g.filter(function (x) { return x.res === 'W'; }).length;
    var d = g.filter(function (x) { return x.res === 'D'; }).length;
    var rows = g.map(function (x) { return matchLine(x.m, team, title !== 'Last 6 matches'); }).join('');
    return card(teamCode(team), title, rows,
      g.length ? foot(w, d, g.length - w - d, g.length, ['Win', 'Draw', 'Lost'], ['sp-fw', 'sp-fl']) : '');
  }
  function detailPanel(f) {
    activeLeague = f.league;
    var hAll = teamGames(f.home, true), aAll = teamGames(f.away, true);
    var hHome = hAll.filter(function (x) { return x.venue === 'H'; });
    var aAway = aAll.filter(function (x) { return x.venue === 'A'; });
    var overall = statTable('Overall statistic',
      [statRow(f.home, f.league, hAll), statRow(f.away, f.league, aAll)]);
    var split = statTable('Home / Away statistic',
      [statRow(f.home, f.league, hHome, 'Home'), statRow(f.away, f.league, aAway, 'Away')]);

    var pair = [f.homeId, f.awayId].sort(function (a,b) { return a-b; }).join('-');
    // Prefer the pre-built head-to-head feed; when it has nothing for this
    // pair (common for lower-league fixtures the fetcher skipped), fall back
    // to scanning the full completed-match history so a real prior meeting is
    // never hidden. Only count finished matches (fh/fa present).
    var hhDict = DATA.demo === false ? ((DATA.h2h || {})[pair] || []) : [];
    var hhSource = hhDict.length ? hhDict : MATCHES;
    var hh = hhSource.filter(function (m) {
      if (m.fh == null || m.fa == null) return false;
      return (m.home === f.home && m.away === f.away) || (m.home === f.away && m.away === f.home);
    }).slice(-6).reverse();
    var hw = 0, dw = 0, aw = 0;
    hh.forEach(function (m) {
      var a = m.home === f.home ? m.fh : m.fa, b = m.home === f.home ? m.fa : m.fh;
      if (a > b) hw++; else if (a < b) aw++; else dw++;
    });
    var h2hRows = hh.length
      ? hh.map(function (m) { return matchLine(m, null, true); }).join('')
      : '<div class="sp-none">No previous meetings between these two teams.</div>';
    var h2hCard = card('', 'Head to head', h2hRows,
      hh.length ? foot(hw, dw, aw, hh.length, [teamCode(f.home) + ' win', 'Draw', teamCode(f.away) + ' win'], ['sp-fw', 'sp-fl']) : '');
    h2hCard = h2hCard.replace('<div class="sp-card-h">', '<div class="sp-card-h sp-card-h2h">');

    return '<div class="sp-panel"><div class="sp-tables">' + overall + split + '</div><p class="sp-table-hint">Scroll horizontally to see every statistic. The team column stays visible.</p><div class="sp-grid">'
      + h2hCard
      + formCard(f.home, hAll, 'Last 6 matches', 6)
      + formCard(f.away, aAll, 'Last 6 matches', 6)
      + formCard(f.home, hHome, 'Home matches', 4)
      + formCard(f.away, aAway, 'Away matches', 4)
      + '</div></div>';
  }
  function toggleDetail(tr) {
    var idx = tr.getAttribute('data-idx');
    var next = tr.nextElementSibling;
    if (next && next.classList.contains('detail-row')) {
      next.parentNode.removeChild(next); tr.classList.remove('open'); tr.setAttribute('aria-expanded', 'false'); return;
    }
    $all('tr.detail-row').forEach(function (d) { d.parentNode.removeChild(d); });
    $all('tr.stats-row.open').forEach(function (d) { d.classList.remove('open'); d.setAttribute('aria-expanded', 'false'); });
    var f = _rendered[idx];
    if (!f) return;
    var dr = document.createElement('tr');
    dr.className = 'detail-row';
    dr.innerHTML = '<td colspan="8">' + detailPanel(f) + '</td>';
    tr.parentNode.insertBefore(dr, tr.nextElementSibling);
    tr.classList.add('open'); tr.setAttribute('aria-expanded', 'true');
    sizeDetail();
  }
  /* keep the panel as wide as the visible table area (the table itself may scroll sideways on phones) */
  function sizeDetail() {
    var p = document.querySelector('#view-predictions .sp-panel');
    if (!p) return;
    // Use this panel's visible wrapper, never the hidden Top 20 table.
    var w = p.closest('.table-wrap'), cell = p.parentElement;
    if (!w || !cell) return;
    var available = Math.min(w.clientWidth - 2, cell.clientWidth);
    p.style.width = Math.max(0, available) + 'px';
  }
  window.addEventListener('resize', sizeDetail);
  /* ---------- filtering + render ---------- */
  var _rendered = [];
  function passesFilters(f, p) {
    if (!matchesPeriod(f, p)) return false;
    if (state.league !== 'all' && f.league !== state.league) return false;
    if (state.country !== 'all' && !CATALOG.some(function(lg){ return lg.name === f.league && lg.country === state.country; })) return false;
    if (state.search) {
      var q = state.search.toLowerCase();
      if ((f.home + ' ' + f.away).toLowerCase().indexOf(q) === -1) return false;
    }
    var best = bestKey(p);
    if (state.tip !== 'all') {
      if (state.tip === 'over') { if (p.pOver < 0.5) return false; }
      else if (state.tip === 'under') { if (p.pOver >= 0.5) return false; }
      else if (state.tip !== best) return false;
    }
    if (state.minProb > 0) {
      var topProb = Math.max(p.pHome, p.pDraw, p.pAway) * 100;
      if (state.tip === 'over') topProb = p.pOver * 100;
      else if (state.tip === 'under') topProb = (1 - p.pOver) * 100;
      if (topProb < state.minProb) return false;
    }
    return true;
  }

  function renderPredictions() {
    var head = $('#predHead'), body = $('#predBody'), empty = $('#emptyMsg');
    syncPeriodUI();
    renderPredIntro(state.mode);
    if (state.mode === 'selection') { renderSelection(head, body, empty); return; }
    var compact = density === 'compact' && (state.mode === '1x2' || state.mode === 'ou');
    head.innerHTML = compact ? HEAD_COMPACT : state.mode === '1x2' ? HEADS['1x2'].replace('<th>1</th>', '<th class="col-method">Method</th><th>1</th>')
      : state.mode === 'ou' ? HEADS['ou'].replace('<th>Exp. goals</th>', '<th class="col-method">Method</th><th>Exp. goals</th>') : HEADS[state.mode];
    comparisonCache = {};
    _rendered = [];
    var rows = [], cols = state.mode === 'ou' ? 11 : (state.mode === 'stats' ? 8 : 12);
    FIXTURES.forEach(function (f) {
      var p = (state.engine === 'poisson' && f.prediction ? f.prediction : predict(f.home, f.away, f.league, f));
      if (!passesFilters(f, p)) return;
      var idx = _rendered.length;
      _rendered.push(f);
      if (compact) rows.push(rowCompact(f, state.mode, idx));
      else if (state.mode === '1x2') rows.push(row1x2(f, p));
      else if (state.mode === 'ou') rows.push(rowOu(f, p));
      else rows.push(rowStats(f, p, idx));
      if (idx === 3) { /* inline ad removed for AdSense re-approval */ }
    });
    body.innerHTML = rows.join('');
    var tbl = document.querySelector('#view-predictions .pred-table');
    if (tbl) { tbl.classList.toggle('cx-mode', compact); tbl.classList.toggle('comparison-mode', !compact && (state.mode === '1x2' || state.mode === 'ou')); tbl.classList.toggle('ou-mode', state.mode === 'ou'); tbl.classList.toggle('stats-mode', state.mode === 'stats'); }
    empty.hidden = rows.length > 0;
    bindRowEvents();
    updateSelBadges();
    updateBookNote(); updateScopeNote();
    var dens = $('#densitySwitch'); if (dens) dens.hidden = !(state.mode === '1x2' || state.mode === 'ou');
  }

  /* ---------- Bookmaker filter transparency ---------- */
  function updateScopeNote() {
    var el = $('#scopeFeed'); if (!el) return;
    if (DATA.generatedAt) {
      var age = Date.now() - new Date(DATA.generatedAt).getTime();
      el.textContent = 'Pre-match statistical baseline. Feed: API-Football, updated ' + DATA.generatedAt.replace('T', ' ').slice(0, 16) + ' UTC'
        + (age > 7200000 ? ' (more than 2 h ago, so data may be stale).' : '.');
    } else el.textContent = 'Pre-match statistical baseline. Waiting for the first API-Football update.';
  }
  function updateBookNote() {
    var el = $('#bookNote'); if (!el) return;
    if (state.mode !== '1x2' && state.mode !== 'ou') { el.textContent = ''; return; }
    var market = state.mode === 'ou' ? 'ou' : '1x2', out = state.mode === 'ou' ? 'over' : '1', priced = 0, total = _rendered.length;
    _rendered.forEach(function (f) { if (oddsQuote(f, market, out)) priced++; });
    var books = {}; _rendered.forEach(function (f) { ((f.odds || {}).bookmakers || []).forEach(function (b) { books[b.id] = 1; }); });
    var nb = Object.keys(books).length, hours = Number((DATA.oddsConfig || {}).maxDisplayAgeHours || 24);
    if (selectedBookmaker === 'best') {
      el.innerHTML = '<strong>Odds = reference prices.</strong> Showing the best price found across all ' + (nb || 'the') + ' bookmakers returned by API-Football for each match, for comparison only. '
        + priced + ' of ' + total + ' listed matches have a quote under ' + hours + ' h old; \u201c\u2014\u201d means none. GoalPre is not a bookmaker and takes no bets.';
    } else {
      var nm = ''; _rendered.some(function (f) { return ((f.odds || {}).bookmakers || []).some(function (b) { if (String(b.id) === selectedBookmaker) { nm = b.name; return true; } return false; }); });
      el.innerHTML = '<strong>Odds filtered to ' + esc(nm || 'the selected bookmaker') + ' only.</strong> \u201c\u2014\u201d means that bookmaker has no quote under ' + hours + ' h old for the match ('
        + priced + ' of ' + total + ' listed matches are priced). Switch to \u201cCompare all books\u201d for best prices.';
    }
  }

  function bindRowEvents() {
    $all('.pick-cb').forEach(function (cb) {
      cb.addEventListener('change', function () {
        var k = cb.getAttribute('data-key');
        if (cb.checked) state.selection[k] = true; else delete state.selection[k];
        updateSelBadges();
      });
    });
    $all('tr.cx-row').forEach(function (tr) {
      tr.addEventListener('click', function (e) {
        if (e.target.closest && e.target.closest('input,a,.cx-toggle,summary,details')) { if (!(e.target.closest('.cx-toggle'))) return; }
        toggleCx(tr);
      });
    });
    $all('tr.stats-row').forEach(function (tr) {
      tr.addEventListener('click', function () { toggleDetail(tr); });
      tr.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleDetail(tr); }
      });
    });
  }

  /* ---------- Your Selection ---------- */
  function selectedFixtures() {
    var pool = FIXTURES.slice(), seen = {};
    Object.keys(DATA.leagueFixtures || {}).forEach(function (name) { pool = pool.concat(DATA.leagueFixtures[name]); });
    return pool.filter(function (f) { var key = fxKey(f); if (seen[key]) return false; seen[key] = true; return state.selection[key]; });
  }
  function updateSelBadges() {
    var n = Object.keys(state.selection).length;
    var badge = $('#selCount');
    if (badge) { badge.textContent = n; badge.hidden = n === 0; }
  }
  function selProbHtml(p) {
    var best = bestKey(p);
    function one(v, k) {
      return '<span class="pp ' + (k === best ? 'hi' : '') + '">' + k + ' ' + pct(v) + '%</span>';
    }
    return one(p.pHome, '1') + one(p.pDraw, 'X') + one(p.pAway, '2');
  }
  function selTipHtml(p) { return tipBadge(bestKey(p)); }

  function renderSelection(head, body, empty) {
    head.innerHTML = HEADS.selection;
    var fx = selectedFixtures();
    if (!fx.length) {
      body.innerHTML = '<tr class="sel-tools"><td colspan="7">'
        + '<span class="sel-info">No matches selected. Tick the “Pick” box on the 1X2 or Over/Under tab to build your slip.</span>'
        + '</td></tr>';
      empty.hidden = true; updateSelBadges(); return;
    }
    var tools = '<tr class="sel-tools"><td colspan="7">'
      + '<span class="sel-info">' + fx.length + ' match' + (fx.length > 1 ? 'es' : '') + ' in your selection</span>'
      + '<button type="button" class="sel-clear" id="selClear">Clear all</button>'
      + '<button type="button" class="sel-pdf" id="selPdf">Download PDF</button>'
      + '</td></tr>';
    var rows = fx.map(function (f) {
      var p = (state.engine === 'poisson' && f.prediction ? f.prediction : predict(f.home, f.away, f.league, f)), k = fxKey(f);
      return '<tr>'
        + '<td class="col-date">' + fmtDate(f.date, f.kickoffUtc) + '</td>'
        + '<td class="col-league">' + renderLeagueBadge(f) + '</td>'
        + '<td class="col-match">' + matchCell(f) + '</td>'
        + '<td class="col-prob">' + selProbHtml(p) + '</td>'
        + '<td>' + selTipHtml(p) + '</td>'
        + '<td><span class="score">' + p.scoreH + '-' + p.scoreA + '</span></td>'
        + '<td><button type="button" class="sel-remove" data-key="' + esc(k) + '" aria-label="Remove">×</button></td>'
        + '</tr>';
    }).join('');
    body.innerHTML = tools + rows;
    empty.hidden = true;
    var clr = $('#selClear');
    if (clr) clr.addEventListener('click', function () { state.selection = {}; renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
 });
    var pdf = $('#selPdf');
    if (pdf) pdf.addEventListener('click', downloadSelectionPdf);
    $all('.sel-remove').forEach(function (b) {
      b.addEventListener('click', function () {
        delete state.selection[b.getAttribute('data-key')];
        renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }

      });
    });
    updateSelBadges();
  }

  function downloadSelectionPdf() {
    var fx = selectedFixtures();
    if (!fx.length) return;
    var engName = state.engine === 'ai' ? 'Ensemble' : state.engine === 'random' ? 'KPI' : 'Poisson';
    var w = window.open('', '_blank');
    if (!w) return;
    var rows = fx.map(function (f) {
      var p = (state.engine === 'poisson' && f.prediction ? f.prediction : predict(f.home, f.away, f.league, f));
      return '<tr><td>' + esc(f.date) + '</td>'
        + '<td><div class="m-name">' + esc(f.home + ' v ' + f.away) + '</div>'
        + '<div class="m-league">' + esc(f.league) + '</div></td>'
        + '<td>1 ' + pct(p.pHome) + '% / X ' + pct(p.pDraw) + '% / 2 ' + pct(p.pAway) + '%</td>'
        + '<td style="font-weight:700">' + bestKey(p) + '</td>'
        + '<td>' + p.scoreH + '-' + p.scoreA + '</td>'
        + '<td>Over ' + pct(p.pOver) + '%</td></tr>';
    }).join('');
    var html = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>GoalPre — My Selection</title>'
      + '<style>body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:28px}'
      + 'h1{font-size:20px;margin:0 0 2px}.sub{color:#666;font-size:12px;margin:0 0 16px}'
      + 'table{width:100%;border-collapse:collapse;font-size:12px}'
      + 'th,td{border:1px solid #ccc;padding:7px 8px;text-align:left}'
      + 'th{background:#f0f3f7}.m-name{font-weight:600}.m-league{color:#666;font-size:11px;margin-top:2px}'
      + '.foot{margin-top:16px;color:#888;font-size:11px}</style></head><body>'
      + '<h1>GoalPre — My Selection</h1>'
      + '<p class="sub">' + fx.length + ' match(es) · ' + engName + ' engine · generated ' + new Date().toLocaleString() + '</p>'
      + '<table><thead><tr><th>Date</th><th>Match &amp; League</th><th>1 X 2</th><th>Tip</th><th>Score</th><th>O/U</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table>'
      + '<p class="foot">Statistical predictions — not betting advice. 18+ Please gamble responsibly.</p>'
      + '<script>window.onload=function(){window.print();}<\/script></body></html>';
    w.document.open(); w.document.write(html); w.document.close();
  }
  /* ---------- mode + engine switches ---------- */
  function setMode(mode) {
    state.mode = mode;
    $all('.mode-btn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-mode') === mode);
    });
    renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }

  }
  function setEngine(eng) {
    state.engine = eng;
    $all('.eng-btn').forEach(function (b) {
      var on = b.getAttribute('data-engine') === eng;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }

  }

  /* ---------- sidebar ---------- */
  function leagueCounts() {
    var c = {};
    FIXTURES.forEach(function (f) { c[f.league] = (c[f.league] || 0) + 1; });
    return c;
  }
  function buildSidebar() {
    var side = $('#sidebar');
    if (!side) return;
    var counts = leagueCounts();
    var pl = (DATA.popularLeagues || []).map(function (lg) {
      var n = counts[lg.name] || 0;
      var iso = isoForLeagueName(lg.name);
      var ic = iso ? flagImgIso(iso, lg.name) : esc(lg.icon || '');
      return '<button class="side-item" data-league="' + esc(lg.name) + '">'
        + '<span class="ico">' + ic + '</span><span class="lbl">' + esc(lg.name) + '</span>'
        + (n ? '<span class="cnt">' + n + '</span>' : '') + '</button>';
    }).join('');
    var allBtn = '<button class="side-item active" data-league="all"><span class="ico">★</span>'
      + '<span class="lbl">All leagues</span><span class="cnt">' + FIXTURES.length + '</span></button>';
    var favorites = {}, opened = {};
    try { favorites = JSON.parse(localStorage.getItem('pbt-favorite-leagues') || '{}'); } catch (e) {}
    try { opened = JSON.parse(localStorage.getItem('pbt-open-countries') || '{}'); } catch (e) {}
    if (!favorites || typeof favorites !== 'object') favorites = {};
    if (!opened || typeof opened !== 'object') opened = {};
    function leagueItem(lg) {
      var n = counts[lg.name] || 0, favorite = !!favorites[lg.id];
      return '<div class="country-league-row"><button type="button" class="league-favorite' + (favorite ? ' starred' : '')
        + '" data-favorite="' + esc(lg.id) + '" aria-label="Favorite ' + esc(lg.displayName || lg.name) + '" aria-pressed="' + favorite + '">'
        + (favorite ? '★' : '☆') + '</button><button type="button" class="side-item country-league" data-league="' + esc(lg.name) + '">'
        + '<span class="lbl">' + esc(lg.displayName || lg.name) + '</span><span class="cnt" title="Matches in the loaded date window">' + n + '</span></button></div>';
    }
    var countries = (DATA.countries || []).map(function (co, i) {
      var leagues = CATALOG.filter(function(lg) { return lg.country === co; });
      var isOpen = !!opened[co], id = 'country-leagues-' + i;
      return '<div class="country-group" data-country-group="' + esc(co) + '"><div class="country-heading">'
        + '<button type="button" class="side-item country-select" data-country="' + esc(co) + '"><span class="ico">' + ((COUNTRY_DATA[co] && COUNTRY_DATA[co].iso) ? flagImgIso(COUNTRY_DATA[co].iso, co) : ((COUNTRY_DATA[co] && COUNTRY_DATA[co].flag) ? COUNTRY_DATA[co].flag : '⚽')) + '</span>'
        + '<span class="lbl">' + esc(countryLabel(co)) + '</span></button>'
        + '<button type="button" class="country-expand" data-expand-country="' + esc(co) + '" aria-expanded="' + isOpen
        + '" aria-controls="' + id + '" aria-label="Show leagues in ' + esc(countryLabel(co)) + '"><span class="caret">›</span></button></div>'
        + '<div class="country-leagues" id="' + id + '"' + (isOpen ? '' : ' hidden') + '>'
        + (leagues.length ? leagues.map(leagueItem).join('') : '<p class="country-empty">No current competitions returned by the API.</p>') + '</div></div>';
    }).join('');
    var periodBtns = [['today','Predictions for TODAY'],['live','LIVE predictions'],['tomorrow','Predictions for TOMORROW'],['weekend','Predictions for the WEEKEND'],['yesterday','Predictions from YESTERDAY'],['all','ALL predictions']].map(function (x) {
      // Each period is now an expandable group: clicking it reveals two sub-links
      // (Predictions 1X2 / Under-Over 2.5 goals) that switch BOTH the period and the market mode.
      return '<div class="side-period-group" data-period-group="' + x[0] + '">'
        + '<button class="side-item side-period" data-period="' + x[0] + '" aria-expanded="false"><span class="lbl">' + x[1]
        + '</span><span class="cnt" hidden>0</span><span class="period-caret" aria-hidden="true">\u203a</span></button>'
        + '<div class="side-submenu" hidden>'
        + '<button type="button" class="side-subitem" data-period="' + x[0] + '" data-submode="1x2">Predictions 1X2</button>'
        + '<button type="button" class="side-subitem" data-period="' + x[0] + '" data-submode="ou">Under/Over 2.5 goals</button>'
        + '</div></div>';
    }).join('') + '<button class="side-item side-period side-top" data-period="top"><span class="lbl">TOP 20 predictions</span></button>';
    side.insertAdjacentHTML('beforeend',
      '<div class="side-group side-periods">' + periodBtns + '</div>'
      + '<div class="side-group"><div class="side-title">Popular leagues</div>' + allBtn + pl + '</div>'
      + '<div class="side-group"><div class="side-title">Countries</div>'
      + '<div class="side-search"><span class="ico">⚲</span><input type="search" id="countrySearch" placeholder="Search country…" aria-label="Search country"></div>'
      + '<div class="country-list">' + countries + '</div></div>');

    // populate league filter dropdown — mirror the sidebar exactly:
    // only leagues that appear under a country group in the sidebar list (1).
    var sel = $('#leagueFilter');
    if (sel) {
      (DATA.countries || []).forEach(function (co) {
        var leagues = CATALOG.filter(function (lg) { return lg.country === co; });
        if (!leagues.length) return;
        var og = document.createElement('optgroup');
        og.label = countryLabel(co);
        leagues.forEach(function (lg) {
          var o = document.createElement('option');
          o.value = lg.name;
          o.textContent = lg.displayName || lg.name;
          og.appendChild(o);
        });
        sel.appendChild(og);
      });
    }
    function persist() {
      try { localStorage.setItem('pbt-favorite-leagues', JSON.stringify(favorites));
        localStorage.setItem('pbt-open-countries', JSON.stringify(opened)); } catch (e) {}
    }
    side.addEventListener('click', function (e) {
      var expand = e.target.closest('[data-expand-country]');
      if (expand) {
        var co = expand.getAttribute('data-expand-country'), panel = document.getElementById(expand.getAttribute('aria-controls'));
        opened[co] = expand.getAttribute('aria-expanded') !== 'true';
        expand.setAttribute('aria-expanded', String(opened[co])); panel.hidden = !opened[co]; persist(); return;
      }
      var star = e.target.closest('[data-favorite]');
      if (star) {
        var id = star.getAttribute('data-favorite'); favorites[id] = !favorites[id];
        star.classList.toggle('starred', favorites[id]); star.setAttribute('aria-pressed', String(favorites[id]));
        star.textContent = favorites[id] ? '★' : '☆'; persist(); return;
      }
      // Period sub-link: switch the period AND the market mode, then show predictions.
      var sub = e.target.closest('.side-subitem[data-period]');
      if (sub) {
        showView('predictions');
        setMode(sub.getAttribute('data-submode'));
        setPeriod(sub.getAttribute('data-period'));
        return;
      }
      var pb = e.target.closest('.side-item[data-period]');
      if (pb) {
        var group = pb.closest('.side-period-group');
        var submenu = group ? group.querySelector('.side-submenu') : null;
        // Periods without a sub-menu (e.g. TOP predictions) switch directly.
        if (!submenu) { if (pb.getAttribute('data-period') === 'top') { showView('top'); } else { showView('predictions'); setPeriod(pb.getAttribute('data-period')); } return; }
        var isOpen = pb.getAttribute('aria-expanded') === 'true';
        // Collapse any other open period dropdowns so only one is open at a time.
        $all('.side-period[aria-expanded="true"]', side).forEach(function (b) {
          if (b === pb) return;
          b.setAttribute('aria-expanded', 'false');
          var g = b.closest('.side-period-group'), s = g ? g.querySelector('.side-submenu') : null;
          if (s) s.hidden = true;
        });
        pb.setAttribute('aria-expanded', isOpen ? 'false' : 'true');
        submenu.hidden = isOpen;
        // A period heading also opens its match list, not just its submenu.
        showView('predictions');
        if (state.mode === 'selection') setMode('1x2');
        setPeriod(pb.getAttribute('data-period'));
        return;
      }
      var cb = e.target.closest('.side-item[data-country]');
      if (cb) {
        showView('predictions'); state.country = cb.getAttribute('data-country'); state.league = 'all';
        if (sel) sel.value = 'all';
        $all('.side-item[data-country]').forEach(function(b){b.classList.toggle('active',b === cb);});
        $all('.side-item[data-league]').forEach(function(b){b.classList.remove('active');});
        renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
 return;
      }
      var btn = e.target.closest('.side-item[data-league]');
      if (!btn) return;
      state.country = 'all';
      $all('.side-item[data-country]').forEach(function(b){b.classList.remove('active');});
      state.league = btn.getAttribute('data-league');
      $all('.side-item[data-league]').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      if (sel) sel.value = state.league;
      if (state.league !== 'all') openLeaguePage(state.league);
      else { showView('predictions'); renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
 }
    });
    var cs = $('#countrySearch');
    if (cs) cs.addEventListener('input', function () {
      var q = cs.value.trim().toLowerCase();
      $all('.country-group').forEach(function (group) {
        var co = group.getAttribute('data-country-group'), countryMatch = countryLabel(co).toLowerCase().indexOf(q) !== -1;
        var rows = $all('.country-league-row', group), matches = 0;
        rows.forEach(function(row) {
          var match = !q || countryMatch || row.textContent.toLowerCase().indexOf(q) !== -1;
          row.hidden = !match; if (match) matches++;
        });
        group.hidden = !!q && !countryMatch && !matches;
        var panel = $('.country-leagues', group), toggle = $('.country-expand', group);
        var open = q ? !group.hidden : !!opened[co];
        panel.hidden = !open; toggle.setAttribute('aria-expanded', String(open));
      });
    });
  }

  /* ---------- Results & Accuracy ---------- */
  function renderResults() {
    var body1x2 = $('#resultsBody1x2');
    var bodyOu = $('#resultsBodyOu');
    if (!body1x2 && !bodyOu) return;

    var records = DATA.demo === false ? (DATA.recentResults || []) : HISTORY;

    // Keep popular leagues only.
    var popular = {};
    (DATA.popularLeagues || []).forEach(function (lg) { popular[lg.name] = true; });
    var inPopular = records.filter(function (m) { return popular[m.league]; });

    // Keep only the latest 2 rounds per popular league. A "round" is grouped
    // by league + round label; its recency is the newest kickoff date in it.
    var roundDate = {}; // league -> round -> newest date string
    inPopular.forEach(function (m) {
      var rd = m.round || m.date.slice(0, 10);
      var byLeague = roundDate[m.league] || (roundDate[m.league] = {});
      if (!byLeague[rd] || m.date > byLeague[rd]) byLeague[rd] = m.date;
    });
    var latestRounds = {}; // league -> { round: true } for the 2 newest rounds
    Object.keys(roundDate).forEach(function (lg) {
      var rounds = Object.keys(roundDate[lg]).sort(function (a, b) {
        return roundDate[lg][b].localeCompare(roundDate[lg][a]);
      }).slice(0, 2);
      var keep = latestRounds[lg] = {};
      rounds.forEach(function (r) { keep[r] = true; });
    });
    var shown = inPopular.filter(function (m) {
      var rd = m.round || m.date.slice(0, 10);
      return latestRounds[m.league] && latestRounds[m.league][rd];
    });

    // Newest matches first.
    shown.sort(function (a, b) { return b.date.localeCompare(a.date); });

    var hit1x2 = 0, hitScore = 0, hitOu = 0, n = 0;
    var rows1x2 = [], rowsOu = [];
    shown.forEach(function (m) {
      // Prefer the forecast saved before kickoff, fall back to the model so
      // the Tip / Pred. score never collapse to "–" once a result is in.
      var p = (DATA.demo === false ? m.prediction : null) || predictPoisson(m.home, m.away);
      if (!p) return;
      n++;

      var dateCell = esc(m.date.slice(0, 10).split('-').reverse().join('/'));
      var leagueCell = '<td class="col-league">' + renderLeagueBadge(m) + '</td>';
      var matchCellTxt = '<td class="col-match">' + esc(m.home + ' v ' + m.away) + '</td>';
      var resultTotal = m.fh + m.fa;

      // --- 1X2 ---
      var predTip = bestKey(p);
      var actual = m.fh > m.fa ? '1' : (m.fh < m.fa ? '2' : 'X');
      var okTip = predTip === actual;
      if (okTip) hit1x2++;
      if (p.scoreH === m.fh && p.scoreA === m.fa) hitScore++;
      rows1x2.push('<tr><td>' + dateCell + '</td>' + leagueCell + matchCellTxt
        + '<td>' + tipBadge(predTip) + '</td>'
        + '<td><span class="score">' + p.scoreH + '-' + p.scoreA + '</span></td>'
        + '<td><span class="score">' + m.fh + '-' + m.fa + '</span></td>'
        + '<td><span class="verdict ' + (okTip ? 'win' : 'miss') + '">' + (okTip ? 'Hit' : 'Miss') + '</span></td></tr>');

      // --- Over/Under 2.50 ---
      var over = p.pOver >= 0.5;
      var ouTip = over ? 'over' : 'under';
      var ouActual = resultTotal > 2.5;
      var okOu = over === ouActual;
      if (okOu) hitOu++;
      rowsOu.push('<tr><td>' + dateCell + '</td>' + leagueCell + matchCellTxt
        + '<td><span class="ou ' + ouTip + '">' + (over ? 'Over 2.5' : 'Under 2.5') + '</span></td>'
        + '<td><span class="score">' + p.expTotal.toFixed(2) + '</span></td>'
        + '<td><span class="score">' + m.fh + '-' + m.fa + '</span></td>'
        + '<td><span class="verdict ' + (okOu ? 'win' : 'miss') + '">' + (okOu ? 'Hit' : 'Miss') + '</span></td></tr>');
    });

    if (body1x2) body1x2.innerHTML = rows1x2.join('') || '<tr><td colspan="7" class="empty">No recent results from popular leagues.</td></tr>';
    if (bodyOu) bodyOu.innerHTML = rowsOu.join('') || '<tr><td colspan="7" class="empty">No recent results from popular leagues.</td></tr>';

    $('#accOverall').textContent = n ? pct(hit1x2 / n) + '%' : '–';
    $('#accScore').textContent = n ? pct(hitScore / n) + '%' : '–';
    $('#accOu').textContent = n ? pct(hitOu / n) + '%' : '–';
    $('#settled').textContent = n;
    var ha = $('#heroAcc'); if (ha) ha.textContent = n ? pct(hit1x2 / n) + '%' : '–';
    var hou = $('#heroAccOu'); if (hou) hou.textContent = n ? pct(hitOu / n) + '%' : '–';
  }

  /* ---------- Page loading indicator ----------
     Gives instant visual feedback when the user switches menus, so the site
     never feels "stuck" during the brief render. A thin top progress bar plus
     a small corner spinner appear, then finish and fade out automatically. */
  var pageLoader = (function () {
    var barWrap = null, bar = null, spin = null, t1 = null, t2 = null;
    function build() {
      if (barWrap) return;
      barWrap = document.createElement('div');
      barWrap.className = 'page-loader';
      barWrap.setAttribute('aria-hidden', 'true');
      bar = document.createElement('div');
      bar.className = 'page-loader-bar';
      barWrap.appendChild(bar);
      spin = document.createElement('div');
      spin.className = 'page-loader-spin';
      spin.setAttribute('aria-hidden', 'true');
      document.body.appendChild(barWrap);
      document.body.appendChild(spin);
    }
    function run() {
      build();
      clearTimeout(t1); clearTimeout(t2);
      // reset to the start without animating
      barWrap.classList.remove('done');
      barWrap.classList.add('active');
      spin.classList.add('active');
      bar.style.transition = 'none';
      bar.style.width = '0%';
      void bar.offsetWidth; // force reflow so the next width animates
      bar.style.transition = 'width .4s ease';
      bar.style.width = '85%';
      t1 = setTimeout(function () {
        bar.style.width = '100%';
        barWrap.classList.add('done');
        spin.classList.remove('active');
        t2 = setTimeout(function () {
          barWrap.classList.remove('active', 'done');
          bar.style.transition = 'none';
          bar.style.width = '0%';
        }, 260);
      }, 420);
    }
    return { run: run };
  })();

  /* ---------- Home: top prediction highlights (both engines) ---------- */
  function tpTop1x2(p) {
    var k = bestKey(p);
    var v = k === '1' ? p.pHome : (k === '2' ? p.pAway : p.pDraw);
    return { key: k, prob: v };
  }
  function tpTopOU(p) {
    var over = p.pOver, under = 1 - p.pOver;
    return over >= under ? { key: 'Over 2.5', prob: over, side: 'O' } : { key: 'Under 2.5', prob: under, side: 'U' };
  }
  // Kickoff TIME (HH:MM) converted into the user's selected Time Zone setting.
  // Mirrors fmtDate(): prefer the authoritative kickoffUtc instant, else treat
  // the stored string as the data's base timezone. Falls back to the raw time
  // when no timezone override is set or conversion fails.
  function tpWhen(f) {
    var raw = String(f.date || '');
    var rawTime = raw.split(' ')[1] || '';
    if (userSettings.timezone !== 'default') {
      try {
        var parsed = f.kickoffUtc ? new Date(f.kickoffUtc) : null;
        if (!parsed || isNaN(parsed.getTime())) parsed = baseZoneToDate(raw);
        if (parsed && !isNaN(parsed.getTime())) {
          var tzOpt = userSettings.timezone === 'local' ? undefined : userSettings.timezone;
          var tFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tzOpt });
          return tFmt.format(parsed);
        }
      } catch (e) {}
    }
    return rawTime;
  }
  // Kickoff DATE (DD/MM/YYYY) in the user's selected Time Zone, matching tpWhen
  // so a fixture that crosses midnight shows the correct day for that zone.
  function tpDate(f) {
    var raw = String(f.date || '');
    if (userSettings.timezone !== 'default') {
      try {
        var parsed = f.kickoffUtc ? new Date(f.kickoffUtc) : null;
        if (!parsed || isNaN(parsed.getTime())) parsed = baseZoneToDate(raw);
        if (parsed && !isNaN(parsed.getTime())) {
          var tzOpt = userSettings.timezone === 'local' ? undefined : userSettings.timezone;
          var dFmt = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: tzOpt });
          return dFmt.format(parsed);
        }
      } catch (e) {}
    }
    return fmtFull(raw);
  }
  function tpEngine(name, t, market) {
    var cls = market === '1x2' ? ('pk' + t.key) : ('pk' + t.side);
    return '<div class="tp-eng"><span class="tp-eng-name">' + name + '</span>'
      + '<span class="tp-pick ' + cls + '">' + esc(t.key) + '</span>'
      + '<span class="tp-prob">' + pct(t.prob) + '%</span></div>';
  }
  function tpItem(s, market, idx) {
    var f = s.f;
    var po = market === '1x2' ? s.t1 : s.to;
    var kp = market === '1x2' ? s.k1 : s.ko;
    var ai = market === '1x2' ? s.a1 : s.ao;
    var when = tpWhen(f);
    var dateStr = tpDate(f);
    var hidden = (typeof idx === 'number' && idx >= 5) ? ' tp-hidden' : '';
    var badge = (typeof renderLeagueBadge === 'function') ? renderLeagueBadge(f) : '';
    return '<a class="tp-item' + hidden + '" href="#" data-tp-view="predictions">'
      + '<span class="tp-lead">' + badge + '</span>'
      + '<div class="tp-match">'
      +   '<span class="tp-teams">'
      +     '<span class="tp-team"><span class="tp-crest" aria-hidden="true">' + esc(initials(f.home)) + '</span>' + esc(f.home) + '</span>'
      +     '<span class="tp-team"><span class="tp-crest" aria-hidden="true">' + esc(initials(f.away)) + '</span>' + esc(f.away) + '</span>'
      +   '</span>'
      +   '<span class="tp-meta">' + esc(dateStr) + (when ? ' &middot; ' + esc(when) : '') + ' &middot; ' + esc(f.league || '') + '</span>'
      + '</div>'
      + '<div class="tp-engines">' + tpEngine('Poisson', po, market) + tpEngine('KPI', kp, market) + (ai ? tpEngine('Ensemble', ai, market) : '') + '</div>'
      + agreementBadge([po.key, kp.key, ai ? ai.key : null])
      + '</a>';
  }
  // "More" button shown when a Best Choice list holds more than 5 tips.
  // Clicking it reveals the hidden rows (tips 6-10) within the same panel.
  function tpMoreBtn(total) {
    if (!total || total <= 5) return '';
    var extra = total - 5;
    return '<button type="button" class="tp-more-btn" aria-expanded="false">'
      + 'More <span class="tp-more-count">(+' + extra + ')</span></button>';
  }
  function renderHomeTopPicks() {
    var el1 = $('#tp1x2'), elO = $('#tpou');
    if (!el1 && !elO) return;
    var today = todayStr();
    var pool = FIXTURES.filter(function (f) { return dayOf(f) === today && !matchFinished(f); });
    if (pool.length < 5) {
      pool = FIXTURES.filter(function (f) { return dayOf(f) >= today && !matchFinished(f); })
        .sort(function (a, b) { return String(a.date) < String(b.date) ? -1 : 1; });
    }
    // Stage 1: cheap Dixon-Coles pass to shortlist candidates (keeps KPI work small).
    var scored = pool.map(function (f) {
      activeLeague = f.league || null;
      var pois = (f.prediction && f.prediction.pHome != null) ? f.prediction : predictPoisson(f.home, f.away);
      return { f: f, pois: pois, t1: tpTop1x2(pois), to: tpTopOU(pois) };
    });
    var short1 = scored.slice().sort(function (a, b) { return b.t1.prob - a.t1.prob; }).slice(0, 18);
    var shortO = scored.slice().sort(function (a, b) { return b.to.prob - a.to.prob; }).slice(0, 18);
    var seen = {}, union = [];
    short1.concat(shortO).forEach(function (s) { var k = fxKey(s.f); if (!seen[k]) { seen[k] = true; union.push(s); } });
    // Group by league so the KPI stats cache is rebuilt once per league, not per match.
    union.sort(function (a, b) { return String(a.f.league || '') < String(b.f.league || '') ? -1 : 1; });
    // Stage 2: compute KPI for the shortlist and a combined (both-engine) ranking score.
    union.forEach(function (s) {
      activeLeague = s.f.league || null;
      s.kpi = predictKpi(s.f.home, s.f.away, s.f);
      s.k1 = tpTop1x2(s.kpi);
      s.ko = tpTopOU(s.kpi);
      s.ai = predictAi(s.f.home, s.f.away, s.f);
      s.a1 = tpTop1x2(s.ai);
      s.ao = tpTopOU(s.ai);
      s.rank1 = (s.t1.prob + s.k1.prob) / 2;
      s.rankO = (s.to.prob + s.ko.prob) / 2;
    });
    var best1 = union.slice().sort(function (a, b) { return b.rank1 - a.rank1; }).slice(0, 10);
    var bestO = union.slice().sort(function (a, b) { return b.rankO - a.rankO; }).slice(0, 10);
    if (el1) el1.innerHTML = best1.length
      ? best1.map(function (s, i) { return tpItem(s, '1x2', i); }).join('') + tpMoreBtn(best1.length)
      : '<p class="tp-empty">No upcoming fixtures to rank yet.</p>';
    if (elO) elO.innerHTML = bestO.length
      ? bestO.map(function (s, i) { return tpItem(s, 'ou', i); }).join('') + tpMoreBtn(bestO.length)
      : '<p class="tp-empty">No upcoming fixtures to rank yet.</p>';
  }

  /* ---------- Home: Top trend matches (auto-updating) ---------- */
  /* Builds a small set of "trending" fixture cards from the live data on
     every load, so the home page always reflects the latest fixtures.
     Ranking = a blend of model win-probability and goals expectation, with
     strong top-division leagues nudged up and already-finished games dropped. */
  var TREND_BIG_LEAGUES = {
    'Premier League': 3, 'Serie A': 3, 'La Liga': 3, 'Bundesliga': 3,
    'Ligue 1': 3, 'Eredivisie': 2, 'Primeira Liga': 2, 'Championship': 2,
    'S\u00fcper Lig': 2, 'Jupiler Pro League': 2, 'Liga MX': 2,
    'Major League Soccer \u00b7 USA': 2, 'Saudi Pro League': 2, 'Pro League': 1,
    'First Division A': 1, 'Super League': 1, 'Liga Profesional Argentina': 2
  };
  function trendLeagueWeight(name) {
    if (!name) return 0;
    if (TREND_BIG_LEAGUES[name] != null) return TREND_BIG_LEAGUES[name];
    // any league whose name contains a big-league word gets a small nudge
    if (/Premier League|Serie A|La Liga|Bundesliga|Ligue 1/.test(name)) return 1;
    return 0;
  }
  function trendLean(p) {
    if (!p) return null;
    var k = bestKey(p);
    if (k === '1') return { txt: 'Home win', prob: p.pHome };
    if (k === '2') return { txt: 'Away win', prob: p.pAway };
    return { txt: 'Draw', prob: p.pDraw };
  }
  function trendGoalsLine(p) {
    if (!p) return null;
    var over = p.pOver, under = 1 - p.pOver;
    return over >= under ? { txt: 'Over 2.5', prob: over } : { txt: 'Under 2.5', prob: under };
  }
  function trendConfidence(prob) {
    if (prob >= 0.70) return 'high';
    if (prob >= 0.58) return 'medium-high';
    if (prob >= 0.48) return 'medium';
    return 'lean';
  }
  function trendCard(s) {
    var f = s.f;
    var dateStr = tpDate(f);
    var when = tpWhen(f);
    var logo1 = f.homeLogo ? '<img src="' + esc(f.homeLogo) + '" alt="" loading="lazy" width="34" height="34">' : '';
    var logo2 = f.awayLogo ? '<img src="' + esc(f.awayLogo) + '" alt="" loading="lazy" width="34" height="34">' : '';
    var verdict = 'Model favours: ' + esc(s.lean.txt) + ' &middot; ' + esc(s.gline.txt) + ' &middot; <em>Model strength: ' + esc(trendConfidence(s.score01)) + '</em>';
    var sub = esc(f.home) + ' vs ' + esc(f.away) + ' | ' + esc(f.league || '') + ' | ' + esc(dateStr) + (when ? ' &middot; ' + esc(when) : '');
    var prev = (window.PREVIEW_MAP || {})[f.id];
    var open = prev ? '<a class="ha-card" href="' + esc(prev) + '">'
      : '<a class="ha-card" href="index.html#view=predictions" data-home="' + esc(f.home) + '" data-day="' + esc(dayOf(f)) + '">';
    return open
      + '<span class="ha-logos" aria-hidden="true">' + logo1 + '<span class="ha-vs">v</span>' + logo2 + '</span>'
      + '<span class="ha-league">' + esc(f.league || '') + '</span>'
      + '<h3>' + esc(f.home) + ' vs ' + esc(f.away) + '</h3>'
      + '<p>' + esc(s.blurb) + '</p>'
      + '<span class="ha-verdict">' + verdict + '</span>'
      + (prev ? '<span class="ha-more">Read the full preview &rarr;</span>' : '')
      + '</a>';
  }
  function renderHomeTrends() {
    var grid = $('#haGrid');
    if (!grid) return;
    var today = todayStr();
    // Only upcoming fixtures; today first, otherwise the soonest days ahead.
    var pool = FIXTURES.filter(function (f) { return !matchFinished(f) && dayOf(f) >= today; });
    if (!pool.length) {
      // Data snapshot predates "today" (refresh delayed) or the slate is done:
      // fall back to the most recent unplayed fixtures so the row is never blank.
      pool = FIXTURES.filter(function (f) { return !matchFinished(f); });
    }
    if (!pool.length) {
      grid.innerHTML = '<p class="tp-empty">No upcoming fixtures to rank yet.</p>';
      return;
    }
    var scored = pool.map(function (f) {
      activeLeague = f.league || null;
      var pois = (f.prediction && f.prediction.pHome != null) ? f.prediction : predictPoisson(f.home, f.away);
      var lean = trendLean(pois);
      var gline = trendGoalsLine(pois);
      var prob = lean ? lean.prob : 0;
      var goals = gline ? gline.prob : 0;
      var w = trendLeagueWeight(f.league);
      // rank: both markets matter, top leagues preferred, small recency preference
      var score = (prob * 0.55 + goals * 0.35) + w * 0.04;
      return { f: f, lean: lean, gline: gline, prob: prob, goals: goals, score01: prob, rank: score, w: w };
    });
    // Prefer top-division fixtures: take a big-league pool first, fall back if thin.
    // Sanity guard: raw Poisson can output extreme goal totals for lopsided or small-sample
    // fixtures. Don't showcase those outliers (projected total above 4.5) as trending picks.
    var sane = scored.filter(function (s) { var p = s.f.prediction; return !(p && p.expTotal != null && p.expTotal > 4.5); });
    var basePool = sane.length >= 8 ? sane : scored;
    var big = basePool.filter(function (s) { return s.w >= 2 && !/\bW\b|Women|U19|U20|U21|U23|II\b|Reserve/.test(s.f.home + ' ' + s.f.away + ' ' + (s.f.league || '')); });
    var src = big.length >= 4 ? big : basePool;
    var best = src.slice().sort(function (a, b) {
      if (Math.abs(b.rank - a.rank) > 0.001) return b.rank - a.rank;
      return String(a.f.date) < String(b.f.date) ? -1 : 1;
    });
    // de-duplicate to at most one card per fixture
    // Fixtures that have a published preview article come first, so every card can open its article.
    var pmap = window.PREVIEW_MAP || {};
    var withPrev = scored.filter(function (s) { return pmap[s.f.id]; }).sort(function (a, b) {
      if (Math.abs(b.rank - a.rank) > 0.001) return b.rank - a.rank;
      return String(a.f.date) < String(b.f.date) ? -1 : 1;
    });
    best = withPrev.concat(best);
    var seen = {}, picked = [];
    for (var i = 0; i < best.length && picked.length < 4; i++) {
      var key = fxKey(best[i].f);
      if (seen[key]) continue;
      seen[key] = true;
      picked.push(best[i]);
    }
    function blurbFor(s) {
      var f = s.f, parts = [];
      if (s.lean) parts.push(s.lean.txt + ' (' + pct(s.lean.prob) + '%)');
      if (s.gline) parts.push(s.gline.txt.toLowerCase() + ' (' + pct(s.gline.prob) + '%)');
      return 'Model read: ' + parts.join(', ') + '. Expected goals ' + (f.prediction && f.prediction.expTotal != null ? f.prediction.expTotal.toFixed(2) : '\u2014') + '.';
    }
    picked.forEach(function (s) { s.blurb = blurbFor(s); });
    grid.innerHTML = picked.map(trendCard).join('');
    if (!grid._trendBound) {
      grid._trendBound = true;
      // Open the clicked fixture in the live predictions table (not the static archive page).
      grid.addEventListener('click', function (e) {
        var a = e.target && e.target.closest ? e.target.closest('a.ha-card') : null;
        if (!a || !a.getAttribute('data-home')) return;
        e.preventDefault();
        state.league = 'all'; state.country = 'all'; state.tip = 'all'; state.minProb = 0;
        showView('predictions');
        setDay(a.getAttribute('data-day'), true);
        state.search = a.getAttribute('data-home');
        var sb = $('#searchBox'); if (sb) sb.value = state.search;
        renderPredictions();
      });
    }
  }

  /* ---------- Home: Yesterday's Best Choice results ---------- */
  /* Replays the SAME Best Choice selection logic used on the home page, but for
     the most recent completed day, and only keeps the picks that made the cut
     (top 5 1X2 + top 5 Over/Under 2.5). Each row shows the real final score and
     whether the tip actually landed (HIT / miss). */
  function hyAiPick(s, market) {
    var f = s.f;
    if (!f.prediction || f.prediction.pHome == null) return null;
    var po = market === '1x2' ? s.t1 : s.to;
    var ai = s.ai;
    if (!ai) return null;
    var a = market === '1x2' ? s.a1 : s.ao;
    return (a && a.key === po.key) ? a.key : null;
  }
  function hyFinished(f) {
    return !!f && (f.status === 'FT' || f.status === 'AET' || f.status === 'PEN') && f.fh != null && f.fa != null;
  }
  function hy1x2Hit(f, key) {
    if (!hyFinished(f)) return null;
    var real = f.fh > f.fa ? '1' : (f.fh < f.fa ? '2' : 'X');
    return real === key;
  }
  function hyOuHit(f, side) {
    if (!hyFinished(f)) return null;
    var tot = f.fh + f.fa;
    return side === 'O' ? tot > 2.5 : tot < 2.5;
  }
  function hyRow(s, market, hidden) {
    var f = s.f;
    if (!hyFinished(f)) return '';
    var badge = (typeof renderLeagueBadge === 'function') ? renderLeagueBadge(f) : esc(f.league || '');
    var ht = (f.ht && f.ht.length === 2 && f.ht[0] != null && f.ht[1] != null) ? (f.ht[0] + '-' + f.ht[1]) : '&ndash;';
    var tip, hit;
    if (market === '1x2') {
      var k = s.t1.key;
      tip = k === '1' ? 'Home win' : (k === '2' ? 'Away win' : 'Draw');
      hit = hy1x2Hit(f, k);
    } else {
      tip = s.to.key;
      hit = hyOuHit(f, s.to.side);
    }
    var flag = (hit === null) ? '<span class="hy-flag hy-pending">&ndash;</span>'
      : (hit ? '<span class="hy-flag hy-hit">\u2713 HIT</span>' : '<span class="hy-flag hy-miss">miss</span>');
    var aiNote = hyAiPick(s, market);
    var tag = market === '1x2' ? '1X2' : 'O/U';
    return '<tr' + (hidden ? ' class="hy-hidden"' : '') + '>'
      + '<td class="col-league">' + badge + '</td>'
      + '<td class="col-match">' + esc(f.home + ' v ' + f.away) + '</td>'
      + '<td><span class="hy-mkt">' + tag + '</span> ' + esc(tip) + (aiNote ? ' <span class="hy-ai" title="Ensemble agrees">ENS</span>' : '') + '</td>'
      + '<td><span class="score">' + ht + '</span></td>'
      + '<td><span class="score">' + f.fh + '-' + f.fa + '</span></td>'
      + '<td>' + flag + '</td>'
      + '</tr>';
  }
  function renderYesterday() {
    var body = $('#hyBody');
    if (!body) return;
    // The day we want: yesterday relative to the live clock, but fall back to
    // the most recent completed day in the data so the panel is never blank.
    var yDay = addDays(REF, -1);
    var scored = FIXTURES.filter(hyFinished);
    var usedDay = yDay;
    var dayFixtures = scored.filter(function (f) { return dayOf(f) === yDay; });
    if (!dayFixtures.length) {
      var dsSorted = scored.map(dayOf).sort();
      if (dsSorted.length) {
        usedDay = dsSorted[dsSorted.length - 1];
        dayFixtures = scored.filter(function (f) { return dayOf(f) === usedDay; });
      }
    }
    if (!dayFixtures.length) {
      body.innerHTML = '<tr><td colspan="6" class="empty">No Best Choice results to show yet.</td></tr>';
      var hdE = $('#hyDate'); if (hdE) hdE.textContent = '';
      return;
    }
    // Stage 1: shortlist exactly like renderHomeTopPicks does.
    var stage1 = dayFixtures.map(function (f) {
      var pois = (f.prediction && f.prediction.pHome != null) ? f.prediction : null;
      if (!pois) return null;
      return { f: f, t1: tpTop1x2(pois), to: tpTopOU(pois) };
    }).filter(Boolean);
    if (!stage1.length) {
      body.innerHTML = '<tr><td colspan="6" class="empty">No Best Choice results to show yet.</td></tr>';
      var hdE2 = $('#hyDate'); if (hdE2) hdE2.textContent = '';
      return;
    }
    var short1 = stage1.slice().sort(function (a, b) { return b.t1.prob - a.t1.prob; }).slice(0, 18);
    var shortO = stage1.slice().sort(function (a, b) { return b.to.prob - a.to.prob; }).slice(0, 18);
    var seen = {}, union = [];
    short1.concat(shortO).forEach(function (s) { var k = fxKey(s.f); if (!seen[k]) { seen[k] = true; union.push(s); } });
    // Stage 2: KPI + AI, grouped by league for cache friendliness.
    union.sort(function (a, b) { return String(a.f.league || '') < String(b.f.league || '') ? -1 : 1; });
    union.forEach(function (s) {
      activeLeague = s.f.league || null;
      s.kpi = predictKpi(s.f.home, s.f.away, s.f);
      s.k1 = tpTop1x2(s.kpi);
      s.ko = tpTopOU(s.kpi);
      s.ai = predictAi(s.f.home, s.f.away, s.f);
      s.a1 = tpTop1x2(s.ai);
      s.ao = tpTopOU(s.ai);
      s.rank1 = (s.t1.prob + s.k1.prob) / 2;
      s.rankO = (s.to.prob + s.ko.prob) / 2;
    });
    var best1 = union.slice().sort(function (a, b) { return b.rank1 - a.rank1; }).slice(0, 15);
    var bestO = union.slice().sort(function (a, b) { return b.rankO - a.rankO; }).slice(0, 15);
    var rows = best1.map(function (s, i) { return hyRow(s, '1x2', i >= 5); })
      .concat(bestO.map(function (s, i) { return hyRow(s, 'ou', i >= 5); }))
      .filter(Boolean).join('');
    body.innerHTML = rows || '<tr><td colspan="6" class="empty">No Best Choice picks for this day.</td></tr>';
    var hyMoreBtn = $('#hyMore');
    if (hyMoreBtn) {
      var hiddenCount = body.querySelectorAll('tr.hy-hidden').length;
      if (hiddenCount > 0) {
        hyMoreBtn.hidden = false;
        hyMoreBtn.setAttribute('aria-expanded', 'false');
        var cnt = hyMoreBtn.querySelector('.tp-more-count');
        if (cnt) cnt.textContent = '(+' + hiddenCount + ')';
        hyMoreBtn.firstChild && (hyMoreBtn.childNodes[0].nodeValue = 'More ');
      } else {
        hyMoreBtn.hidden = true;
      }
    }
    var hd = $('#hyDate');
    if (hd) hd.textContent = showDay(usedDay);
  }

  /* ---------- Top 20 predictions (full week, dedicated view) ---------- */

  /* Compute the current "active week" for the Top 20 view.
     The week always starts on Monday and ends on Sunday.
     If today is Mon-Sun, the week is [this Monday .. this Sunday].
     When every fixture in that window is finished, the week auto-advances
     to the NEXT Monday-Sunday so the Top 20 resets for the new week. */
  function top20Week() {
    var today = todayStr();
    var dow = parseDay(today).getDay(); // 0=Sun 1=Mon … 6=Sat
    var mondayOff = dow === 0 ? -6 : 1 - dow;          // days back to Monday
    var monday = addDays(today, mondayOff);
    var sunday = addDays(monday, 6);
    // Check if all fixtures Mon-Sun are finished; if so, jump to next week
    var inWindow = FIXTURES.filter(function (f) {
      var d = dayOf(f); return d >= monday && d <= sunday;
    });
    var allDone = inWindow.length > 0 && inWindow.every(matchFinished);
    if (allDone) {
      monday = addDays(monday, 7);
      sunday = addDays(sunday, 7);
    }
    return { start: monday, end: sunday };
  }

  function renderTop20() {
    var el1 = $('#top20_1x2'), elO = $('#top20_ou');
    if (!el1 && !elO) return;
    var wk = top20Week();
    // Set the date range header
    var rangeEl = $('#top20Range');
    if (rangeEl) {
      rangeEl.textContent = fmtFull(wk.start) + ' \u2013 ' + fmtFull(wk.end);
    }
    // Use all upcoming (not-finished) fixtures in the active week
    var pool = FIXTURES.filter(function (f) {
      var d = dayOf(f); return d >= wk.start && d <= wk.end && !matchFinished(f);
    });
    // Stage 1: cheap Poisson pass to shortlist candidates
    var scored = pool.map(function (f) {
      activeLeague = f.league || null;
      var pois = (f.prediction && f.prediction.pHome != null) ? f.prediction : predictPoisson(f.home, f.away);
      return { f: f, pois: pois, t1: tpTop1x2(pois), to: tpTopOU(pois) };
    });
    var short1 = scored.slice().sort(function (a, b) { return b.t1.prob - a.t1.prob; }).slice(0, 50);
    var shortO = scored.slice().sort(function (a, b) { return b.to.prob - a.to.prob; }).slice(0, 50);
    var seen = {}, union = [];
    short1.concat(shortO).forEach(function (s) { var k = fxKey(s.f); if (!seen[k]) { seen[k] = true; union.push(s); } });
    // Group by league so the KPI stats cache is rebuilt once per league
    union.sort(function (a, b) { return String(a.f.league || '') < String(b.f.league || '') ? -1 : 1; });
    // Stage 2: compute KPI for the shortlist
    union.forEach(function (s) {
      activeLeague = s.f.league || null;
      s.kpi = predictKpi(s.f.home, s.f.away, s.f);
      s.k1 = tpTop1x2(s.kpi);
      s.ko = tpTopOU(s.kpi);
      s.ai = predictAi(s.f.home, s.f.away, s.f);
      s.a1 = tpTop1x2(s.ai);
      s.ao = tpTopOU(s.ai);
      s.rank1 = (s.t1.prob + s.k1.prob) / 2;
      s.rankO = (s.to.prob + s.ko.prob) / 2;
    });
    var best1 = union.slice().sort(function (a, b) { return b.rank1 - a.rank1; }).slice(0, 20);
    var bestO = union.slice().sort(function (a, b) { return b.rankO - a.rankO; }).slice(0, 20);
    // Both panels always visible, side by side
    if (el1) el1.innerHTML = best1.length
      ? best1.map(function (s) { return tpItem(s, '1x2'); }).join('')
      : '<p class="tp-empty">No upcoming fixtures to rank yet.</p>';
    if (elO) elO.innerHTML = bestO.length
      ? bestO.map(function (s) { return tpItem(s, 'ou'); }).join('')
      : '<p class="tp-empty">No upcoming fixtures to rank yet.</p>';
  }

  function showView(view) {
    pageLoader.run();
    // Persist the active view in the URL so a page refresh / shared link lands
    // back on the same section instead of always resetting to Home. League
    // pages keep their own #league= route and are left untouched here.
    if (view !== 'league') {
      if (view === 'home') {
        // Clean URL for Home (also clears any lingering #view= / #league= hash).
        if (location.hash) history.replaceState(null, '', location.pathname + location.search);
      } else {
        var vh = '#view=' + view;
        if (location.hash !== vh) history.replaceState(null, '', location.pathname + location.search + vh);
      }
    }
    $all('.view').forEach(function (v) { v.hidden = v.id !== 'view-' + view; });
    // Gentle fade-in on the view that just became visible, so the switch feels responsive.
    var shown = $('#view-' + view);
    if (shown) { shown.classList.remove('pb-switching'); void shown.offsetWidth; shown.classList.add('pb-switching'); }
    // Render Top 20 when that view is shown
    if (view === 'top') renderTop20();
    $all('.nav-btn').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-view') === view); });
    var nav = $('#menuToggle');
    if (nav) nav.setAttribute('aria-expanded', 'false');
    $('.main-nav').classList.remove('open');
  }


  /* ---------- Dedicated league routes ---------- */
  var leaguePageState = { name: '', tab: 'overview', date: '', market: '1x2', limit: 50 };
  function leagueByName(name) {
    return CATALOG.find(function (lg) { return lg.name === name; });
  }
  function leagueLink(lg) { return '#league=' + encodeURIComponent(lg.id != null ? lg.id : lg.name); }
  function openLeaguePage(name) {
    var lg = leagueByName(name); if (!lg) return;
    if (leaguePageState.name !== name) {
      leaguePageState.name = name; leaguePageState.date = ''; leaguePageState.tab = 'overview'; leaguePageState.limit = 50;
    }
    state.league = name; state.country = 'all';
    var filter = $('#leagueFilter'); if (filter) filter.value = name;
    $all('.side-item[data-league]').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-league') === name); });
    if (location.hash !== leagueLink(lg)) history.pushState(null, '', leagueLink(lg));
    showView('league'); renderLeaguePage();
  }
  function leagueRoute() {
    if (location.hash.indexOf('#league=') !== 0) { showView('predictions'); return; }
    var value; try { value = decodeURIComponent(location.hash.slice(8)); } catch (e) { return; }
    var lg = CATALOG.find(function (x) { return String(x.id) === value || x.name === value; });
    if (lg) openLeaguePage(lg.name);
    else { showView('predictions'); }
  }
  function leagueRows(name) {
    var season = (DATA.seasons || {})[name], found = {};
    var extra = ((DATA.leagueFixtures || {})[name] || []);
    HISTORY.concat(extra, FIXTURES).forEach(function (f) {
      if (f.league !== name || (season != null && f.season != null && String(f.season) !== String(season))) return;
      found[f.id != null ? f.id : fxKey(f)] = f;
    });
    return Object.keys(found).map(function (key) { return found[key]; });
  }
  function leagueFinished(f) { return ['FT', 'AET', 'PEN'].indexOf(f.status) >= 0 || (!f.status && f.fh != null && f.fa != null); }

  /* True when a match is completed (FT/AET/PEN) or cancelled/postponed permanently.
     Used by Top 20 and Top 5 to skip fixtures that are no longer upcoming. */
  function matchFinished(f) {
    if (['FT','AET','PEN'].indexOf(f.status) >= 0) return true;
    if (['CANC','ABD','AWD','WO'].indexOf(f.status) >= 0) return true;
    if (!f.status && f.fh != null && f.fa != null) return true; // old data without status but has full-time score
    return false;
  }
  // Keep the full latest-results round and next/live round, without pagination.
  function leagueRoundKey(f) { return f.round || f.date.slice(0, 10); }
  function leagueOverviewGroups(recent, upcoming, now) {
    var results = recent.slice().sort(function (a, b) { return b.date.localeCompare(a.date); });
    var pending = upcoming.slice().sort(function (a, b) { return a.date.localeCompare(b.date); });
    var next = pending.find(function (f) { return f.live || ['1H','HT','2H','ET','BT','P','INT'].indexOf(f.status) >= 0; })
      || pending.find(function (f) { return Date.parse(f.date) >= now && ['PST','SUSP'].indexOf(f.status) < 0; });
    var groups = [];
    function add(label, source, first) {
      if (!first) return;
      var key = leagueRoundKey(first);
      groups.push({ title: label + ' · ' + key, rows: source.filter(function (f) { return leagueRoundKey(f) === key; }).sort(function (a,b) { return a.date.localeCompare(b.date); }) });
    }
    add('Latest results', results, results[0]);
    add('Upcoming / live', pending, next);
    return groups;
  }
  function standingZone(description) {
    var text = String(description || '').toLowerCase();
    if (/relegation|relegated/.test(text)) return 'relegation';
    if (/champions league/.test(text)) return 'champions';
    if (/europa league/.test(text)) return 'europa';
    return '';
  }
  function standingsLegend() {
    return '<div class="lp-legend" aria-label="Standings legend"><span><i class="lp-zone champions"></i>Champions League</span><span><i class="lp-zone europa"></i>Europa League</span><span><i class="lp-zone relegation"></i>Relegation</span><small>Row markers use API-Football qualification descriptions only; applicable zones vary by competition.</small></div>';
  }
  function leagueStandings(name) {
    var groups = (DATA.standingsTables || {})[name] || [];
    if (!groups.length) return '<p class="empty">Standings are unavailable for this competition. Cups may not have a league table.</p>';
    function val(x) { return x == null ? '—' : esc(x); }
    return groups.map(function (group, index) {
      var label = group[0] && group[0].group;
      return '<h3>' + esc(label || (groups.length > 1 ? 'Group ' + (index + 1) : 'Overall table')) + '</h3><div class="lp-standings-scroll"><table class="lp-standings"><thead><tr><th>#</th><th>Team</th><th>Pts</th><th>P</th><th>W</th><th>D</th><th>L</th><th>GD</th></tr></thead><tbody>'
        + group.map(function (r) {
          var a = r.all || {};
          return '<tr><td>' + (standingZone(r.description) ? '<i class="lp-zone ' + standingZone(r.description) + '" title="' + esc(r.description) + '"></i>' : '') + val(r.rank) + '</td><td title="' + esc(r.description || '') + '">' + esc((r.team || {}).name) + '</td><td><b>' + val(r.points) + '</b></td><td>' + val(a.played) + '</td><td>' + val(a.win) + '</td><td>' + val(a.draw) + '</td><td>' + val(a.lose) + '</td><td>' + val(r.goalsDiff) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    }).join('');
  }
  function leagueMatchRow(f) {
    var finished = leagueFinished(f), p = null;
    // Do not produce retrospective forecasts for completed matches.
    if (finished) p = f.prediction || null;
    else p = state.engine === 'poisson' && f.prediction ? f.prediction : predict(f.home, f.away, f.league, f);
    var ou = leaguePageState.market === 'ou';
    var k = fxKey(f), checked = state.selection[k] ? ' checked' : '';
    var status = finished && p ? 'Saved before kickoff' : (!finished ? 'Model estimate' : 'No saved forecast');
    // Shared leading cells — identical column structure to the main predictions table.
    var common = '<td class="col-pick"><input type="checkbox" class="pick-cb" data-key="' + esc(k) + '"' + checked + (finished ? ' disabled' : '') + ' aria-label="Select ' + esc(f.home + ' vs ' + f.away) + '"></td>'
      + '<td class="col-date">' + fmtDate(f.date, f.kickoffUtc) + '</td>'
      + '<td class="col-league">' + renderLeagueBadge(f) + '</td>'
      + '<td class="col-match">' + matchCell(f) + '</td>'
      + '<td class="col-live">' + resultLiveCell(f) + '</td>';
    if (ou) {
      if (!p) return '<tr>' + common + '<td>—</td><td>—</td><td>—</td><td title="' + esc(status) + '">—</td>' + oddsCell(f, 'ou', 'over') + '</tr>';
      var over = p.pOver, under = 1 - over, tip = over >= 0.5 ? 'over' : 'under';
      return '<tr>' + common
        + '<td><span class="score">' + p.expTotal.toFixed(2) + '</span></td>'
        + '<td><span class="ou over">' + pct(over) + '<span class="pct-sym">%</span></span></td>'
        + '<td><span class="ou under">' + pct(under) + '<span class="pct-sym">%</span></span></td>'
        + '<td title="' + esc(status) + '"><span class="ou ' + tip + '">' + (tip === 'over' ? 'Over 2.5' : 'Under 2.5') + '</span></td>'
        + oddsCell(f, 'ou', tip)
        + '</tr>';
    }
    if (!p) return '<tr>' + common + '<td>—</td><td>—</td><td>—</td><td title="' + esc(status) + '">—</td><td>—</td>' + oddsCell(f, '1x2', '1') + '</tr>';
    var best = bestKey(p);
    return '<tr>' + common
      + '<td>' + probCell(p.pHome, '1', best) + '</td>'
      + '<td>' + probCell(p.pDraw, 'X', best) + '</td>'
      + '<td>' + probCell(p.pAway, '2', best) + '</td>'
      + '<td title="' + esc(status) + '">' + tipBadge(best) + '</td>'
      + '<td><span class="score">' + p.scoreH + '-' + p.scoreA + '</span></td>'
      + oddsCell(f, '1x2', best)
      + '</tr>';
  }
  function renderLeaguePage() {
    var host = $('#leaguePage'), name = leaguePageState.name, lg = leagueByName(name);
    if (!host || !lg) return;
    var rows = leagueRows(name), upcoming = rows.filter(function (f) { return !leagueFinished(f) && ['CANC','ABD','AWD','WO'].indexOf(f.status) < 0; }), recent = rows.filter(leagueFinished);
    var groups = leagueOverviewGroups(recent, upcoming, Date.now());
    if (leaguePageState.date) groups = groups.map(function (g) {
      return { title: g.title, rows: g.rows.filter(function (f) { return f.date.slice(0,10) === leaguePageState.date; }) };
    }).filter(function (g) { return g.rows.length; });
    var list = [].concat.apply([], groups.map(function (g) { return g.rows; }));
    var ou = leaguePageState.market === 'ou', cols = ou ? 10 : 11;
    var body = groups.map(function (g) { return '<tr class="lp-round"><th scope="rowgroup" colspan="' + cols + '">' + esc(g.title) + '</th></tr>' + g.rows.map(leagueMatchRow).join(''); }).join('');
    var booknames = {};
    rows.forEach(function (r) { ((r.odds || {}).bookmakers || []).forEach(function (b) { booknames[b.id] = b.name; }); });
    host.innerHTML = '<header class="lp-title"><div><h1>' + esc(lg.displayName || name) + '</h1><p>' + esc(countryLabel(lg.country || '')) + ' · Season ' + esc((DATA.seasons || {})[name] || lg.season || '—') + '</p></div><button type="button" class="lp-button" data-lp-action="back">← Predictions</button></header>'
      + '<div class="lp-grid"><div class="lp-main"><div class="lp-controls"><p class="lp-round-summary">Latest results &amp; upcoming round · Full match lists</p>'
      + '<div class="lp-options"><label>Market<select data-lp-select="market"><option value="1x2"' + (!ou ? ' selected' : '') + '>1X2</option><option value="ou"' + (ou ? ' selected' : '') + '>Over/Under 2.5</option></select></label><label>Model<select data-lp-select="engine"><option value="poisson"' + (state.engine === 'poisson' ? ' selected' : '') + '>Poisson</option><option value="random"' + (state.engine === 'random' ? ' selected' : '') + '>KPI</option><option value="ai"' + (state.engine === 'ai' ? ' selected' : '') + '>AI</option></select></label><label>Bookmaker<select data-lp-select="book"><option value="best">Best available</option>' + Object.keys(booknames).map(function (id) { return '<option value="' + esc(id) + '"' + (String(id) === selectedBookmaker ? ' selected' : '') + '>' + esc(booknames[id]) + '</option>'; }).join('') + '</select></label></div></div>'
      + '<div class="table-wrap lp-table-wrap"><table class="pred-table lp-table' + (ou ? ' ou-mode' : '') + '"><thead>' + HEADS[ou ? 'ou' : '1x2'] + '</thead><tbody>' + body + '</tbody></table>' + (!list.length ? '<p class="empty">No ' + (leaguePageState.tab === 'recent' ? 'completed matches' : 'matches in the latest and upcoming rounds') + ' available' + (leaguePageState.date ? ' on this date' : '') + '.</p>' : '') + '</div>'
      + '<p class="lp-note">Match times: ' + esc(DATA.timezone || 'UTC') + '. Updated: ' + esc(DATA.generatedAt || 'Not available') + '. Live scores are update snapshots. Completed matches show only forecasts saved before kickoff; — means unavailable. Odds and model estimates are not guarantees.</p></div>'
      + '<aside class="lp-aside"><section class="lp-card"><h2>Match calendar</h2><label>Date<input type="date" data-lp-select="date" value="' + esc(leaguePageState.date) + '"></label><button class="lp-button" data-lp-action="clear-date">All dates</button><p class="lp-muted">Filters these two round lists. Clear the date to see every match.</p></section><section class="lp-card"><h2>Standings</h2>' + leagueStandings(name) + '</section>' + standingsLegend() + '</aside></div>';
    $all('.pick-cb', host).forEach(function (cb) { cb.addEventListener('change', function () { var key = cb.getAttribute('data-key'); if (cb.checked) state.selection[key] = true; else delete state.selection[key]; updateSelBadges(); }); });
    updateSelBadges();
  }
  function initLeaguePages() {
    var host = $('#leaguePage'); if (!host) return;
    host.addEventListener('click', function (e) {
      var tab = e.target.closest('[data-lp-tab]'), action = e.target.closest('[data-lp-action]');
      if (tab) { leaguePageState.tab = tab.getAttribute('data-lp-tab'); leaguePageState.limit = 50; renderLeaguePage(); }
      if (action) {
        var a = action.getAttribute('data-lp-action');
        if (a === 'back') { state.period = 'all'; showView('predictions'); renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
 }
        if (a === 'more') { leaguePageState.limit += 50; renderLeaguePage(); }
        if (a === 'clear-date') { leaguePageState.date = ''; leaguePageState.limit = 50; renderLeaguePage(); }
      }
    });
    host.addEventListener('change', function (e) {
      var key = e.target.getAttribute('data-lp-select'); if (!key) return;
      if (key === 'market') leaguePageState.market = e.target.value;
      if (key === 'engine') setEngine(e.target.value);
      if (key === 'book') { selectedBookmaker = e.target.value; var el = $('#bookmakerFilter'); if (el) el.value = selectedBookmaker; }
      if (key === 'date') { leaguePageState.date = e.target.value; leaguePageState.limit = 50; }
      renderLeaguePage();
    });
    window.addEventListener('hashchange', routeHash);
    window.addEventListener('popstate', routeHash);
    routeHash(true);
  }

  // Central hash router: restores the right section on load / back / forward so
  // refreshing the page keeps you on the view you were on (not Home).
  var MAIN_VIEWS = { home: 1, top: 1, predictions: 1, results: 1, how: 1 };
  function routeHash(initial) {
    var h = location.hash || '';
    if (h.indexOf('#league=') === 0) { leagueRoute(); return; }
    if (h.indexOf('#view=') === 0) {
      var hp = h.slice(6).split('&'), v = hp[0], wantMode = '';
      hp.slice(1).forEach(function (kv) { if (kv.indexOf('mode=') === 0) wantMode = kv.slice(5); });
      if (MAIN_VIEWS[v]) {
        showView(v);
        if (v === 'predictions' && { '1x2': 1, ou: 1, stats: 1, selection: 1 }[wantMode]) setMode(wantMode);
        return;
      }
    }
    // Empty / unrecognised hash means Home. On first load Home is already the
    // default visible view, so skip the redundant switch (avoids a loader
    // flash); only switch when navigating back to an empty hash at runtime.
    if (h === '' && !initial) showView('home');
  }

  /* ---------- live score polling ----------
     A tiny companion workflow publishes a small live.json to a dedicated
     `live-data` branch every ~5 minutes (one API-Football request per run,
     key stays server-side). The browser polls that raw file and overlays the
     current scores onto the matching fixtures, then re-renders — no API key is
     ever exposed to the client and the heavy site build is never redeployed
     just for a score change. */
  var LIVE_FEED_URL = (window.DATA && window.DATA.liveFeedUrl)
    || 'https://raw.githubusercontent.com/chitaproum/goalpre.com/live-data/live.json';
  var LIVE_POLL_MS = 75000;          // ~75s client poll (feed itself updates ~5min)
  var liveFixtureIndex = null;        // { fixtureId(String) : fixtureObject }
  var liveAppliedIds = {};            // ids currently shown live via the feed

  function buildLiveIndex() {
    liveFixtureIndex = {};
    for (var i = 0; i < FIXTURES.length; i++) {
      var f = FIXTURES[i];
      if (f && f.id != null) liveFixtureIndex[String(f.id)] = f;
    }
  }

  function applyLiveFeed(feed) {
    if (!liveFixtureIndex) buildLiveIndex();
    // v2 feed uses the short "f" key with positional arrays [h,a,el,st];
    // v1 used "fixtures" with {h,a,el,st} objects. Accept either.
    var map = (feed && (feed.f || feed.fixtures)) || {};
    var nowApplied = {}, changed = false;
    // Overlay current scores onto any fixture we actually hold.
    for (var id in map) {
      if (!Object.prototype.hasOwnProperty.call(map, id)) continue;
      var f = liveFixtureIndex[id];
      if (!f) continue;              // live match we don't track; ignore
      var m = map[id], h, a, el, st;
      if (Array.isArray(m)) { h = m[0]; a = m[1]; el = m[2]; st = m[3]; }
      else { m = m || {}; h = m.h; a = m.a; el = m.el; st = m.st; }
      f.live = true;
      f.currentHome = h;
      f.currentAway = a;
      f.elapsed = el;
      if (st) f.status = st;
      nowApplied[id] = true;
      changed = true;
    }
    // A fixture that dropped out of the feed has finished playing; stop showing
    // it as live (final score is reconciled by the next full data refresh).
    for (var prev in liveAppliedIds) {
      if (nowApplied[prev]) continue;
      var pf = liveFixtureIndex[prev];
      if (pf) { pf.live = false; changed = true; }
    }
    liveAppliedIds = nowApplied;
    return changed;
  }

  function refreshAfterLive() {
    try { renderPredictions(); } catch (e) {}
    try { renderHomeTopPicks(); } catch (e) {}
    try { renderHomeTrends(); } catch (e) {}
    try { renderYesterday(); } catch (e) {}
    var info = $('#dataStatus');
    if (info && Object.keys(liveAppliedIds).length) {
      // Non-destructive hint that live scores are flowing.
      if (info.textContent.indexOf('Live scores') < 0) {
        info.textContent += ' · Live scores on';
      }
    }
  }

  function pollLiveScores() {
    var url = LIVE_FEED_URL + (LIVE_FEED_URL.indexOf('?') < 0 ? '?' : '&') + 't=' + Date.now();
    fetch(url, { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (feed) {
        if (!feed) return;
        if (applyLiveFeed(feed)) refreshAfterLive();
      })
      .catch(function () { /* offline / feed missing: keep last known state */ });
  }

  function startLivePolling() {
    if (typeof fetch !== 'function') return;   // very old browser: skip gracefully
    buildLiveIndex();
    pollLiveScores();                           // immediate first pull
    setInterval(pollLiveScores, LIVE_POLL_MS);
  }

  /* ---------- init / wiring ---------- */
  function init() {
    initBookmakers();
    buildSidebar();
    buildDayStrip();
    var info = $('#dataStatus');
    if (info) {
      info.textContent = DATA.demo === false && DATA.generatedAt ? 'API-Football · Updated ' + DATA.generatedAt.replace('T',' ').slice(0,16) + ' UTC · Match times: ' + DATA.timezone : 'Waiting for first API-Football update';
      if (DATA.generatedAt && Date.now() - new Date(DATA.generatedAt).getTime() > 7200000) info.textContent += ' · Data may be stale';
    }
    renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }

    renderResults();
    var todayIso = todayStr();
    var todayMatchesList = FIXTURES.filter(function (f) {
      var d = String(f.date || '');
      return d.indexOf(todayIso) === 0 || d.slice(0, 10) === todayIso;
    });
    var todayLeagueSet = {};
    todayMatchesList.forEach(function (f) { if (f.league) todayLeagueSet[f.league] = true; });

    var hm = $('#heroMatches'); if (hm) hm.textContent = todayMatchesList.length;
    var hl = $('#heroLeagues'); if (hl) hl.textContent = Object.keys(todayLeagueSet).length;
    renderHomeTopPicks();
    renderHomeTrends();
    renderYesterday();
    // Additive timezone listener: the primary tzSel change handlers refresh the
    // predictions/results/league views but not the home panels, so bind one more
    // that re-renders the home Best Choice / trends / yesterday blocks on tz change.
    var tzSelHome = $('#tzSelect');
    if (tzSelHome) {
      tzSelHome.addEventListener('change', function () {
        try { renderHomeTopPicks(); } catch (e) {}
        try { renderHomeTrends(); } catch (e) {}
        try { renderYesterday(); } catch (e) {}
      });
    }
    var tt = $('#themeToggle');
    if (tt) {
      var sync = function () {
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        tt.innerHTML = dark ? '&#9728;' : '&#9790;';
        tt.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
      };
      sync();
      tt.addEventListener('click', function () {
        var dark = document.documentElement.getAttribute('data-theme') !== 'dark';
        document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
        try { localStorage.setItem('pbt-theme', dark ? 'dark' : 'light'); } catch (e) {}
        sync();
      });
    }

    $all('.mode-btn').forEach(function (b) {
      b.addEventListener('click', function () { setMode(b.getAttribute('data-mode')); });
    });
    $all('[data-density]').forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-density') === density ? 'true' : 'false');
      b.addEventListener('click', function () { setDensity(b.getAttribute('data-density')); });
    });
    $all('.eng-btn').forEach(function (b) {
      b.addEventListener('click', function () { setEngine(b.getAttribute('data-engine')); });
    });
    $all('.nav-btn').forEach(function (b) {
      b.addEventListener('click', function () { showView(b.getAttribute('data-view')); });
    });
    // Home page call-to-action buttons jump to the matching view.
    $all('.home-cta[data-view]').forEach(function (b) {
      b.addEventListener('click', function () { showView(b.getAttribute('data-view')); });
    });
    // Inline text links inside the intro copy jump to the matching view.
    $all('.inline-link[data-view]').forEach(function (b) {
      b.addEventListener('click', function () { showView(b.getAttribute('data-view')); });
    });
    // Home page period buttons (e.g. TOP 20) jump to predictions with that period.
    $all('.home-cta[data-period]').forEach(function (b) {
      b.addEventListener('click', function () { showView('predictions'); setPeriod(b.getAttribute('data-period')); });
    });
    // Home top-pick cards jump to the full predictions table.
    document.addEventListener('click', function (e) {
      var node = e.target, hit = null;
      while (node && node.nodeType === 1) {
        if (node.classList && node.classList.contains('tp-more-btn')) {
          e.preventDefault();
          if (node.id === 'hyMore') {
            var hyBody = $('#hyBody');
            if (hyBody) {
              var hyHidden = hyBody.querySelectorAll('tr.hy-hidden');
              for (var h = 0; h < hyHidden.length; h++) hyHidden[h].classList.remove('hy-hidden');
            }
            node.setAttribute('aria-expanded', 'true');
            node.style.display = 'none';
            return;
          }
          var list = node.parentNode;
          if (list) {
            var hiddenRows = list.querySelectorAll('.tp-item.tp-hidden');
            for (var j = 0; j < hiddenRows.length; j++) hiddenRows[j].classList.remove('tp-hidden');
          }
          node.setAttribute('aria-expanded', 'true');
          node.style.display = 'none';
          return;
        }
        node = node.parentNode;
      }
      node = e.target; hit = null;
      while (node && node.nodeType === 1) {
        if (node.classList && node.classList.contains('tp-item')) { hit = node; break; }
        node = node.parentNode;
      }
      if (hit) { e.preventDefault(); showView('predictions'); }
    });
    var lf = $('#leagueFilter');
    if (lf) lf.addEventListener('change', function () {
      state.league = lf.value; state.country = 'all';
      $all('.side-item[data-country]').forEach(function(b){b.classList.remove('active');});
      $all('.side-item[data-league]').forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-league') === state.league);
      });
      renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }

    });
    var tf = $('#tipFilter');
    if (tf) tf.addEventListener('change', function () { state.tip = tf.value; renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
 });
    var pf = $('#probFilter');
    if (pf) pf.addEventListener('change', function () { state.minProb = parseInt(pf.value, 10) || 0; renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
 });
    var sb = $('#searchBox');
    if (sb) sb.addEventListener('input', function () { state.search = sb.value.trim(); renderPredictions();

    // Bind Settings UI (Timezone & Odds Format)
    var tzSel = $('#tzSelect');
    if (tzSel) {
      tzSel.value = userSettings.timezone;
      tzSel.addEventListener('change', function () {
        userSettings.timezone = tzSel.value;
        localStorage.setItem('pb_tz', tzSel.value); location.reload(); return;
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
    var oddsSel = $('#oddsFormatSelect');
    if (oddsSel) {
      oddsSel.value = userSettings.oddsFormat;
      oddsSel.addEventListener('change', function () {
        userSettings.oddsFormat = oddsSel.value;
        localStorage.setItem('pb_odds_fmt', oddsSel.value);
        renderPredictions();
        if (state.activeTab === 'results') renderResults();
        if (leaguePageState.name) renderLeaguePage();
      });
    }
 });

    var mt = $('#menuToggle');
    if (mt) mt.addEventListener('click', function () {
      var nav = $('.main-nav'), open = nav.classList.toggle('open');
      mt.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    var st = $('#sideToggle');
    if (st) st.addEventListener('click', function () {
      var open = $('#sidebar').classList.toggle('open');
      st.classList.toggle('open', open);
    });
    // Settings drop-list: click "Settings" to reveal Time Zone + % COEF.
    var settingsToggle = $('#settingsToggle'), settingsPanel = $('#settingsPanel');
    if (settingsToggle && settingsPanel) {
      var closeSettings = function () {
        settingsPanel.setAttribute('hidden', '');
        settingsToggle.setAttribute('aria-expanded', 'false');
      };
      settingsToggle.addEventListener('click', function (e) {
        e.stopPropagation();
        if (settingsPanel.hasAttribute('hidden')) {
          settingsPanel.removeAttribute('hidden');
          settingsToggle.setAttribute('aria-expanded', 'true');
        } else { closeSettings(); }
      });
      // Close when clicking anywhere outside the settings box.
      document.addEventListener('click', function (e) {
        if (!settingsPanel.hasAttribute('hidden') && !e.target.closest('#siteSettings')) closeSettings();
      });
      // Close on Escape for keyboard users.
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && !settingsPanel.hasAttribute('hidden')) { closeSettings(); settingsToggle.focus(); }
      });
    }
    initLeaguePages();
    // Share buttons: copy the current page URL to clipboard (or native share on mobile)
    var shareToast = null;
    function showShareToast(msg) {
      if (!shareToast) {
        shareToast = document.createElement('div');
        shareToast.className = 'share-toast';
        document.body.appendChild(shareToast);
      }
      shareToast.textContent = msg || 'Link copied!';
      shareToast.classList.add('show');
      setTimeout(function () { shareToast.classList.remove('show'); }, 2000);
    }
    function sharePage(e) {
      var url = location.href;
      if (navigator.share) {
        navigator.share({ title: document.title, url: url }).catch(function () {});
      } else if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(function () { showShareToast('Link copied!'); });
      } else {
        // Fallback: create a temporary textarea to copy
        var ta = document.createElement('textarea');
        ta.value = url; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); showShareToast('Link copied!'); } catch (err) { showShareToast('Could not copy'); }
        document.body.removeChild(ta);
      }
    }
    ['shareHome','shareHomeOu','shareTop20'].forEach(function (id) {
      var btn = $('#' + id);
      if (btn) btn.addEventListener('click', sharePage);
    });

    // Begin polling live scores once the UI is wired up.
    startLivePolling();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  }
  var loading = false, started = false;
  function feedReady() {
    return !!(window.DATA && Array.isArray(window.DATA.fixtures));
  }
  function loadMessage(text, failed) {
    var banner = document.getElementById('matchLoadStatus');
    if (!banner) return;
    banner.hidden = false;
    banner.classList.toggle('load-failed', !!failed);
    document.getElementById('matchLoadMessage').textContent = text;
    document.getElementById('retryMatchData').hidden = !failed;
  }
  function launch() {
    if (started) return;
    try {
      startGoalPre();
      started = true;
      var banner = document.getElementById('matchLoadStatus');
      if (banner) banner.hidden = true;
    } catch (err) {
      console.error('GoalPre initialization failed', err);
      loadMessage('The match page could not start. Please refresh the page. If this continues, report the browser error.', true);
      var retry = document.getElementById('retryMatchData');
      if (retry) { retry.textContent = 'Refresh page'; }
    }
  }
  function retryData() {
    if (loading) return;
    loading = true;
    loadMessage('Loading match data. This file is large and may take a moment on a slow connection…', false);
    var script = document.createElement('script');
    script.src = 'data.js?retry=' + Date.now();
    script.onload = function () {
      loading = false;
      if (feedReady()) launch();
      else loadMessage('The data file loaded but contains no usable fixture list. Please check the data update.', true);
      script.remove();
    };
    script.onerror = function () {
      loading = false;
      loadMessage('Match data could not be downloaded. Check your connection and try again.', true);
      script.remove();
    };
    document.head.appendChild(script);
  }
  function boot() {
    var retry = document.getElementById('retryMatchData');
    if (retry) retry.addEventListener('click', function () {
      if (feedReady()) location.reload(); else retryData();
    });
    if (feedReady()) launch(); else retryData();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, {once: true});
  else boot();
})();
