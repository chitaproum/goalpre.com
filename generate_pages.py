#!/usr/bin/env python3
"""Build two data-driven static pages from the site's own data on every update:

  league-stats.html  - goals, home/draw/away split, Over 2.5 and BTTS rates per league
  track-record.html  - how GoalPre's saved pre-match Poisson predictions actually performed

Inputs: data.js (match history) and prediction-archive.json. Standard library only.
Only predictions saved BEFORE kick-off are counted, and every league is included
(no cherry-picking). Safe to run repeatedly.
"""
import collections, datetime as dt, html, json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
esc = lambda v: html.escape(str(v), quote=True)


def load():
    t = (ROOT / 'data.js').read_text(encoding='utf-8')
    data = json.loads(t[t.index('window.DATA = ') + 14:].rstrip().rstrip(';'))
    arch = json.loads((ROOT / 'prediction-archive.json').read_text(encoding='utf-8'))
    return data, arch


def finished(data):
    out = {}
    for f in data['matches'] + data['recentResults'] + data['fixtures']:
        if f.get('status') == 'FT' and f.get('fh') is not None and f.get('fa') is not None:
            out[str(f['id'])] = f
    return out


def pct(x, d=1):
    return ('%.' + str(d) + 'f%%') % (100 * x)


def table(head, rows, align=None):
    th = ''.join('<th%s>%s</th>' % (' style="text-align:right"' if i else '', esc(h)) for i, h in enumerate(head))
    body = ''.join('<tr>' + ''.join('<td%s>%s</td>' % (' style="text-align:right"' if i else '', c) for i, c in enumerate(r)) + '</tr>' for r in rows)
    return '<div style="overflow-x:auto"><table class="stat-table"><thead><tr>%s</tr></thead><tbody>%s</tbody></table></div>' % (th, body)


def page(slug, title, desc, body):
    src = (ROOT / 'about.html').read_text(encoding='utf-8')
    head, rest = src.split('<article class="legal">', 1)
    tail = rest.split('</article>', 1)[1]
    head = re.sub(r'<title>.*?</title>', '<title>%s</title>' % esc(title), head, flags=re.S)
    head = re.sub(r'(<meta name="description" content=")[^"]*(")', lambda m: m.group(1) + esc(desc) + m.group(2), head)
    head = re.sub(r'(<link rel="canonical" href=")[^"]*(")', lambda m: m.group(1) + 'https://goalpre.com/' + slug + m.group(2), head)
    css = '<style>.stat-table{width:100%;border-collapse:collapse;font-size:13.5px;margin:10px 0}.stat-table th,.stat-table td{padding:7px 9px;border-bottom:1px solid var(--border)}.stat-table th{text-align:left;color:var(--muted);font-weight:600}</style>'
    head = head.replace('</head>', css + '</head>', 1)
    (ROOT / slug).write_text(head + '<article class="legal">' + body + '</article>' + tail, encoding='utf-8')


def league_stats(data, res, today):
    cutoff = (today - dt.timedelta(days=365)).isoformat()
    by = collections.defaultdict(lambda: [0, 0, 0, 0, 0, 0, 0.0])
    for f in res.values():
        d = f['date'][:10]
        if d < cutoff or d > today.isoformat():
            continue
        r = by[f['league']]
        h, a = f['fh'], f['fa']
        r[0] += 1; r[1] += h > a; r[2] += h == a; r[3] += a > h; r[4] += (h + a) > 2.5; r[5] += (h > 0 and a > 0); r[6] += h + a
    rows = [(lg, v) for lg, v in by.items() if v[0] >= 80]
    rows.sort(key=lambda t: -t[1][0])
    total = sum(v[0] for v in by.values())

    def row(lg, v):
        n = v[0]
        return [esc(lg), str(n), '%.2f' % (v[6] / n), pct(v[1] / n, 0), pct(v[2] / n, 0), pct(v[3] / n, 0), pct(v[4] / n, 0), pct(v[5] / n, 0)]
    head = ['League', 'Matches', 'Goals / game', 'Home win', 'Draw', 'Away win', 'Over 2.5', 'Both score']
    main = table(head, [row(lg, v) for lg, v in rows[:80]])
    big = [(lg, v) for lg, v in rows if v[0] >= 150]

    def top(key, rev, label, fmt):
        items = sorted(big, key=key, reverse=rev)[:5]
        return '<li><strong>%s:</strong> %s</li>' % (label, '; '.join('%s (%s)' % (esc(lg), fmt(v)) for lg, v in items))
    hl = '<ul>' + ''.join([
        top(lambda t: t[1][6] / t[1][0], True, 'Highest scoring', lambda v: '%.2f goals' % (v[6] / v[0])),
        top(lambda t: t[1][6] / t[1][0], False, 'Lowest scoring', lambda v: '%.2f goals' % (v[6] / v[0])),
        top(lambda t: t[1][1] / t[1][0], True, 'Strongest home advantage', lambda v: pct(v[1] / v[0], 0) + ' home wins'),
        top(lambda t: t[1][2] / t[1][0], True, 'Most draws', lambda v: pct(v[2] / v[0], 0) + ' draws'),
    ]) + '</ul>' if big else ''
    body = ('<a class="legal-back" href="index.html">&larr; Back to GoalPre</a><h1>League statistics</h1>'
            '<p class="legal-meta">Updated %s &middot; %s completed matches from the last 12 months &middot; regulation-time scores</p>'
            '<p>Goals, results and scoring patterns differ a lot between competitions, and that is exactly why a prediction model has to treat each league on its own terms. '
            'This page summarises completed matches from the past twelve months in every competition in our data set with at least 80 finished games. It is rebuilt automatically each time our data updates.</p>'
            '<h2>Highlights (leagues with 150+ matches)</h2>%s'
            '<h2>All leagues</h2>%s'
            '<h2>How to read this table</h2>'
            '<ul><li><strong>Goals / game</strong> is the average number of goals in 90 minutes. Our Poisson model uses each league&rsquo;s own average as its baseline, so a 3.2-goal league and a 2.3-goal league start from different expectations.</li>'
            '<li><strong>Home win / Draw / Away win</strong> show how often each result occurred. A large home-win share means home advantage is worth more in that competition.</li>'
            '<li><strong>Over 2.5</strong> is the share of matches with three or more goals; <strong>Both score</strong> is the share where each team scored at least once.</li>'
            '<li>Small samples move around. Treat leagues near the 80-match minimum as indicative only, and remember that cup competitions and lower divisions behave differently from top leagues.</li></ul>'
            '<p>Want to see how our own predictions have performed in these leagues? See the <a href="track-record.html">track record</a>, or read <a href="index.html#view=how">how the predictions are calculated</a>.</p>'
            '<p class="legal-meta">Source: match data supplied by API-Football. Statistics describe past matches and do not guarantee future results. 18+ &middot; please gamble responsibly.</p>') % (
        today.strftime('%d %B %Y'), format(total, ','), hl, main)
    page('league-stats.html', 'League Statistics — Goals, Home Advantage & Scoring Rates | GoalPre',
         'Goals per game, home/draw/away split, Over 2.5 and both-teams-to-score rates for hundreds of football leagues, rebuilt automatically from the last 12 months of results.', body)


def write_accuracy_strip(n, first, last, hit, base_home, ouhit, base_ou):
    """Fill <!--STATIC:ACCSTRIP--> in index.html with the full-archive numbers used on track-record.html."""
    idx = ROOT / 'index.html'
    if not idx.exists():
        return
    t = idx.read_text(encoding='utf-8')
    m = re.search(r'<!--STATIC:ACCSTRIP-->.*?<!--/STATIC:ACCSTRIP-->', t, re.S)
    if not m:
        return
    f = lambda x: ('%.1f' % (x * 100)) + '%'
    html_ = ('<!--STATIC:ACCSTRIP--><div class="acc-strip" role="group" aria-label="Results and accuracy summary">'
             '<div><b>%s</b><span>1X2 tips scored</span></div>'
             '<div><b>%s</b><span>1X2 hit rate &middot; always-pick-home baseline %s</span></div>'
             '<div><b>%s</b><span>Over/Under 2.5 hit rate &middot; always-pick-majority baseline %s</span></div>'
             '<div><b>%s &ndash; %s</b><span>sample period, forecasts saved before kick-off</span></div>'
             '<a href="track-record.html">Full track record &rarr;</a></div><!--/STATIC:ACCSTRIP-->'
             % ('{:,}'.format(n), f(hit), f(base_home), f(ouhit), f(base_ou), first, last))
    idx.write_text(t[:m.start()] + html_ + t[m.end():], encoding='utf-8')


def track_record(data, arch, res, today):
    rows = []
    for k, v in arch.items():
        r = res.get(k)
        if not r or v.get('savedAt', '') >= v.get('kickoffUtc', ''):
            continue
        p = v['prediction']
        pr = {'H': p['pHome'], 'D': p['pDraw'], 'A': p['pAway']}
        top = max(pr, key=pr.get)
        act = 'H' if r['fh'] > r['fa'] else 'A' if r['fa'] > r['fh'] else 'D'
        over = r['fh'] + r['fa'] > 2.5
        pick_over = p['pOver'] >= 0.5
        rows.append(dict(lg=v['league'], conf=pr[top], hit=top == act, home=act == 'H', ouconf=max(p['pOver'], 1 - p['pOver']), ouhit=pick_over == over, over=over, day=v['kickoffUtc'][:10]))
    if not rows:
        return
    n = len(rows)
    first, last = min(r['day'] for r in rows), max(r['day'] for r in rows)
    hit = sum(r['hit'] for r in rows) / n
    ouhit = sum(r['ouhit'] for r in rows) / n
    base_home = sum(r['home'] for r in rows) / n
    base_ou = max(sum(r['over'] for r in rows), n - sum(r['over'] for r in rows)) / n
    write_accuracy_strip(n, first, last, hit, base_home, ouhit, base_ou)

    def bands(key, hitkey, edges, labels):
        out = []
        for (lo, hi), lab in zip(edges, labels):
            sel = [r for r in rows if lo <= r[key] < hi]
            if len(sel) < 30:
                continue
            avg = sum(r[key] for r in sel) / len(sel); act = sum(r[hitkey] for r in sel) / len(sel)
            out.append([lab, format(len(sel), ','), pct(avg, 0), pct(act, 0), '%+.0f pts' % (100 * (act - avg))])
        return out
    e1 = [(0, .4), (.4, .5), (.5, .6), (.6, .7), (.7, 1.01)]
    l1 = ['Under 40%', '40–50%', '50–60%', '60–70%', '70% and above']
    t1 = table(['Model confidence in top pick', 'Predictions', 'Avg. predicted', 'Actually landed', 'Gap'], bands('conf', 'hit', e1, l1))
    e2 = [(.5, .6), (.6, .7), (.7, .8), (.8, 1.01)]
    l2 = ['50–60%', '60–70%', '70–80%', '80% and above']
    t2 = table(['Model confidence (Over/Under 2.5)', 'Predictions', 'Avg. predicted', 'Actually landed', 'Gap'], bands('ouconf', 'ouhit', e2, l2))
    lgs = collections.defaultdict(list)
    for r in rows:
        lgs[r['lg']].append(r)
    lrows = sorted(((lg, v) for lg, v in lgs.items() if len(v) >= 60), key=lambda t: -len(t[1]))[:20]
    t3 = table(['League', 'Predictions', '1X2 top pick', 'Over/Under 2.5'],
               [[esc(lg), str(len(v)), pct(sum(r['hit'] for r in v) / len(v), 0), pct(sum(r['ouhit'] for r in v) / len(v), 0)] for lg, v in lrows])
    body = ('<a class="legal-back" href="index.html">&larr; Back to GoalPre</a><h1>Track record</h1>'
            '<p class="legal-meta">Updated %s &middot; %s predictions &middot; matches played %s to %s</p>'
            '<p>Anyone can show a good week. This page shows everything: every pre-match prediction our Poisson model saved for a match that has since finished, across all leagues, with no cherry-picking. '
            'It is rebuilt automatically each time our data updates, so the numbers move as new results arrive.</p>'
            '<h2>Headline numbers</h2><ul>'
            '<li><strong>1X2 top pick:</strong> the outcome the model rated most likely landed %s of the time (always picking a home win would have landed %s on the same matches).</li>'
            '<li><strong>Over/Under 2.5 goals:</strong> the model&rsquo;s side landed %s (always picking the more common side would have landed %s).</li></ul>'
            '<h2>Calibration: do the percentages mean what they say?</h2>'
            '<p>A trustworthy model should be right about 70%% of the time when it says 70%%. The table groups predictions by the confidence we showed and compares it with what actually happened. A negative gap means the model was a little overconfident in that band.</p>%s'
            '<h2>Over/Under 2.5 calibration</h2>%s'
            '<h2>Performance by league (60+ predictions)</h2>%s'
            '<h2>How we measure this</h2><ul>'
            '<li>Only predictions saved <strong>before kick-off</strong> are counted. Nothing is edited afterwards.</li>'
            '<li>Results are regulation-time (90 minute) scores. Matches decided in extra time or on penalties are not counted.</li>'
            '<li>Every league in the archive is included, including those where the model does poorly. Lower divisions and small leagues are harder to predict.</li>'
            '<li>This tracks the Poisson model only. The KPI and ensemble views are calculated live in your browser and are not archived.</li>'
            '<li>Hit rate is not profit. Matching the odds a bookmaker offers is a different and much harder test, and we do not claim these picks beat the market.</li></ul>'
            '<p>Learn how the numbers are produced in <a href="index.html#view=how">how the predictions are calculated</a>, or compare leagues on the <a href="league-stats.html">league statistics</a> page.</p>'
            '<p class="legal-meta">Past performance does not guarantee future results. Statistical information only, not betting advice. 18+ &middot; please gamble responsibly.</p>') % (
        today.strftime('%d %B %Y'), format(n, ','), first, last, pct(hit), pct(base_home), pct(ouhit), pct(base_ou), t1, t2, t3)
    page('track-record.html', 'Track Record — How GoalPre Predictions Actually Performed',
         'Every pre-match Poisson prediction GoalPre saved, compared with the real result: hit rates, calibration by confidence band and performance by league. Rebuilt automatically.', body)


def main():
    data, arch = load()
    today = dt.date.fromisoformat(data.get('today') or dt.date.today().isoformat())
    res = finished(data)
    league_stats(data, res, today)
    track_record(data, arch, res, today)
    print('Generated league-stats.html and track-record.html from', len(res), 'finished matches')


if __name__ == '__main__':
    sys.exit(main())
