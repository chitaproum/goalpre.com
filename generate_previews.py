#!/usr/bin/env python3
"""Weekly statistical previews for the top trend matches.

Each ISO week this picks up to WEEKLY_QUOTA upcoming fixtures (popular leagues, next
7 days, highest model confidence, max 2 per league, outlier totals excluded) and builds a
preview page from real data: model probabilities, standings, form, head-to-head and goal
profile. After full time the page also shows the actual result next to the model's call.

Honesty rule: a personal byline appears ONLY when an analyst has written commentary in
commentary/<slug>.txt (author listed in authors.json). Otherwise the page is labelled an
automated statistical preview. Files written: preview-*.html, previews-index.json,
commentary stubs, match-analysis.html listing, sitemap.xml entries.
Standard library only; safe to run repeatedly.
"""
import datetime as dt, json, math, re, sys, unicodedata
from pathlib import Path

import generate_pages as gp

ROOT = Path(__file__).resolve().parent
UPCOMING_TARGET = 6   # unplayed previews kept available
WEEKLY_CAP = 12       # max new previews per ISO week
INDEX = ROOT / 'previews-index.json'
esc = gp.esc


def slugify(s):
    s = unicodedata.normalize('NFKD', s).encode('ascii', 'ignore').decode()
    return re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')


def poisson_scores(lh, la, top=3, maxg=7):
    pm = lambda l, k: math.exp(-l) * l ** k / math.factorial(k)
    grid = sorted(((pm(lh, h) * pm(la, a), h, a) for h in range(maxg) for a in range(maxg)), reverse=True)
    return grid[:top]


def pick_new(data, index, today):
    """Keep UPCOMING_TARGET unplayed previews available at all times (so every home-page
    card has an article), without publishing more than WEEKLY_CAP new ones per ISO week."""
    week = '%d-W%02d' % today.isocalendar()[:2]
    fx = {f['id']: f for f in data['fixtures']}
    upcoming = [p for p in index['previews'] if fx.get(p['id'], {}).get('status') == 'NS']
    this_week = [p for p in index['previews'] if p['week'] == week]
    need = min(UPCOMING_TARGET - len(upcoming), WEEKLY_CAP - len(this_week))
    if need <= 0:
        return []
    known = {p['id'] for p in index['previews']}
    pop = {l['id'] for l in data.get('popularLeagues', [])}
    end = (today + dt.timedelta(days=7)).isoformat()
    cands = []
    for f in data['fixtures']:
        if f.get('status') != 'NS' or not f.get('prediction') or f['id'] in known or f.get('leagueId') not in pop:
            continue
        if not (today.isoformat() <= f['date'][:10] <= end) or f['prediction']['expTotal'] > 4.5:
            continue
        if re.search(r'\bW\b|Women|U19|U20|U21|U23|\bII\b|Reserve', f['home'] + ' ' + f['away'] + ' ' + f['league']):
            continue
        p = f['prediction']
        cands.append((max(p['pHome'], p['pDraw'], p['pAway']), f))
    cands.sort(key=lambda t: -t[0])
    per, out = {}, []
    for u in upcoming:
        per[u['league']] = per.get(u['league'], 0) + 1
    for _, f in cands:
        if per.get(f['league'], 0) >= 2:
            continue
        per[f['league']] = per.get(f['league'], 0) + 1
        out.append(f)
        if len(out) >= need:
            break
    return [dict(id=f['id'], slug='preview-%s-%s-vs-%s' % (f['date'][:10], slugify(f['home']), slugify(f['away'])),
                 week=week, league=f['league'], home=f['home'], away=f['away'], kickoffUtc=f['kickoffUtc']) for f in out]


def table_row(data, league, team_id):
    for grp in data.get('standingsTables', {}).get(league, []) or []:
        for r in grp:
            if r['team']['id'] == team_id:
                return r
    return None


def chips(form):
    col = {'W': '#2e9e5b', 'D': '#d9a21b', 'L': '#d64545'}
    return ''.join('<span style="display:inline-block;width:20px;height:20px;line-height:20px;text-align:center;border-radius:50%%;color:#fff;font-size:11px;font-weight:700;margin-right:3px;background:%s">%s</span>' % (col.get(c, '#999'), c) for c in form)


def team_last(res, tid, before, n=5):
    rows = [f for f in res.values() if (f['homeId'] == tid or f['awayId'] == tid) and f['kickoffUtc'] < before]
    rows.sort(key=lambda f: f['kickoffUtc'], reverse=True)
    return rows[:n]


def last_table(rows, tid):
    out = []
    for f in rows:
        home = f['homeId'] == tid
        gf, ga = (f['fh'], f['fa']) if home else (f['fa'], f['fh'])
        opp = f['away'] if home else f['home']
        r = 'W' if gf > ga else 'D' if gf == ga else 'L'
        out.append([f['date'][:10], '%s %s' % ('vs' if home else '@', esc(opp)), '%d&ndash;%d' % (gf, ga), r])
    return gp.table(['Date', 'Opponent', 'Score', 'Result'], out)


def h2h(res, a, b, before, n=5):
    rows = [f for f in res.values() if {f['homeId'], f['awayId']} == {a, b} and f['kickoffUtc'] < before]
    rows.sort(key=lambda f: f['kickoffUtc'], reverse=True)
    return rows[:n]


def commentary(slug):
    (ROOT / 'commentary').mkdir(exist_ok=True)
    p = ROOT / 'commentary' / (slug + '.txt')
    authors = {a['name']: a for a in json.loads((ROOT / 'authors.json').read_text(encoding='utf-8'))}
    if not p.exists():
        p.write_text('author: \n# Write 2-4 paragraphs of your own analysis below. Separate paragraphs with a blank line.\n'
                     '# Author must be one of: ' + ', '.join(authors) + '. Leave this file unchanged to publish without a byline.\n', encoding='utf-8')
        return None
    lines = p.read_text(encoding='utf-8').splitlines()
    name = ''
    for ln in lines:
        if ln.lower().startswith('author:'):
            name = ln.split(':', 1)[1].strip()
    body = '\n'.join(l for l in lines if not l.startswith('#') and not l.lower().startswith('author:')).strip()
    if name not in authors or len(body.split()) < 40:
        return None
    return authors[name], [x.strip() for x in re.split(r'\n\s*\n', body) if x.strip()]


def build_page(data, res, today, meta, fx):
    p = fx['prediction']; home, away = fx['home'], fx['away']
    k = fx['kickoffUtc']
    kick = dt.datetime.fromisoformat(k).strftime('%A %d %B %Y, %H:%M UTC')
    probs = {'H': p['pHome'], 'D': p['pDraw'], 'A': p['pAway']}
    top = max(probs, key=probs.get)
    toplabel = {'H': home + ' win', 'D': 'a draw', 'A': away + ' win'}[top]
    scores = poisson_scores(p['expH'], p['expA'])
    com = commentary(meta['slug'])
    byline = ('Analysis by <strong>%s, %s</strong>' % (esc(com[0]['name']), esc(com[0]['role']))) if com else 'Automated statistical preview from GoalPre&rsquo;s models'
    final = res.get(str(fx['id']))
    sec = []
    sec.append('<div class="callout"><strong>Model view (Poisson).</strong> %s %s &middot; Draw %s &middot; %s %s. Expected goals %.1f&ndash;%.1f (total %.1f); Over 2.5 goals %s. '
               'Most likely scores: %s.</div>' % (esc(home), gp.pct(p['pHome'], 0), gp.pct(p['pDraw'], 0), esc(away), gp.pct(p['pAway'], 0), p['expH'], p['expA'], p['expTotal'], gp.pct(p['pOver'], 0),
                                                 ', '.join('%d&ndash;%d (%s)' % (h, a, gp.pct(pr, 0)) for pr, h, a in scores)))
    if final:
        h, a = final['fh'], final['fa']
        act = 'H' if h > a else 'A' if a > h else 'D'
        ou_ok = (p['pOver'] >= 0.5) == (h + a > 2.5)
        sec.append('<div class="callout" style="border-color:#0c7a4d"><strong>Result: %s %d&ndash;%d %s.</strong> The model&rsquo;s most likely outcome was %s (%s) and it %s; '
                   'on goals it leaned %s 2.5 (%s) and that %s.</div>' % (
                       esc(home), h, a, esc(away), toplabel, gp.pct(probs[top], 0), 'landed' if top == act else 'did not land',
                       'Over' if p['pOver'] >= 0.5 else 'Under', gp.pct(max(p['pOver'], 1 - p['pOver']), 0), 'landed' if ou_ok else 'did not land'))
    # table
    hr, ar = table_row(data, fx['league'], fx['homeId']), table_row(data, fx['league'], fx['awayId'])
    if hr and ar:
        def line(r, name, side):
            a, s = r['all'], r[side]
            return ('<li><strong>%s</strong> are %s in the table on %d points from %d games (W%d D%d L%d, goal difference %+d). %s record: W%d D%d L%d, %d scored, %d conceded.</li>' % (
                esc(name), ordinal(r['rank']), r['points'], a['played'], a['win'], a['draw'], a['lose'], r['goalsDiff'],
                'Home' if side == 'home' else 'Away', s['win'], s['draw'], s['lose'], s['goals']['for'], s['goals']['against']))
        sec.append('<h2>League position</h2><ul>%s%s</ul>' % (line(hr, home, 'home'), line(ar, away, 'away')))
        if hr.get('form') or ar.get('form'):
            sec.append('<p>Recent league-only form from the standings snapshot (latest on the right; it can lag behind the all-competition results below): %s %s &nbsp; %s %s</p>' % (esc(home), chips(hr.get('form', '')), esc(away), chips(ar.get('form', ''))))
    for name, tid in ((home, fx['homeId']), (away, fx['awayId'])):
        rows = team_last(res, tid, k)
        if rows:
            sec.append('<h2>%s: last %d results (all competitions)</h2>%s' % (esc(name), len(rows), last_table(rows, tid)))
    hh = h2h(res, fx['homeId'], fx['awayId'], k)
    if hh:
        hw = sum((f['fh'] > f['fa']) == (f['homeId'] == fx['homeId']) and f['fh'] != f['fa'] for f in hh)
        dr = sum(f['fh'] == f['fa'] for f in hh)
        rows = [[f['date'][:10], '%s %d&ndash;%d %s' % (esc(f['home']), f['fh'], f['fa'], esc(f['away']))] for f in hh]
        sec.append('<h2>Head to head</h2><p>In the last %d meetings in our data, %s won %d, %d were drawn and %s won %d.</p>%s' % (
            len(hh), esc(home), hw, dr, esc(away), len(hh) - hw - dr, gp.table(['Date', 'Match'], rows)))
    # goal profile
    avg = data['leagueAvgGoalsByLeague'].get(fx['league'], data['leagueAvgGoals'])
    prof = []
    for name, tid in ((home, fx['homeId']), (away, fx['awayId'])):
        rows = team_last(res, tid, k, 10)
        if len(rows) >= 5:
            tot = [f['fh'] + f['fa'] for f in rows]
            prof.append('<li>%s: %.1f goals per game and Over 2.5 in %d of their last %d matches in all competitions (a longer window than the five results shown above).</li>' % (esc(name), sum(tot) / len(tot), sum(t > 2.5 for t in tot), len(tot)))
    if prof:
        sec.append('<h2>Goal profile</h2><ul>%s</ul><p>For context, the league average in our data is %.2f goals per game.</p>' % (''.join(prof), avg))
    sec.append('<h2>How to read the model view</h2><p>The probabilities come from a Poisson model that rates each team&rsquo;s attack and defence against its league average (see <a href="index.html#view=how">how the predictions are calculated</a>). '
               'It does not know about injuries, suspensions, rotation or motivation. Our <a href="track-record.html">track record</a> shows the 1X2 percentages have been reasonably calibrated, while high-confidence Over/Under figures have landed less often than the percentage implies, so treat them as estimates rather than certainties.</p>')
    if com:
        sec.append('<h2>Analyst commentary</h2>%s<p class="legal-meta">%s, %s</p>' % (''.join('<p>%s</p>' % esc(t) for t in com[1]), esc(com[0]['name']), esc(com[0]['role'])))
    body = ('<a class="legal-back" href="match-analysis.html">&larr; All previews</a><h1>%s vs %s: preview, model prediction and form guide</h1>'
            '<p class="legal-meta">%s &middot; %s &middot; %s</p>%s'
            '<p class="legal-meta">Statistical information only, not betting advice. Figures are model estimates and can be wrong. 18+ &middot; please gamble responsibly. Updated %s.</p>') % (
        esc(home), esc(away), esc(fx['league']), kick, byline, ''.join(sec), today.strftime('%d %B %Y'))
    gp.page(meta['slug'] + '.html', '%s vs %s Preview: Model Prediction & Form Guide | GoalPre' % (home, away),
            '%s vs %s (%s): model probabilities, expected goals, league position, recent form and head-to-head, with the result added after full time.' % (home, away, fx['league']), body)


def ordinal(n):
    return '%d%s' % (n, 'th' if 10 <= n % 100 <= 20 else {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th'))


def listing(index, fxmap, res):
    by = {}
    for p in sorted(index['previews'], key=lambda p: p['kickoffUtc'], reverse=True):
        if not (ROOT / (p['slug'] + '.html')).exists():
            continue
        by.setdefault(p['week'], []).append(p)
    out = ['<!--PREVIEWS:START-->']
    for i, (wk, items) in enumerate(sorted(by.items(), reverse=True)):
        out.append('<h2>%s</h2><ul>' % ('This week&rsquo;s top trend previews' if i == 0 else 'Week %s' % wk.split('-W')[1] + ' (' + wk.split('-W')[0] + ')'))
        for p in sorted(items, key=lambda p: p['kickoffUtc']):
            r = res.get(str(p['id']))
            tag = (' &mdash; final %d&ndash;%d' % (r['fh'], r['fa'])) if r else ''
            out.append('<li><a href="%s.html">%s vs %s</a> <span class="legal-meta">%s &middot; %s UTC%s</span></li>' % (
                p['slug'], esc(p['home']), esc(p['away']), esc(p['league']), p['kickoffUtc'][:16].replace('T', ' '), tag))
        out.append('</ul>')
    out.append('<!--PREVIEWS:END-->')
    return '\n'.join(out)


def main():
    data, _ = gp.load()
    today = dt.date.fromisoformat(data.get('today') or dt.date.today().isoformat())
    res = gp.finished(data)
    index = json.loads(INDEX.read_text(encoding='utf-8')) if INDEX.exists() else {'previews': []}
    index['previews'] += pick_new(data, index, today)
    allfx = {f['id']: f for f in data['matches'] + data['recentResults'] + data['fixtures']}
    built = 0
    for meta in index['previews']:
        fx = allfx.get(meta['id'])
        if fx and fx.get('prediction'):
            try:
                build_page(data, res, today, meta, fx); built += 1
            except Exception as e:  # keep going; one bad page must not block the rest
                print('WARN: preview %s failed: %s' % (meta['slug'], e), file=sys.stderr)
        elif not (ROOT / (meta['slug'] + '.html')).exists() and fx:
            pass
    INDEX.write_text(json.dumps(index, indent=1, ensure_ascii=False), encoding='utf-8')
    # listing on match-analysis.html
    ma = (ROOT / 'match-analysis.html').read_text(encoding='utf-8')
    block = listing(index, allfx, res)
    if '<!--PREVIEWS:START-->' in ma:
        ma = re.sub(r'<!--PREVIEWS:START-->.*?<!--PREVIEWS:END-->', lambda m: block, ma, flags=re.S)
    else:
        ma = ma.replace('<nav class="toc"', block + '\n<nav class="toc"', 1)
    (ROOT / 'match-analysis.html').write_text(ma, encoding='utf-8')
    # id -> page map for the home-page cards (only pages that exist)
    pm = {str(m['id']): m['slug'] + '.html' for m in index['previews'] if (ROOT / (m['slug'] + '.html')).exists()}
    (ROOT / 'previews-map.js').write_text('window.PREVIEW_MAP = ' + json.dumps(pm) + ';\n', encoding='utf-8')
    # sitemap
    sm = (ROOT / 'sitemap.xml').read_text(encoding='utf-8')
    for meta in index['previews']:
        loc = 'https://goalpre.com/%s.html' % meta['slug']
        if loc not in sm and (ROOT / (meta['slug'] + '.html')).exists():
            sm = sm.replace('</urlset>', '  <url><loc>%s</loc><lastmod>%s</lastmod><changefreq>weekly</changefreq><priority>0.6</priority></url>\n</urlset>' % (loc, today.isoformat()))
    (ROOT / 'sitemap.xml').write_text(sm, encoding='utf-8')
    print('Previews in index: %d, pages built: %d' % (len(index['previews']), built))


if __name__ == '__main__':
    sys.exit(main())
