"""Publish the preflop seat order and model projections used by the flop pack.

Verify every input range and exact chip geometry against the original solutions
before generating the small script. The game server does not run this at startup.
"""
import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
from showdown import local_server, require


def render(conn, directory):
    report = json.loads((ROOT / 'docs/benchmarks/practice-build-0380.json').read_bytes())
    table = {}
    for game in report:
        row = game["entry"]
        entry, request, _ = json.loads((directory / (row["entry"] + '.flop')).read_bytes())
        require(entry == row['entry'], 'Wrong original record')
        fields = row['line'].split('~', 1)[0].split('-')
        players, a, b, sb, bb, buy, ante, first, three = map(int, fields[1:10])
        actions = [dict(action='fold') for _ in range(players)]
        actions[a] = dict(action='raise_to', to=first)
        actions[b] = dict(action='raise_to', to=three) if three else dict(action='call')
        if three:
            actions.append(dict(action='call'))
        payload = dict(players=players, sb=sb, bb=bb, buy_in=buy, ante=ante,
                       history=actions, board=row['board'])
        conn.request('POST', '/api/study/book_ranges', json.dumps(payload),
                     {'Content-Type': 'application/json'})
        reply = conn.getresponse()
        solved = json.loads(reply.read())
        require(reply.status == 200 and '-'.join(fields[11:]) == solved['version'], entry)
        require(all(request[k] == solved[k] for k in ['board', 'oop', 'ip', 'pot', 'stack', 'min_bet']), entry)
        key = '-'.join(fields[1:10] + fields[11:])
        item = dict(oop=solved['oop_seat'], ip=solved['ip_seat'],
                    exact=solved['projection']['exact'], adjustments=solved['projections'])
        require(table.setdefault(key, item) == item, 'Board-dependent projection')
    print('Verified', len(report), 'solutions and', len(table), 'preflop configurations')
    return ("'use strict';\n// Generated from the original solves with scripts/pack_origins.py.\n" +
            "window.riverFlopOrigins=Object.freeze({\n" +
            ''.join('  ' + json.dumps(k) + ':' + json.dumps(v, separators=(',', ':')) + ',\n'
                    for k, v in sorted(table.items())) + '});\n')


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--binary', type=Path, required=True)
    parser.add_argument('--write', action='store_true')
    args = parser.parse_args()
    with local_server(args.binary, timeout=30) as conn:
        script = render(conn, args.directory)
    path = ROOT / 'apps/web/flop-origins.js'
    if args.write:
        path.write_text(script, encoding='utf-8', newline='\n')
    else:
        require(path.read_text(encoding='utf-8') == script, 'Flop origin data differs')
