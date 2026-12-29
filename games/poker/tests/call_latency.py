#!/usr/bin/env python3
"""Warm loopback timings of the same call decisions. No external service needed."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import math
from pathlib import Path
from statistics import median
from time import perf_counter_ns

from call_equity import local_server, post, require, scenario


def spots():
    examples = Path(__file__).resolve().parents[1] / 'sdk' / 'examples'
    for name in ('call-equity', 'call-review'):
        yield name, json.loads((examples / (name+'.json')).read_text(encoding='utf-8'))
    for n, street in [(2, 3), (3, 3), (3, 4), (3, 5), (4, 5), (5, 5), (9, 0), (9, 5)]:
        board = ' '.join('Kh 8s 3c 6d 2h'.split()[:street])
        yield f'{n}-seat-{street}-board', scenario('AcKd', board, [50]+[100]*(n-1), 50, [None]*n)
    yield '9-seat-weighted', scenario('AcKd', 'Kh 8s 3c', [50]+[100]*8, 50,
                                     [None, 'AA AK QJs:0.25', 'AK KK JTs:0.75'] + [None]*6)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary', required=True, type=Path)
    parser.add_argument('--previous', type=Path)
    parser.add_argument('--rounds', type=int, default=21)
    parser.add_argument('--report', type=Path)
    opt = parser.parse_args()
    require(1 <= opt.rounds <= 100, 'choose 1–100 timed repetitions')
    binaries = {'current': opt.binary}
    if opt.previous:
        binaries['previous'] = opt.previous
    report = dict(rounds=opt.rounds, sha256={k: hashlib.sha256(v.read_bytes()).hexdigest()
                                         for k, v in binaries.items()}, cases=[])
    with ExitStack() as stack:
        clients = {k: stack.enter_context(local_server(v, timeout=60)) for k, v in binaries.items()}
        for label, q in spots():
            clients_order = list(clients)
            # Warm the connections and ensure a single seed gives stable output.
            expected = {k: post(c, q) for k, c in clients.items()}
            ms = {k: [] for k in clients}
            for i in range(opt.rounds):
                clients_order.reverse()
                for name in clients_order:
                    start = perf_counter_ns()
                    r = post(clients[name], q)
                    ms[name].append(round((perf_counter_ns() - start) / 1e6, 4))
                    require(expected[name] == r, 'unexpected nondeterminism')
            now = expected['current']
            case = dict(name=label, request=q, method=now['method'], boards=now['boards'])
            for k, ref in expected.items():
                require(ref['method'] == now['method'] and ref['boards'] == now['boards'], 'path mismatch')
                bound = 1e-8 + ref['margin95'] + now['margin95']
                require(abs(ref['call_ev'] - now['call_ev']) <= bound, f'EV changed for {label}')
                case[k] = dict(ev=ref['call_ev'], margin95=ref['margin95'], verdict=ref['verdict'],
                               median_ms=median(ms[k]), p95_ms=sorted(ms[k])[math.ceil(opt.rounds*.95)-1],
                               raw_ms=ms[k])
            print(label, now['method'], 'median ms', {k: case[k]['median_ms'] for k in clients}, flush=True)
            report['cases'].append(case)
    if opt.report:
        opt.report.write_text(json.dumps(report, indent=2, allow_nan=False)+'\n', encoding='utf-8')


if __name__ == '__main__':
    main()
