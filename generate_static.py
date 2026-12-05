#!/usr/bin/env python3
"""Write crawlable, JavaScript-free prediction summaries into index.html.

Reads data.js (already produced by fetch_data.py) and fills the regions between
<!--STATIC:NAME--> ... <!--/STATIC:NAME--> markers in index.html. app.js replaces
these containers on load, so visitors still get the full interactive page, while
crawlers and no-JS clients see real, current content instead of a loading message.
Standard library only. Safe to run repeatedly.
"""
import datetime as dt
import html
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
LABEL = {'H': 'Home win', 'D': 'Draw', 'A': 'Away win'}


def load_data():
    text = (ROOT / 'data.js').read_text(encoding='utf-8')
    start = text.index('window.DATA = ') + len('window.DATA = ')
    return json.loads(text[start:].rstrip().rstrip(';'))


def pick_fixtures(data):
    today = data.get('today') or dt.date.today().isoformat()
    popular = {l['id'] for l in data.get('popularLeagues', [])}
    upcoming = [f for f in data['fixtures']
                if f.get('status') == 'NS' and f.get('prediction') and f['date'][:10] >= today]
    days = sorted({f['date'][:10] for f in upcoming})
    for day in days:
        rows = [f for f in upcoming if f['date'][:10] == day and f.get('leagueId') in popular]
        if len(rows) >= 3:
            return day, rows
    for day in days:  # fall back to any league
        rows = [f for f in upcoming if f['date'][:10] == day]
        if len(rows) >= 3:
            return day, rows
    return None, []


def esc(v):
    return html.escape(str(v), quote=True)


def pct(x):
    return '%d%%' % round(x * 100)


def _preview_slugs():
    try:
        idx = json.loads((ROOT / 'previews-index.json').read_text(encoding='utf-8'))
        return {m['id']: m['slug'] + '.html' for m in idx['previews'] if (ROOT / (m['slug'] + '.html')).exists()}
    except Exception:
        return {}


PREV = _preview_slugs()


def li(f, lead, detail):
    title = '%s vs %s' % (esc(f['home']), esc(f['away']))
    if f['id'] in PREV:
        title = '<a href="%s">%s</a>' % (PREV[f['id']], title)
    return ('<li><strong>%s</strong> <span class="sp-meta">%s &middot; %s UTC</span>'
            '<br>%s <span class="sp-meta">%s</span></li>') % (
        title, esc(f['league']), esc(f['date'][11:16]), lead, detail)


def build(data):
    day, rows = pick_fixtures(data)
    if not rows:
        return None
    nice = dt.date.fromisoformat(day).strftime('%A %d %B %Y')
    note = ('<p class="sp-note">Model estimates for fixtures on %s, from our Poisson model. '
            'Statistical opinion only, not betting advice. 18+.</p>') % nice
    one_x_two = []
    for f in rows:
        p = f['prediction']
        probs = {'H': p['pHome'], 'D': p['pDraw'], 'A': p['pAway']}
        key = max(probs, key=probs.get)
        one_x_two.append((probs[key], f, key, probs))
    one_x_two.sort(key=lambda t: -t[0])
    items = [li(f, '<b>%s %s</b>' % (LABEL[k], pct(pr)),
                '(home %s &middot; draw %s &middot; away %s)' % (pct(pb['H']), pct(pb['D']), pct(pb['A'])))
             for pr, f, k, pb in one_x_two[:5]]
    tp1x2 = note + '<ul class="static-picks">' + ''.join(items) + '</ul>'

    ou = []
    for f in rows:
        p = f['prediction']
        over = p['pOver'] >= 0.5
        ou.append((p['pOver'] if over else 1 - p['pOver'], f, over, p))
    ou.sort(key=lambda t: -t[0])
    items = [li(f, '<b>%s 2.5 goals %s</b>' % ('Over' if o else 'Under', pct(pr)),
                '(expected total %.1f goals)' % p['expTotal']) for pr, f, o, p in ou[:5]]
    tpou = note + '<ul class="static-picks">' + ''.join(items) + '</ul>'

    sane = [t for t in one_x_two if t[1]['prediction']['expTotal'] <= 4.5] or one_x_two
    trend = sorted(sane, key=lambda t: -(t[0] + abs(t[1]['prediction']['expTotal'] - 2.6) * 0.05))[:3]
    items = [li(f, '<b>%s %s</b>' % (LABEL[k], pct(pr)),
                '(expected goals %.1f&ndash;%.1f)' % (f['prediction']['expH'], f['prediction']['expA']))
             for pr, f, k, pb in trend]
    hagrid = '<ul class="static-picks">' + ''.join(items) + '</ul>'
    blocks = {'TP1X2': tp1x2, 'TPOU': tpou, 'HAGRID': hagrid}

    # Next-7-days lists for the TOP 20 view
    horizon = (dt.date.fromisoformat(day) + dt.timedelta(days=7)).isoformat()
    week = [f for f in data['fixtures'] if f.get('status') == 'NS' and f.get('prediction')
            and day <= f['date'][:10] <= horizon and f.get('leagueId') in {l['id'] for l in data.get('popularLeagues', [])}]
    w1 = []
    for f in week:
        p = f['prediction']; probs = {'H': p['pHome'], 'D': p['pDraw'], 'A': p['pAway']}; k = max(probs, key=probs.get)
        w1.append((probs[k], f, k, probs))
    w1.sort(key=lambda t: -t[0])
    blocks['TOP201X2'] = '<ul class="static-picks">' + ''.join(
        li(f, '<b>%s %s</b>' % (LABEL[k], pct(pr)), '(%s)' % esc(f['date'][:10])) for pr, f, k, pb in w1[:10]) + '</ul>' if w1 else ''
    wo = []
    for f in week:
        p = f['prediction']
        if p['expTotal'] > 4.5:
            continue
        over = p['pOver'] >= 0.5; wo.append((p['pOver'] if over else 1 - p['pOver'], f, over, p))
    wo.sort(key=lambda t: -t[0])
    blocks['TOP20OU'] = '<ul class="static-picks">' + ''.join(
        li(f, '<b>%s 2.5 goals %s</b>' % ('Over' if o else 'Under', pct(pr)), '(%s)' % esc(f['date'][:10])) for pr, f, o, p in wo[:10]) + '</ul>' if wo else ''

    # Yesterday's high-confidence 1X2 picks with real results
    yday = (dt.date.fromisoformat(data.get('today') or day) - dt.timedelta(days=1)).isoformat()
    rows = []
    seen = set()
    for f in data['fixtures'] + data.get('recentResults', []):
        if f['id'] in seen:
            continue
        seen.add(f['id'])
        if f['date'][:10] != yday or f.get('status') != 'FT' or f.get('fh') is None or not f.get('prediction'):
            continue
        p = f['prediction']; probs = {'H': p['pHome'], 'D': p['pDraw'], 'A': p['pAway']}; k = max(probs, key=probs.get)
        if probs[k] < 0.6:
            continue
        act = 'H' if f['fh'] > f['fa'] else 'A' if f['fa'] > f['fh'] else 'D'
        ht = '%s-%s' % tuple(f['ht']) if f.get('ht') and None not in f['ht'] else '&ndash;'
        rows.append((probs[k], '<tr><td>%s</td><td>%s v %s</td><td>%s %s</td><td>%s</td><td>%s-%s</td><td>%s</td></tr>' % (
            esc(f['league']), esc(f['home']), esc(f['away']), LABEL[k], pct(probs[k]), ht, f['fh'], f['fa'], 'HIT' if k == act else 'miss')))
    rows.sort(key=lambda t: -t[0])
    blocks['HYBODY'] = ''.join(r for _, r in rows[:15]) or '<tr><td colspan="6" class="empty">Results appear here once yesterday&rsquo;s matches are final.</td></tr>'
    return blocks, day


def main():
    data = load_data()
    result = build(data)
    if not result:
        print('No upcoming fixtures with predictions; index.html left unchanged.')
        return 0
    blocks, day = result
    path = ROOT / 'index.html'
    page = path.read_text(encoding='utf-8')
    for name, content in blocks.items():
        pat = re.compile(r'<!--STATIC:%s-->.*?<!--/STATIC:%s-->' % (name, name), re.S)
        if not pat.search(page):
            print('Marker %s missing in index.html' % name, file=sys.stderr)
            return 1
        page = pat.sub(lambda m: '<!--STATIC:%s-->\n%s\n<!--/STATIC:%s-->' % (name, content, name), page)
    path.write_text(page, encoding='utf-8')
    print('Static homepage content written for', day)
    return 0


if __name__ == '__main__':
    sys.exit(main())
