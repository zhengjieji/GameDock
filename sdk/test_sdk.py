"""All tests are offline. No credentials and no live public league."""
from contextlib import contextmanager, ExitStack, redirect_stderr, redirect_stdout
from io import BytesIO, StringIO
import hashlib
import json
import os
import socket
import subprocess
from pathlib import Path
from threading import Thread
import tempfile
import time
import unittest
from unittest.mock import patch
from websockets.sync.server import serve
from websockets.sync.client import connect

from pokerlab import BOT_KINDS, Client, ApiError, prepare_replay
from pokerlab.__main__ import main
from pokerlab.client import decision
from pokerlab.history import from_phh, from_stars
from pokerlab.openpoker import Bridge, public_league, _transport, equity_policy


JOB = "a" * 32
MULTIWAY = Path(__file__).resolve().parents[1] / "docs/examples/multiway.json"
AUTH = {"room": "ABCDEF", "token": "fake-secret"}
VIEW = {"room": "ABCDEF", "seq": 7, "me": 3, "token": "hidden",
        "hand": {"actor": 1, "pot": 10, "board": [],
                 "legal": {"check": True, "turn_token": "never"},
                 "seats": [{"roster_index": 2, "cards": ["Ad", "Ah"]},
                           {"roster_index": 3, "cards": ["Qh", "Qs"]}]}}
TURN = {"type": "your_turn", "hand_id": "h1", "table_seq": 19, "turn_token": "secret",
        "valid_actions": [{"action": "fold"}, {"action": "call", "amount": 10},
                          {"action": "raise", "min": 40, "max": 200}],
        "pot": 30, "community_cards": [],
        "players": [{"seat": 1, "name": "redacted", "stack": 200},
                    {"seat": 5, "stack": 190, "public_profile_slug": "never"}]}
SYNC = {"type": "resync_response", "role": "player", "hand_id": "h1", "to_table_seq": 22,
        "replayed_events": [TURN], "snapshot": {
            "street": "preflop", "actor_seat": 5, "pot": 30, "board": [], "seats": TURN["players"],
            "hero": {"seat": 5, "hole_cards": ["Ac", "Kh"], "turn_token": "secret",
                     "valid_actions": TURN["valid_actions"]}}}


class ClientTest(unittest.TestCase):
    @patch("pokerlab.client.Client._request", return_value={"seq": 25, "hand": None, "replay": []})
    def test_replace_bots_is_one_host_command(self, request):
        c = Client(**AUTH)
        with tempfile.TemporaryDirectory() as folder:
            ticket = Path(folder) / "host.json"
            ticket.write_text(json.dumps(dict(url="http://127.0.0.1:8787", **AUTH)))
            cmd = ["--session", str(ticket), "command", "24", "replace_bots"]
            for options, flags in [
                ({}, []),
                ({"seat": 0}, ["--seat", "0"]),
                ({"kind": "steady"}, ["--kind", "steady"]),
                ({"seat": 2, "kind": "hybrid"}, ["--seat", "2", "--kind", "hybrid"]),
            ]:
                expected = dict(seq=24, action="replace_bots", buy_in=150, **options)
                self.assertEqual(c.replace_bots(24, buy_in=150, **options), request.return_value)
                request.assert_called_once_with("POST", "command", expected, seat=True)
                request.reset_mock()
                with redirect_stdout(StringIO()) as out:
                    main([*cmd, "--buy-in", "150", *flags])
                self.assertEqual(json.loads(out.getvalue()), request.return_value)
                request.assert_called_once_with("POST", "command", expected, seat=True)
                request.reset_mock()
            for flags in ([], ["--buy-in", "20", "--review"], ["--buy-in", "20", "--to", "5"]):
                with self.assertRaises(SystemExit), redirect_stderr(StringIO()):
                    main([*cmd, *flags])
        for amount in (None, 0, -1, True, 50.0, 1_000_000_001):
            with self.assertRaisesRegex(ValueError, "buy_in"):
                c.replace_bots(24, amount)
        for seat in (-1, False, 1.5, 9):
            with self.assertRaisesRegex(ValueError, "seat"):
                c.replace_bots(24, 150, seat=seat)
        with self.assertRaisesRegex(ValueError, "kind"):
            c.replace_bots(24, 150, kind="human")
        request.assert_not_called()

    @patch("pokerlab.client.Client._request")
    def test_library_lists_public_positions(self, request):
        response = {"count": 0, "entries": [], "version": 1, "training_seed": 42, "train_samples": 65536}
        request.return_value = response
        self.assertEqual(Client().preflop_library(), response)
        request.assert_called_once_with("POST", "study/preflop_library", {})
        request.reset_mock()
        with patch("builtins.print") as emitted:
            main(["preflop-library"])
        request.assert_called_once_with("POST", "study/preflop_library", {})
        self.assertEqual(json.loads(emitted.call_args.args[0]), response)

    @patch("pokerlab.client.Client._request")
    def test_preflop_range_is_an_explicit_inspection(self, request):
        client = Client()
        q = dict(hero="AsKd", seed=70, include_to=15)
        for samples in (True, 256.0, 255, 512, 4097):
            with self.assertRaises(ValueError):
                client.preflop_range(q, samples=samples)
        for field in ("answer", "max_samples", "budget_ms", "stress", "table", "precision_samples", "robust"):
            with self.assertRaises(ValueError):
                client.preflop_range(dict(q, **{field: True}))
        request.assert_not_called()
        client.preflop_range(q, samples=1024, training_seed=0)
        request.assert_called_once_with("POST", "study/preflop_drill",
            dict(q, inspect=True, adaptive=True, range_samples=1024, training_seed=0))
        self.assertEqual(q, dict(hero="AsKd", seed=70, include_to=15))

    @patch("pokerlab.client.Client._request")
    def test_preflop_precision_reuses_hero_and_custom_size(self, request):
        c = Client()
        q = dict(hero="AcKd", seed=71, include_to=15, training_seed=0)
        for value in (True, None, 32768.0, "32768", 10000, 131071, 131073):
            with self.assertRaises(ValueError):
                c.preflop_precision(q, samples=value)
        for key in ("answer", "deal_seed", "range_samples", "budget_ms", "max_samples", "stress", "table", "robust"):
            with self.assertRaises(ValueError):
                c.preflop_precision(dict(q, **{key: True}))
        with self.assertRaisesRegex(ValueError, "hero"):
            c.preflop_precision(dict(seed=1))
        with self.assertRaisesRegex(ValueError, "training_seed"):
            c.preflop_precision(q, training_seed=None)
        request.assert_not_called()
        c.preflop_precision(q)
        request.assert_called_once_with("POST", "study/preflop_drill",
            dict(q, inspect=True, adaptive=True, precision_samples=32768))
        request.reset_mock()
        c.preflop_precision(q, samples=131072, training_seed=2**53 - 1)
        request.assert_called_once_with("POST", "study/preflop_drill",
            dict(q, inspect=True, adaptive=True, precision_samples=131072, training_seed=2**53 - 1))
        self.assertEqual(q, dict(hero="AcKd", seed=71, include_to=15, training_seed=0))

    @patch("pokerlab.client.Client._request")
    def test_preflop_robust_keeps_both_sizes_and_explicit_seed(self, request):
        c = Client()
        q = dict(hero="AsKd", seed=109, include_to=85, second_to=103, training_seed=42)
        for field in ("answer", "deal_seed", "range_samples", "budget_ms", "max_samples",
                      "precision_samples", "stress", "table"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                c.preflop_robust(dict(q, **{field: True}))
        for bad in (dict(hero=""), dict(hero=None), dict(robust=None), dict(robust=1), dict(training_seed=None)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                c.preflop_robust(dict(q, **bad))
        for seed in (False, -1, 2**53, "42"):
            with self.assertRaises(ValueError):
                c.preflop_robust(q, training_seed=seed)
        request.assert_not_called()
        c.preflop_robust(q, training_seed=None)
        request.assert_called_once_with("POST", "study/preflop_drill",
                                        dict(q, inspect=True, adaptive=True, robust=True))
        request.reset_mock()
        c.preflop_robust(q, training_seed=0)
        request.assert_called_once_with("POST", "study/preflop_drill",
                                        dict(q, inspect=True, adaptive=True, robust=True, training_seed=0))
        self.assertEqual(q, dict(hero="AsKd", seed=109, include_to=85, second_to=103, training_seed=42))
        request.reset_mock()
        c.preflop_robust(dict(hero="AsKd"))
        request.assert_called_once_with("POST", "study/preflop_drill",
                                        dict(hero="AsKd", inspect=True, adaptive=True, robust=True))

    @patch("pokerlab.client.http.client.HTTPConnection")
    def test_precision_respects_explicit_timeout_and_keeps_seat_private(self, factory):
        reply = factory.return_value.getresponse.return_value
        reply.status = 200
        reply.read.return_value = b'{}'
        for options, expected in [({}, 120), (dict(timeout=19), 19)]:
            c = Client(**AUTH, **options)
            for send, body in ((c.preflop_precision, dict(hero="AsKd")),
                               (c.preflop_robust, dict(hero="AsKd")),
                               (c.review, dict(board=[], adaptive=True, robust=True))):
                send(body)
                self.assertEqual(factory.call_args.kwargs["timeout"], expected)
                request = factory.return_value.request.call_args
                self.assertFalse({"X-Room", "X-Token"} & request.kwargs["headers"].keys())
        Client().preflop_drill(dict(hero="AsKd", robust=False, inspect=True), adaptive=True)
        self.assertEqual(factory.call_args.kwargs["timeout"], 30)
        for options, expected in [({}, 240), (dict(timeout=23), 23)]:
            c = Client(**AUTH, **options)
            for send, body in ((c.preflop_robust, dict(hero="AsKd", branch_check=True)),
                               (c.review, dict(board=[], adaptive=True, robust=True, branch_check=True))):
                send(body)
                self.assertEqual(factory.call_args.kwargs["timeout"], expected)
                request = factory.return_value.request.call_args
                self.assertFalse({"X-Room", "X-Token"} & request.kwargs["headers"].keys())

    @patch("pokerlab.client.Client._request", return_value={"robust": {}, "branch_check": {}})
    def test_branch_check_inspection_and_replay(self, request):
        client = Client()
        q = dict(hero="AsKd", include_to=85, second_to=103, seed=109)
        enabled = dict(q, inspect=True, adaptive=True, robust=True, branch_check=True)
        for bad in (None, 0, 1, "true", [], {}):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "branch_check"):
                client.preflop_robust(q, branch_check=bad)
        for send in (client.preflop_range, client.preflop_precision):
            with self.assertRaisesRegex(ValueError, "branch_check"):
                send(dict(q, branch_check=True))
        for fields in (dict(robust=False), dict(robust=1), dict(adaptive=False), dict(inspect=False),
                       dict(stress=True), dict(answer={}), dict(precision_samples=32768)):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                client.preflop_drill(dict(enabled, **fields))
        review = dict(board=[], adaptive=True, robust=True, branch_check=True, include_to=[7, 9, 37])
        for fields in (dict(robust=False), dict(robust=1), dict(adaptive=False), dict(optimize_sizes=True),
                       dict(board=["2s", "3c", "7h"]), dict(range_samples=256), dict(branch_check=1)):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                client.review(dict(review, **fields))
        request.assert_not_called()
        self.assertIs(client.preflop_robust(q, branch_check=True), request.return_value)
        request.assert_called_once_with("POST", "study/preflop_drill", enabled)
        request.reset_mock()
        client.preflop_robust(enabled, branch_check=False, training_seed=42)
        request.assert_called_once_with("POST", "study/preflop_drill",
                                        dict(enabled, branch_check=False, training_seed=42))
        request.reset_mock()
        self.assertTrue(enabled["branch_check"])
        self.assertNotIn("branch_check", q)
        self.assertIs(client.review(review), request.return_value)
        request.assert_called_once_with("POST", "study/review", review)

    @patch("pokerlab.client.Client._request", return_value={"robust": {}, "branch_check": {}})
    def test_branch_check_cli_activates_only_requested_analysis(self, request):
        with tempfile.TemporaryDirectory() as folder, redirect_stdout(StringIO()):
            path = Path(folder) / "query.json"
            for op, q in (("preflop-drill", dict(hero="AsKd")), ("review", dict(board=[]))):
                kind = op.replace("-", "_")
                path.write_text(json.dumps(q), encoding="utf-8")
                main([op, str(path), "--branch-check", "--training-seed", "0"])
                expected = dict(q, branch_check=True, robust=True, adaptive=True, training_seed=0)
                if op == "preflop-drill":
                    expected["inspect"] = True
                request.assert_called_once_with("POST", "study/" + kind, expected)
                request.reset_mock()
                path.write_text(json.dumps(expected), encoding="utf-8")
                main([op, str(path), "--no-branch-check"])
                request.assert_called_once_with("POST", "study/" + kind, dict(expected, branch_check=False))
                request.reset_mock()
                path.write_text(json.dumps(dict(q, robust=False)), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "branch_check"):
                    main([op, str(path), "--branch-check"])
                request.assert_not_called()

    @patch("pokerlab.client.Client._request", return_value={"review_ready": False, "actions": []})
    def test_response_check_postflop_only(self, request):
        client = Client()
        data = dict(board=["As", "2d", "3h"], include_to=[49], explain=True, optimize_sizes=True)
        for cards in ([], ["Td"], ["Td", "Ks"]):
            q = dict(data, board=data["board"] + cards)
            self.assertIs(client.review(q, response_check=True), request.return_value)
            request.assert_called_once_with("POST", "study/review", dict(q, response_check=True))
            request.reset_mock()
            self.assertNotIn("response_check", q)
        enabled = dict(data, response_check=True)
        for flag in (None, 0, 1, "true", {}):
            with self.subTest(flag=flag), self.assertRaisesRegex(ValueError, "response_check"):
                client.review(data, response_check=flag)
        for board in (None, [], ["Ac"], ["Ac", "As"], data["board"] * 2, "As2d3h",
                      ["As", "As", "Td"], ["As", "Ts", None]):
            with self.subTest(board=board), self.assertRaisesRegex(ValueError, "response_check"):
                client.study("review", dict(enabled, board=board))
        for key in ("stress", "adaptive", "robust", "branch_check", "training_seed", "range_samples"):
            value = {"training_seed": 0, "range_samples": 256}.get(key, True)
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "response_check"):
                client.review(dict(enabled, **{key: value}))
        with self.assertRaisesRegex(ValueError, "response_check"):
            client.review(enabled, adaptive=True)
        with self.assertRaisesRegex(ValueError, "response_check"):
            client.preflop_drill(enabled)
        request.assert_not_called()
        client.review(enabled, response_check=False)
        request.assert_called_once_with("POST", "study/review", dict(enabled, response_check=False))
        request.reset_mock()
        self.assertIs(enabled["response_check"], True)
        client.review(dict(enabled, stress=True), stress=False)
        request.assert_called_once_with("POST", "study/review", dict(enabled, stress=False))

    @patch("pokerlab.client.Client._request", return_value={"review_ready": False, "actions": []})
    def test_response_check_replay_and_cli(self, request):
        doc = json.loads(MULTIWAY.read_text(encoding="utf-8-sig"))
        doc["response_check"] = True
        plain = prepare_replay(doc, 8, include_to=[55], explain=True, optimize_sizes=True)["request"]
        self.assertNotIn("response_check", plain)
        enabled = dict(plain, response_check=True)
        self.assertEqual(prepare_replay(doc, 8, include_to=[55], explain=True, optimize_sizes=True,
                                        response_check=True)["request"], enabled)
        for frame, opts in ((1, {}), (8, {"stress": True}), (8, {"adaptive": True})):
            with self.assertRaisesRegex(ValueError, "response_check"):
                prepare_replay(doc, frame, response_check=True, **opts)
        with self.assertRaisesRegex(ValueError, "response_check"):
            prepare_replay(doc, 8, response_check=None)
        with redirect_stdout(StringIO()), tempfile.TemporaryDirectory() as folder:
            with self.assertRaisesRegex(ValueError, "response_check"):
                main(["review-replay", str(MULTIWAY), "--frame", "1", "--response-check"])
            request.assert_not_called()
            main(["review-replay", str(MULTIWAY), "--frame", "8", "--to", "55",
                  "--response-check", "--explain", "--optimize-sizes"])
            request.assert_called_once_with("POST", "study/review", enabled)
            path = Path(folder) / "review.json"
            for config, flags, expected in ((plain, [], plain), (plain, ["--response-check"], enabled),
                                            (enabled, [], enabled),
                                            (enabled, ["--no-response-check"], dict(plain, response_check=False))):
                request.reset_mock()
                path.write_text(json.dumps(config), encoding="utf-8")
                main(["review", str(path), *flags])
                request.assert_called_once_with("POST", "study/review", expected)

    @patch("pokerlab.client.Client._request", return_value={"adaptive_error": "no training data"})
    def test_training_seed_is_independent_and_requires_adaptive(self, request):
        c = Client()
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "query.json"
            for op in ("preflop-drill", "review"):
                kind = op.replace("-", "_")
                send = getattr(c, kind)
                q = dict(seed=72, training_seed=39, adaptive=True)
                send(q, training_seed=0)
                request.assert_called_once_with("POST", "study/" + kind, dict(q, training_seed=0))
                self.assertEqual(q["training_seed"], 39)
                request.reset_mock()
                send(dict(seed=72), adaptive=True, training_seed=2**53 - 1)
                request.assert_called_once_with("POST", "study/" + kind,
                                                dict(q, training_seed=2**53 - 1))
                request.reset_mock()
                for bad in (None, False, True, 0.0, 1.5, 2**53, -1, "0"):
                    with self.assertRaisesRegex(ValueError, "training_seed"):
                        send(q, training_seed=bad)
                    with self.assertRaisesRegex(ValueError, "training_seed"):
                        c.study(kind, dict(q, training_seed=bad))
                for config in ({}, {"adaptive": False}, {"adaptive": 1}):
                    with self.assertRaisesRegex(ValueError, "adaptive"):
                        send(config, training_seed=0)
                with self.assertRaisesRegex(ValueError, "adaptive"):
                    send(q, adaptive=False)
                path.write_text(json.dumps(q), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "adaptive"):
                    main([op, str(path), "--no-adaptive"])
                request.assert_not_called()
                for flags, expected in [([], q), (["--training-seed", "0"], dict(q, training_seed=0))]:
                    with redirect_stdout(StringIO()):
                        main([op, str(path), *flags])
                    request.assert_called_once_with("POST", "study/" + kind, expected)
                    request.reset_mock()

    @patch("pokerlab.client.http.client.HTTPConnection")
    def test_adaptive_requests_timeouts_and_cli_overrides(self, factory):
        conn = factory.return_value
        reply = conn.getresponse.return_value
        reply.status = 200
        partial = {"adaptive_error": "unvisited class", "review_ready": True}
        reply.read.return_value = json.dumps(partial).encode()
        examples = Path(__file__).resolve().parent / "examples"
        client = Client(**AUTH)
        for op, file in (("preflop-drill", "preflop-adaptive.json"), ("review", "review-adaptive.json")):
            with self.subTest(operation=op):
                kind = op.replace("-", "_")
                path = examples / file
                data = json.loads(path.read_text(encoding="utf-8"))
                self.assertTrue(data["adaptive"])
                send = getattr(client, kind)
                self.assertEqual(send(data, stress=True), partial)
                self.assertEqual(factory.call_args.kwargs["timeout"], 30)
                self.assertEqual(json.loads(conn.request.call_args.kwargs["body"]), dict(data, stress=True))
                self.assertFalse({"X-Room", "X-Token"} & conn.request.call_args.kwargs["headers"].keys())
                send(data, adaptive=False)
                self.assertEqual(factory.call_args.kwargs["timeout"], 15)
                self.assertEqual(client.timeout, 15)
                self.assertEqual(json.loads(conn.request.call_args.kwargs["body"]), dict(data, adaptive=False))
                self.assertEqual(data, json.loads(path.read_text(encoding="utf-8")))
                calls = factory.call_count
                for key in ("adaptive", "stress"):
                    for invalid in (0, 1, "false", []):
                        with self.assertRaises(ValueError):
                            send(data, **{key: invalid})
                self.assertEqual(factory.call_count, calls)
                for flags, expected in [
                        ([], data),
                        (["--no-adaptive", "--stress"], dict(data, adaptive=False, stress=True)),
                        (["--adaptive", "--no-stress"], dict(data, stress=False))]:
                    out = StringIO()
                    with redirect_stdout(out):
                        main([op, str(path), *flags])
                    self.assertEqual(json.loads(out.getvalue()), partial)
                    self.assertEqual(conn.request.call_args.args, ("POST", "/api/study/" + kind))
                    self.assertEqual(json.loads(conn.request.call_args.kwargs["body"]), expected)
                for options, timeout in [({}, 30), ({"timeout": 15}, 15), ({"timeout": None}, None),
                                         ({"workstation": True}, 120), ({"high_memory": True}, 420)]:
                    Client(**options).study(kind, data)
                    self.assertEqual(factory.call_args.kwargs["timeout"], timeout)

    @patch("pokerlab.client.Client._request", return_value={"choices": []})
    def test_preflop_stress_option_and_override(self, request):
        q = dict(players=2, sb=1, bb=2, buy_in=30, hero="AsKd", answer=dict(action="call"))
        client = Client()
        client.preflop_drill(q, stress=True)
        request.assert_called_once_with("POST", "study/preflop_drill", dict(q, stress=True))
        self.assertNotIn("stress", q)
        for invalid in (0, 1, "true", []):
            with self.assertRaises(ValueError):
                client.preflop_drill(q, stress=invalid)
        self.assertEqual(request.call_count, 1)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "drill.json"
            for flag, source, expected in [
                    ([], q, q), ([], dict(q, stress=True), dict(q, stress=True)),
                    (["--stress"], q, dict(q, stress=True)),
                    (["--no-stress"], dict(q, stress=True), dict(q, stress=False))]:
                request.reset_mock()
                path.write_text(json.dumps(source))
                with redirect_stdout(StringIO()):
                    main(["preflop-drill", str(path), *flag])
                request.assert_called_once_with("POST", "study/preflop_drill", expected)

    @patch("pokerlab.client.http.client.HTTPConnection")
    def test_preflop_requests_and_cli_do_not_send_seat_credentials(self, factory):
        conn = factory.return_value
        reply = conn.getresponse.return_value
        reply.status = 200
        reply.read.return_value = b'{"accepted":true}'
        session = "7" * 64
        client = Client(**AUTH, session=session)
        queries = [
            ("preflop_drill", dict(players=4, sb=1, bb=2, buy_in=100, hero="AsKd",
                                   answer=dict(action="raise_to", to=19), max_samples=128)),
            ("preflop_drill", dict(players=4, sb=1, bb=2, buy_in=100, hero="AsKd",
                                   include_to=19, precision_samples=32768, adaptive=True, inspect=True)),
            ("preflop_drill", dict(players=4, sb=1, bb=2, buy_in=100, hero="AsKd",
                                   include_to=19, robust=True, adaptive=True, inspect=True)),
            ("hu_jam", dict(sb=1, bb=2, ante=1, stacks=[20, 30], hero="AsKd")),
            ("showdown", json.loads((Path(__file__).parent / "examples/showdown.json").read_bytes())),
        ]
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder) / "study.json"
            account = Path(folder) / "account.json"
            account.write_text(json.dumps(dict(url="http://127.0.0.1:8787", session=session)))
            for kind, query in queries:
                with self.subTest(kind=kind):
                    config.write_text(json.dumps(query), encoding="utf-8-sig")
                    conn.request.reset_mock()
                    self.assertEqual(getattr(client, kind)(query), {"accepted": True})
                    for command in ([kind.replace("_", "-")], ["study", kind]):
                        buf = StringIO()
                        with redirect_stdout(buf):
                            main(["--account", str(account), *command, str(config)])
                        self.assertEqual(json.loads(buf.getvalue()), {"accepted": True})
                    self.assertEqual(conn.request.call_count, 3)
                    for call in conn.request.call_args_list:
                        self.assertEqual(call.args, ("POST", "/api/study/" + kind))
                        self.assertEqual(json.loads(call.kwargs["body"]), query)
                        headers = call.kwargs["headers"]
                        self.assertEqual(headers["X-Session"], session)
                        self.assertFalse({"X-Room", "X-Token"} & headers.keys())

    @patch("pokerlab.client.Client._request", return_value={"id": JOB, "resumed_from": 25})
    def test_resume_job_tighter_target(self, request):
        client = Client()
        for goal in (True, False, [], {}, -1, "0", float("inf"), float("nan"), 10**500):
            with self.assertRaises(ValueError):
                client.resume_job(JOB, 50, target_gap=goal)
        request.assert_not_called()
        client.resume_job(JOB, 50, target_gap=0)
        request.assert_called_once_with("POST", "jobs/" + JOB + "/resume", {"iterations": 50, "target_gap": 0})
        with redirect_stdout(StringIO()):
            main(["resume-job", JOB, "75", "--backend", "cpu", "--target-gap", "0.021"])
        request.assert_called_with("POST", "jobs/" + JOB + "/resume",
                                   {"iterations": 75, "backend": "cpu", "target_gap": .021})

    @patch("pokerlab.client.Client._request", return_value={"id": JOB, "resumed_from": 25})
    def test_resume_backend_and_default_omission(self, request):
        c = Client()
        with tempfile.TemporaryDirectory() as folder:
            checkpoint = Path(folder) / "job.rrcp"
            data = b"RRCP\x00\xff"
            checkpoint.write_bytes(data)
            for backend in (None, "cpu", "cuda", "auto"):
                flags = [] if backend is None else ["--backend", backend]
                kw = {} if backend is None else {"backend": backend}
                url = "jobs/resume?iterations=52" + (f"&backend={backend}" if backend else "")
                self.assertEqual(c.resume_checkpoint(data, 52, **kw), request.return_value)
                request.assert_called_with("POST", url, data)
                self.assertEqual(c.resume_job(JOB, 52, **kw), request.return_value)
                request.assert_called_with("POST", "jobs/" + JOB + "/resume", {"iterations": 52, **kw})
                with redirect_stdout(StringIO()) as out:
                    main(["resume-job", JOB, "52", *flags])
                    request.assert_called_with("POST", "jobs/" + JOB + "/resume", {"iterations": 52, **kw})
                    main(["resume-checkpoint", str(checkpoint), "52", *flags])
                    method, path, stream = request.call_args.args
                    self.assertEqual((method, path, stream.length), ("POST", url, len(data)))
                    self.assertEqual([json.loads(line) for line in out.getvalue().splitlines()],
                                     [request.return_value]*2)
            request.reset_mock()
            for invalid in (None, "", "Cpu", "CUDA", " auto", "cuda&pot=0", 1, True, [], {}):
                for source, method in ((data, c.resume_checkpoint), (JOB, c.resume_job)):
                    with self.subTest(value=invalid, method=method.__name__), self.assertRaises(ValueError):
                        method(source, 52, backend=invalid)
            for op, source in (("resume-checkpoint", str(checkpoint)), ("resume-job", JOB)):
                with redirect_stderr(StringIO()), self.assertRaises(SystemExit) as error:
                    main([op, source, "52", "--backend", "CUDA"])
                self.assertEqual(error.exception.code, 2)
            request.assert_not_called()

    def test_high_memory_file_guards_and_chunk_sizes(self):
        c = Client(high_memory=True)
        self.assertEqual((c.checkpoint_limit, c.timeout), (10 << 30, 420))
        self.assertEqual(Client(workstation=True).timeout, 120)
        self.assertEqual(Client(high_memory=True, timeout=29).timeout, 29)
        for wrong in (1, None, "false"):
            with self.assertRaises(ValueError):
                Client(high_memory=wrong)
        for wrong in (0, -1, 20001, 2.5, True):
            with self.assertRaises(ValueError):
                c.resume_job(JOB, wrong)

        payload = b"x" * ((2 << 20) + 11)
        f = BytesIO(b"prefix" + payload)
        f.seek(6)
        upload = c._checkpoint_data(f)
        self.assertEqual(upload.length, len(payload))
        self.assertEqual([len(block) for block in upload], [1 << 20, 1 << 20, 11])
        f.seek(0)
        upload = c._checkpoint_data(f)
        f.truncate(32)
        with self.assertRaises(ValueError):
            list(upload)
        raw = BytesIO(payload)
        raw.length = len(payload)
        dst = BytesIO()
        self.assertEqual(c._read_checkpoint(raw, dst), len(payload))
        self.assertEqual(dst.getvalue(), payload)
        raw.seek(0)
        raw.length = (10 << 30) + 1
        with self.assertRaises(ValueError):
            c._read_checkpoint(raw, BytesIO())
        self.assertEqual(raw.tell(), 0)
        raw.length = len(payload) + 10
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            c._read_checkpoint(raw, BytesIO())
        raw.seek(0)
        raw.length = None
        c.checkpoint_limit = 1 << 20
        with self.assertRaises(ValueError):
            c._read_checkpoint(raw, BytesIO())
        self.assertEqual(raw.tell(), (1 << 20) + 1)

    def test_credentials_and_checkpoint_guards(self):
        with self.assertRaises(ValueError):
            Client("http://example.com").login("alice", "c" * 64)
        with self.assertRaises(ValueError):
            Client("http://example.com", session="a" * 64)
        with self.assertRaises(ValueError):
            Client("http://example.com", gateway=("gateway", "mock"))
        with self.assertRaises(ValueError):
            Client().resume_checkpoint(b"test", 20001)
        with self.assertRaises(ValueError):
            Client().checkpoint_info(b"")
        with self.assertRaises(ValueError):
            Client().suggest(1, "abc", use_book=True, job=JOB)
        with self.assertRaises(ValueError):
            Client().suggest(1, "abc", include_to=12, job=JOB)
        for amount in (-1, 0, True, 12.5, "12", 2**64):
            with self.assertRaises(ValueError):
                Client().suggest(1, "abc", include_to=amount)
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "identity.json"
            path.write_text(json.dumps({"url": "https://example.com", "session": "a" * 64}))
            with self.assertRaisesRegex(SystemExit, "2"), patch("sys.stderr", StringIO()):
                main(["--account", str(path), "--url", "https://other.example", "whoami"])

    @patch("pokerlab.client.Client._request", return_value={})
    def test_sweep_routes_and_cli(self, request):
        entry = "37fd" * 8
        line = "b2-9-4-6-1-2-200-0-5-13-Js8h4c-rrbook-1-a~m13.33,75.70.1.0"
        client = Client(**AUTH)
        for command, endpoint, method in [
            ("sweep-job", f"jobs/{JOB}/sweep", client.sweep_job),
            ("practice-pack-sweep", "study/practice-pack/sweep", client.practice_pack_sweep),
            ("practice-sweep", "study/practice-library/sweep", client.practice_sweep),
        ]:
            job = command == "sweep-job"
            args = [JOB] if job else [entry, line]
            flags = [JOB] if job else [entry, "--line", line]
            for prefix, path in [((), (0, 1, 2, 1)), (("Ac",), (0, 0, 1, 1, 0))]:
                payload = dict(path=list(path), runout=list(prefix))
                if not job:
                    payload.update(entry=entry, line=line)
                result = {"result": {"path": list(path), "export_runout": list(prefix)}}
                request.return_value = result
                self.assertEqual(method(*args, path, runout=prefix), result)
                request.assert_called_once_with("POST", endpoint, payload)
                request.reset_mock()
                with redirect_stdout(StringIO()) as out:
                    main([command, *flags, "--path", *map(str, path), *(["--runout", *prefix] if prefix else [])])
                self.assertEqual(json.loads(out.getvalue()), result)
                request.assert_called_once_with("POST", endpoint, payload)
                request.reset_mock()

    @patch("pokerlab.client.Client._request")
    def test_sweep_rejects_bad_inputs_locally(self, request):
        c = Client()
        line = "b2-9-4-6-1-2-200-0-5-13-Js8h4c-rrbook-1-a~m13.33,75.70.1.0"
        for path in ("00", None, [], [0], [0] * 33, [True, 0], [0, 0.], [-1, 1], [1, 11]):
            with self.assertRaises(ValueError):
                c.sweep_job(JOB, path)
        for cards in ("Ac", ["As", "Kd"], [1], ["A♣"], None):
            with self.assertRaises(ValueError):
                c.sweep_job(JOB, [0, 0], runout=cards)
        with self.assertRaises(ValueError):
            c.sweep_job("../" + JOB, [0, 0])
        for sweep in (c.practice_sweep, c.practice_pack_sweep):
            for entry, route, prefix in [("x", line, []), (JOB, {}, []), (JOB, line, ["8h"])]:
                with self.assertRaises(ValueError):
                    sweep(entry, route, [0, 0], runout=prefix)
        request.assert_not_called()

    @patch("pokerlab.client.Client._request", return_value={})
    def test_practice_pack_uses_dedicated_flop_routes(self, request):
        c = Client()
        entry = "37fd" * 8
        line = "b2-9-4-6-1-2-200-0-5-13-Js8h4c-rrbook-1-a~m13.33,75.70.1.0"
        c.practice_pack()
        request.assert_called_once_with("GET", "study/practice-pack")
        c.practice_pack_flop(entry, line=line)
        request.assert_called_with("POST", "study/practice-pack/flop",
                                   {"entry": entry, "line": line, "runout": []})
        for args in ((entry, ""), (entry, None), ("../" + entry, line), (entry, {"line": line})):
            with self.assertRaises(ValueError):
                c.practice_pack_flop(*args)
        with self.assertRaises(TypeError):
            c.practice_pack_flop(entry, line, runout=["Th"])
        self.assertEqual(request.call_count, 2)

    @patch("pokerlab.client.Client._request")
    def test_practice_pack_view_is_read_only(self, request):
        entry = "19d5c420e1ca89c7d52a5e818631ed50"
        line = "b2-6-1-3-5-10-1000-0-25-83-Ts9h8d-rrbook-1-8d736a0c7c6cbf62~m13.33.75.1.0"
        c = Client(**AUTH)
        path = "study/practice-pack/view"
        for cards in (["Ac"], ("Kd", "Ac")):
            payload = {"entry": entry, "line": line, "runout": list(cards)}
            reply = {"request": {"save_checkpoint": False, "export_runout": list(cards)},
                     "result": {"export_runout": list(cards)}, "io": {"read_bytes": 321}}
            request.return_value = reply
            self.assertEqual(c.practice_pack_view(entry, line, cards), reply)
            request.assert_called_once_with("POST", path, payload)
            self.assertIsNot(request.call_args.args[2]["runout"], cards)
            request.reset_mock()
            with redirect_stdout(StringIO()) as out:
                main(["practice-pack-view", entry, "--line", line, "--runout", *cards])
            self.assertEqual(json.loads(out.getvalue()), reply)
            request.assert_called_once_with("POST", path, payload)
            request.reset_mock()
        for status in (403, 404, 409, 422, 429):
            request.side_effect = ApiError(status, "practice data unavailable")
            with self.assertRaises(ApiError) as error:
                c.practice_pack_view(entry, line=line, runout=["Ac"])
            self.assertEqual(error.exception.status, status)
            request.assert_called_once_with("POST", path, {"entry": entry, "line": line, "runout": ["Ac"]})
            request.reset_mock()

    @patch("pokerlab.client.Client._request")
    def test_practice_pack_view_rejects_bad_input_before_request(self, request):
        entry = "a" * 32
        line = "b2-9-4-6-10-20-400-2-40-116-Ts9h8d-rrbook-1-a~m13.33..1.1!4.50..0.1!5...0.1"
        c = Client()
        for bad_entry, bad_line in ((None, line), ("../" + entry, line), (entry, None),
                                    (entry, "b1-test"), (entry, {"line": line})):
            with self.assertRaises(ValueError):
                c.practice_pack_view(bad_entry, bad_line, ["Ac"])
        for cards in ([], None, "Ac", ["Ac", "Ac"], ["Ac", "Kd", "4h"], ["Ts"], ["Ac", "9h"],
                      ["8d", "Ac"], ["10h"], ["XX"], [True], [{}]):
            with self.assertRaises(ValueError):
                c.practice_pack_view(entry, line, cards)
        for flags in ([], ["--line", line], ["--line", line, "--runout"], ["--runout", "Ac"]):
            with self.assertRaises(SystemExit), redirect_stderr(StringIO()):
                main(["practice-pack-view", entry, *flags])
        request.assert_not_called()

    @patch("pokerlab.client.Client._request", return_value={})
    def test_practice_library_uses_distinct_ids_and_keeps_request(self, request):
        c = Client(workstation=True, **AUTH)
        entry = "37fd" * 8
        line = "b2-9-4-6-1-2-200-0-5-13-Js8h4c-rrbook-1-a~m13.33,75.70.1.0"
        config = dict(large_tree=True, save_checkpoint=True, export_runout=["Ts"],
                      board=["Js", "8h", "4c"], iterations=25, backend="cpu")
        c.practice_library()
        request.assert_called_once_with("GET", "study/practice-library")
        c.save_practice(JOB, line)
        request.assert_called_with("POST", f"jobs/{JOB}/practice", {"line": line})
        for cards in (None, [], ("2s", "Kd")):
            c.open_practice(entry, config, runout=cards)
            expected = dict(config, export_runout=["Ts"] if cards is None else list(cards))
            request.assert_called_with("POST", "study/practice-library/open",
                                       {"entry": entry, "request": expected})
            self.assertEqual(config["export_runout"], ["Ts"])
            c.open_practice(entry, line=line, runout=cards)
            request.assert_called_with("POST", "study/practice-library/open",
                                       {"entry": entry, "line": line, "runout": list(cards or ())})
        c.practice_flop(entry, line=line)
        request.assert_called_with("POST", "study/practice-library/flop",
                                   {"entry": entry, "line": line, "runout": []})
        flop = dict(config, export_runout=[])
        c.practice_flop(entry, flop)
        request.assert_called_with("POST", "study/practice-library/flop", {"entry": entry, "request": flop})
        c.delete_practice(entry)
        request.assert_called_with("DELETE", "study/practice-library/" + entry)
        request.reset_mock()
        for invalid in (entry.upper(), entry + "/open", entry[:-1], None, True):
            with self.assertRaises(ValueError):
                c.delete_practice(invalid)
            with self.assertRaises(ValueError):
                c.open_practice(invalid, config)
        for bad in ("b1-" + line[3:], line + "\n", line + "9" * 2048, "b2-../", None):
            with self.assertRaises(ValueError):
                c.save_practice(JOB, bad)
        for method in (c.practice_flop, c.open_practice):
            with self.assertRaises(ValueError):
                method(entry)
            with self.assertRaises(ValueError):
                method(entry, config, line=line)
        with self.assertRaises(ValueError):
            c.practice_flop(entry, config)
        with self.assertRaises(ValueError):
            c.open_practice(entry, line=line, runout=["3d", "3d"])
        for q in ({}, dict(config, save_checkpoint=False), dict(config, large_tree=1),
                  dict(config, export_runout=["As", "As"]), dict(config, export_runout=None)):
            with self.assertRaises(ValueError):
                c.open_practice(entry, q)
        request.assert_not_called()

    @patch("pokerlab.client.Client._request", return_value={})
    def test_practice_view_selects_only_requested_cards(self, request):
        c = Client(workstation=True, **AUTH)
        entry = "37fd" * 8
        line = "b2-9-4-6-1-2-200-0-5-13-Js8h4c-rrbook-1-a~m13...0.1"
        config = dict(large_tree=True, save_checkpoint=True, export_runout=["Ts"], iterations=37)
        path = "study/practice-library/view"
        c.practice_view(entry, config)
        request.assert_called_once_with("POST", path, {"entry": entry, "request": config})
        c.practice_view(entry, config, runout=("2s", "Th"))
        request.assert_called_with("POST", path, {"entry": entry,
                                                "request": dict(config, export_runout=["2s", "Th"])})
        self.assertEqual(config["export_runout"], ["Ts"])
        c.practice_view(entry, line=line, runout=["2s"])
        request.assert_called_with("POST", path, {"entry": entry, "line": line, "runout": ["2s"]})
        c.index_practice(JOB, entry, line)
        request.assert_called_with("POST", f"jobs/{JOB}/practice-index", {"entry": entry, "line": line})
        request.reset_mock()
        for cards in ([], None, "Ts", ["2s", "2s"], ["2s", "3s", "4s"], ["Xc"]):
            with self.assertRaises(ValueError):
                c.practice_view(entry, line=line, runout=cards)
        with self.assertRaises(ValueError):
            c.practice_view(entry, config, runout=[])
        with self.assertRaises(ValueError):
            c.practice_view(entry, config, line=line)
        with self.assertRaises(ValueError):
            c.practice_view(entry, runout=["2c"])
        for args in ((JOB, "bad", line), (JOB, entry, "b1-test"), (JOB + "/bad", entry, line)):
            with self.assertRaises(ValueError):
                c.index_practice(*args)
        request.assert_not_called()
        for status in (409, 410, 422):
            request.side_effect = ApiError(status, "practice index unavailable")
            with self.assertRaises(ApiError) as error:
                c.practice_view(entry, config)
            self.assertEqual(error.exception.status, status)
            # Neither an absent nor a damaged index may trigger a full open.
            request.assert_called_once_with("POST", path, {"entry": entry, "request": config})
            request.reset_mock()

    @patch("pokerlab.client.Client._request", return_value={})
    def test_practice_library_cli(self, request):
        entry = "c" * 32
        line = "b2-9-4-6-1-2-200-0-5-13-Js8h4c-rrbook-1-a"
        config = dict(large_tree=True, save_checkpoint=True, export_runout=["Ts"])
        with tempfile.TemporaryDirectory() as d, redirect_stdout(StringIO()):
            path = Path(d) / "original.json"
            path.write_text(json.dumps(config), encoding="utf-8")
            main(["practice-library"])
            request.assert_called_once_with("GET", "study/practice-library")
            main(["--workstation", "save-practice", JOB, line])
            request.assert_called_with("POST", f"jobs/{JOB}/practice", {"line": line})
            for args, cards in (([], ["Ts"]), (["--runout"], []), (["--runout", "Ks", "Kd"], ["Ks", "Kd"])):
                main(["--workstation", "open-practice", entry, str(path), *args])
                request.assert_called_with("POST", "study/practice-library/open",
                                           {"entry": entry, "request": dict(config, export_runout=cards)})
            main(["open-practice", entry, "--line", line, "--runout", "8c"])
            request.assert_called_with("POST", "study/practice-library/open",
                                       {"entry": entry, "line": line, "runout": ["8c"]})
            main(["practice-flop", entry, "--line", line])
            request.assert_called_with("POST", "study/practice-library/flop",
                                       {"entry": entry, "line": line, "runout": []})
            main(["practice-view", entry, "--line", line, "--runout", "2s", "Th"])
            request.assert_called_with("POST", "study/practice-library/view",
                                       {"entry": entry, "line": line, "runout": ["2s", "Th"]})
            main(["practice-view", entry, str(path)])
            request.assert_called_with("POST", "study/practice-library/view", {"entry": entry, "request": config})
            main(["index-practice", JOB, entry, line])
            request.assert_called_with("POST", f"jobs/{JOB}/practice-index", {"entry": entry, "line": line})
            request.reset_mock()
            with self.assertRaises(ValueError):
                main(["practice-view", entry, "--line", line])
            with self.assertRaises(SystemExit), redirect_stderr(StringIO()):
                main(["practice-view", entry, str(path), "--line", line, "--runout", "2s"])
            request.assert_not_called()
            with self.assertRaises(SystemExit), redirect_stderr(StringIO()):
                main(["practice-flop", entry, str(path), "--line", line])
            main(["delete-practice", entry])
            request.assert_called_with("DELETE", f"study/practice-library/{entry}")

    @patch("pokerlab.client.Client._request", return_value={})
    def test_open_checkpoint_preserves_missing_vs_empty_runout(self, request):
        c = Client()
        for selection, suffix in ((None, ""), ([], "?runout="), (["5c", "Jd"], "?runout=5c,Jd")):
            c.open_checkpoint(b"archive", selection)
            request.assert_called_once_with("POST", "jobs/checkpoint-open" + suffix, b"archive")
            request.reset_mock()
        for invalid in ("Jd", ["5c", "5c"], ["Jd&iterations=1"]):
            with self.assertRaises(ValueError):
                c.open_checkpoint(b"archive", invalid)
        with self.assertRaises(ValueError):
            c.open_checkpoint(b"")
        request.assert_not_called()
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "save.rrcp"
            path.write_bytes(b"archive")
            args = ["open-checkpoint", str(path)]
            for flags, suffix in (([], ""), (["--root"], "?runout="), (["5c", "Jd"], "?runout=5c,Jd")):
                with redirect_stdout(StringIO()):
                    main([*args, *flags])
                self.assertEqual(request.call_args.args[:2], ("POST", "jobs/checkpoint-open" + suffix))
                request.reset_mock()
            with self.assertRaises(SystemExit), patch("sys.stderr", StringIO()):
                main([*args, "5c", "--root"])
            request.assert_not_called()

    @patch("pokerlab.client.Client._request", return_value={})
    def test_compare_exact_wager_from_cli(self, request):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "seat.json"
            path.write_text(json.dumps(dict(AUTH, url="http://127.0.0.1:8787")))
            args = ["--session", str(path), "suggest", "7", "compare", "--include-to", "23"]
            with redirect_stdout(StringIO()):
                main([*args, "--use-book"])
            request.assert_called_once_with("POST", "decisions",
                dict(seq=7, decision_id="compare", include_to=23, use_book=True,
                     budget_ms=100, max_samples=1000), seat=True)
            with self.assertRaises(SystemExit), patch("sys.stderr", StringIO()):
                main([*args, "--job", JOB])

    @patch("pokerlab.client.http.client.HTTPSConnection")
    @patch("pokerlab.client.connect")
    def test_gateway_independent_of_credentials(self, connect_mock, factory):
        c = Client("https://example.com", **AUTH, session="a" * 64, gateway=("gate", "mock"))
        reply = factory.return_value.getresponse.return_value
        reply.status = 200
        reply.read.return_value = b"{}"
        c.whoami()
        headers = factory.return_value.request.call_args.kwargs["headers"]
        self.assertEqual(headers["X-Session"], "a" * 64)
        self.assertNotIn("X-Token", headers)
        ws = connect_mock.return_value.__enter__.return_value
        ws.__iter__.return_value = [json.dumps(VIEW)]
        self.assertEqual(next(c.snapshots()), VIEW)
        self.assertEqual(connect_mock.call_args.kwargs["additional_headers"],
                         {"Authorization": headers["Authorization"]})
        self.assertEqual(json.loads(ws.send.call_args.args[0]), dict(AUTH, session="a" * 64))
        self.assertEqual(c.ticket(), AUTH)

    @patch("pokerlab.client.http.client.HTTPConnection")
    def test_routes_scoping_and_stale_command(self, factory):
        c = Client()
        conn = factory.return_value
        reply = conn.getresponse.return_value
        reply.status = 200
        reply.read.return_value = json.dumps(AUTH).encode()
        self.assertEqual(c.create(name="bot"), "ABCDEF")
        self.assertEqual(c.join("ABCDEF", "bot", 100), "ABCDEF")
        reply.read.return_value = json.dumps(VIEW).encode()
        seq = c.state()["seq"]
        c.command(seq, "raise_to", to=40)
        args = conn.request.call_args
        self.assertEqual(args.args, ("POST", "/api/command"))
        self.assertEqual(json.loads(args.kwargs["body"]), {"seq": 7, "action": "raise_to", "to": 40})
        self.assertEqual(args.kwargs["headers"]["X-Token"], AUTH["token"])
        reply.status = 409
        reply.read.return_value = b'{"error":"stale"}'
        with self.assertRaises(ApiError):
            c.command(seq, "check")
        self.assertEqual(conn.request.call_count, 5)
        reply.status = 200
        reply.read.return_value = json.dumps({"id": JOB, "status": "done"}).encode()
        self.assertEqual(c.submit({"pot": 10}), JOB)
        self.assertEqual(c.wait(JOB)["status"], "done")
        c.poll(JOB, summary=True)
        c.pause(JOB)
        c.pause(JOB, False)
        c.node(JOB, 0)
        c.query(JOB, 0, "AsAh", ["2c", "3d", "4h"])
        c.cancel(JOB)
        c.study("icm", {})
        c.river({})
        for request in conn.request.call_args_list[5:]:
            self.assertNotIn("X-Token", request.kwargs["headers"])
        self.assertEqual(conn.request.call_args_list[-3].args, ("DELETE", "/api/jobs/" + JOB))
        with self.assertRaises(ValueError):
            c.poll("../state")

    @patch("pokerlab.client.connect")
    def test_websocket_first_frame_private_and_policy_once(self, connect):
        c = Client(**AUTH)
        ws = connect.return_value.__enter__.return_value
        ws.__iter__.return_value = [json.dumps(VIEW), json.dumps(VIEW)]
        seen = []
        with patch.object(c, "command") as cmd:
            c.play(lambda view: seen.append(view) or {"action": "check"})
            cmd.assert_called_once_with(7, action="check")
        self.assertEqual(json.loads(ws.send.call_args.args[0]), AUTH)
        self.assertEqual(connect.call_args.args[0], "ws://127.0.0.1:8787/api/ws")
        self.assertEqual(seen[0]["seats"][1]["cards"], ["Qh", "Qs"])
        self.assertEqual(seen[0]["seats"][0]["cards"], [])
        self.assertNotIn("token", json.dumps(seen))
        self.assertIsNone(decision(dict(VIEW, me=2), lambda _: self.fail()))

    def test_cli_session(self):
        with tempfile.TemporaryDirectory() as d, patch.object(Client, "_request", return_value=AUTH):
            session = Path(d) / "seat.json"
            output = StringIO()
            with redirect_stdout(output):
                main(["--session", str(session), "join", "ABCDEF", "B", "100"])
            self.assertNotIn("token", output.getvalue())
            self.assertEqual(json.loads(session.read_text())["token"], AUTH["token"])
            with self.assertRaises(FileExistsError):
                main(["--session", str(session), "join", "ABCDEF", "B", "100"])


@unittest.skipUnless(os.environ.get("POKERLAB_BIN"), "Set POKERLAB_BIN for loopback integration")
class IntegrationTest(unittest.TestCase):
    def setUp(self):
        # Loopback tests must never inherit an operator's account or storage paths.
        self.enterContext(patch.dict(os.environ))
        for name in ("POKERLAB_ACCOUNTS", "POKERLAB_STATE", "POKERLAB_STATE_KEY_FILE",
                     "POKERLAB_CACHE", "POKERLAB_KEY", "POKERLAB_KEY_FILE"):
            os.environ.pop(name, None)

    def test_practice_view_loopback(self):
        """Use an actual older library when POKERLAB_LEGACY_BIN points to 0.36.0."""
        binary = os.environ["POKERLAB_BIN"]
        legacy = os.environ.get("POKERLAB_LEGACY_BIN")
        with tempfile.TemporaryDirectory() as folder:
            @contextmanager
            def server(exe):
                cmd = [exe, "--bind", "127.0.0.1:0", "--workstation", "--practice-library", folder]
                with subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True, encoding="utf-8") as proc:
                    try:
                        yield proc.stdout.readline().split()[1]
                    finally:
                        proc.terminate()
                        proc.wait(timeout=10)

            with server(legacy or binary) as url:
                c = Client(url, workstation=True)
                moves = [{"action": "fold"} for _ in range(9)]
                moves[4] = {"action": "raise_to", "to": 5}
                moves[6] = {"action": "raise_to", "to": 13}
                r = c.book_ranges(dict(players=9, sb=1, bb=2, ante=0, buy_in=27,
                                       board=["Js", "8h", "4c"], history=moves + [{"action": "call"}]))
                line = "b2-9-4-6-1-2-27-0-5-13-Js8h4c-" + r["version"]
                config = {k: r[k] for k in ("board", "oop", "ip", "stack", "pot", "min_bet")}
                config.update(large_tree=True, save_checkpoint=True, export_runout=[], iterations=1,
                              backend="cpu", threads=4, bets=[50], raises=[], max_raises=0, allow_all_in=False)
                job = c.submit(config)
                state = c.wait(job, timeout=60)
                self.assertTrue(state["checkpoint_ready"], state.get("error"))
                saved = c.save_practice(job, line)
                cards = ["2s", "Th"]
                expected = c.view_job(job, cards)["result"]
                if legacy:
                    archive = c.checkpoint(job)

            with server(binary) as url:
                c = Client(url, workstation=True)
                self.assertEqual(c.practice_library()["entries"], [saved])
                entry = saved["entry"]
                if legacy:
                    with self.assertRaises(ApiError) as missing:
                        c.practice_view(entry, line=line, runout=cards)
                    self.assertEqual(missing.exception.status, 410)
                    with self.assertRaises(ApiError) as missing:
                        c.practice_sweep(entry, line, [0, 0])
                    self.assertEqual(missing.exception.status, 410)
                    # The HTTP suite exercises open_practice. An uploaded
                    # copy also qualifies when every archive byte matches.
                    opened = c.open_checkpoint(archive)
                    self.assertTrue(c.wait(opened["id"], timeout=60)["checkpoint_ready"])
                    # Reopening an old solve computes an additional quality
                    # report for every river, without changing any old EVs.
                    full = c.view_job(opened["id"], cards)["result"]
                    self.assertNotIn("river_quality", expected)
                    self.assertNotIn("turn_quality", expected)
                    self.assertEqual({k: v for k, v in full.items()
                                      if k not in ("flop_quality", "turn_quality", "river_quality")}, expected)
                    self.assertNotIn("flop_quality", expected)
                    flops = {str(n["id"]) for n in expected["nodes"] if len(n["board"]) == 3}
                    self.assertTrue(flops)
                    self.assertEqual(set(full["flop_quality"]), flops)
                    turns = {str(n["id"]) for n in expected["nodes"] if len(n["board"]) == 4}
                    self.assertTrue(turns)
                    self.assertEqual(set(full["turn_quality"]), turns)
                    rivers = {str(n["id"]) for n in expected["nodes"] if len(n["board"]) == 5}
                    self.assertTrue(rivers)
                    self.assertEqual(set(full["river_quality"]), rivers)
                    expected = full
                    added = c.index_practice(opened["id"], entry, line)
                    self.assertIs(added["indexed"], True)
                    self.assertGreater(added["bytes"], 0)
                    self.assertEqual(c.practice_library()["entries"], [saved])
                view = c.practice_view(entry, config, runout=cards)
                self.assertEqual(view["request"], dict(config, export_runout=cards))
                self.assertEqual(config["export_runout"], [])
                self.assertEqual(view["result"], expected)
                self.assertLess(view["io"]["read_bytes"], saved["bytes"])
                stdout = StringIO()
                with redirect_stdout(stdout):
                    main(["--workstation", "--url", url, "practice-view", entry, "--line", line,
                          "--runout", *cards])
                self.assertEqual(json.loads(stdout.getvalue()), view)
                report = c.practice_sweep(entry, line, [0, 0, 0, 0], runout=cards[:1])
                self.assertEqual(report["result"]["export_runout"], cards[:1])
                self.assertEqual(len(report["result"]["nodes"]), 48)
                self.assertAlmostEqual(sum(n["weight"] for n in report["result"]["nodes"]), 1.)
                with redirect_stdout(StringIO()) as out:
                    main(["--workstation", "--url", url, "practice-sweep", entry, "--line", line,
                          "--runout", cards[0], "--path", "0", "0", "0", "0"])
                self.assertEqual(json.loads(out.getvalue()), report)
                self.assertEqual(c.delete_practice(entry), {"deleted": True})

    @contextmanager
    def private_server(self, d, *, storage_key="e" * 64, refuse=False):
        users, state_key = d / "server.json", d / "state.key"
        users.write_text(json.dumps([dict(username="sdk", role="member",
                                          key_hash=hashlib.sha256(b"d"*64).hexdigest())]))
        state_key.write_text(storage_key)
        env = dict(os.environ, POKERLAB_ACCOUNTS=str(users), POKERLAB_STATE=str(d/"state"),
                   POKERLAB_STATE_KEY_FILE=str(state_key))
        env.pop("POKERLAB_CACHE", None)
        with subprocess.Popen([os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env) as proc:
            try:
                if refuse:
                    out, errors = proc.communicate(timeout=5)
                    self.assertNotEqual(proc.returncode, 0)
                    self.assertFalse(out)
                    self.assertNotIn(storage_key, errors)
                    yield None
                else:
                    yield proc.stdout.readline().split()[1]
            finally:
                proc.kill()
                proc.wait(timeout=5)

    def test_response_check_loopback(self):
        with tempfile.TemporaryDirectory() as folder, self.private_server(Path(folder)) as url:
            client = Client(url)
            client.login("sdk", "d" * 64)
            doc = json.loads(MULTIWAY.read_text(encoding="utf-8-sig"))
            q = prepare_replay(doc, 8, include_to=[55], seed=42, budget_ms=2000, max_samples=64,
                               response_check=True)["request"]
            limited = client.review(dict(q, max_samples=7))
            self.assertFalse(limited["review_ready"])
            self.assertNotIn("response_check", limited)
            result = client.review(q)
            self.assertTrue(result["review_ready"])
            self.assertNotIn("explanation", result)
            report = result["response_check"]
            self.assertEqual(report["method"], "paired_call_thresholds")
            self.assertEqual(report["samples"], result["samples"])
            self.assertEqual(report["seed"], result["seed"])
            self.assertEqual([p["rule"] for p in report["profiles"]], ["base", "price", "guarded"])
            for profile in report["profiles"]:
                for base, row in zip(result["actions"], profile["actions"], strict=True):
                    self.assertEqual((row["action"], row["to"]), (base["action"], base["to"]))
                    self.assertAlmostEqual(row["shift"], row["ev"] - base["ev"])
                    self.assertGreaterEqual(row["shift_se"], 0)
                    self.assertEqual(set(row["replies"]), {"none", "check", "fold", "call", "raise"})
                    self.assertTrue(all(type(n) is int and n >= 0 for n in row["replies"].values()))
                    self.assertEqual(sum(row["replies"].values()), report["samples"])
                    if profile["rule"] == "base":
                        self.assertEqual({k: row[k] for k in base}, base)
                        self.assertEqual((row["shift"], row["shift_se"]), (0, 0))

    def test_preflop_study_sdk_and_cli(self):
        with tempfile.TemporaryDirectory() as folder, self.private_server(Path(folder)) as url:
            client = Client(url)
            client.login("sdk", "d" * 64)
            account = Path(folder) / "sdk.json"
            account.write_text(json.dumps(dict(url=url, **client.account_ticket())))

            def cli(operation, config, *options):
                path = Path(folder) / "input.json"
                path.write_text(json.dumps(config))
                buf = StringIO()
                with redirect_stdout(buf):
                    main(["--account", str(account), operation, str(path), *options])
                return json.loads(buf.getvalue())

            q = dict(players=2, sb=1, bb=2, buy_in=30, hero="AsKd", table=True,
                     max_samples=32, history=[dict(action="raise_to", to=5)])
            question = cli("preflop-drill", q)
            self.assertEqual(set(question), {"hero", "position", "actors", "choices"})
            self.assertEqual(question, client.preflop_drill(q))
            self.assertEqual(question, client.preflop_drill(q, stress=True))
            drawn = {k: v for k, v in q.items() if k != "hero"}
            dealt = cli("preflop-drill", dict(drawn, deal_seed=44))
            self.assertEqual(dealt, client.preflop_drill(dict(drawn, deal_seed=44)))
            self.assertEqual(dealt, client.preflop_drill(dict(drawn, hero=dealt["hero"])))
            self.assertEqual(dealt["position"], question["position"])
            answer = dict(q, answer=dict(action="raise_to", to=30))
            result = cli("preflop-drill", answer)
            self.assertEqual(result["answer"], {"action": "all_in", "to": 0})
            self.assertEqual(result["position"], question["position"])
            self.assertEqual(result["book"], client.book({k: v for k, v in q.items() if k != "max_samples"}))
            self.assertTrue(result["evaluation"]["review_ready"])
            self.assertNotIn("jam_check", result)
            checked = cli("preflop-drill", answer, "--stress")
            self.assertEqual(checked["evaluation"]["actions"], result["evaluation"]["actions"])
            jam = checked["jam_check"]
            self.assertEqual((jam["training"], jam["train_samples"], jam["train_iterations"]),
                             ("full_hu_cfr_plus", 0, 1500))
            self.assertTrue(0 <= jam["base_all_fold_frequency"] <= 1)
            self.assertAlmostEqual(jam["se"], jam["difference_se"])
            self.assertLessEqual(jam["difference_loo"][0] - 1e-7, jam["ev"])
            self.assertGreaterEqual(jam["difference_loo"][1] + 1e-7, jam["ev"])
            self.assertEqual((jam["to"], jam["samples"], jam["responses"][0]["call_add"]), (30, 32, 25))
            multi = client.preflop_drill(dict(q, players=3, history=[dict(action="fold")],
                                             answer=dict(action="call")), stress=True)["jam_check"]
            self.assertEqual(len(multi["responses"]), 1)
            self.assertEqual((multi["training"], multi["train_iterations"]), ("sampled", 0))
            self.assertGreater(multi["train_samples"], 0)
            self.assertTrue(0 <= multi["base_all_fold_frequency"] <= 1)
            self.assertEqual(multi["samples"], 32)
            limited = client.preflop_drill(dict(answer, max_samples=7), stress=True)
            self.assertFalse(limited["evaluation"]["review_ready"])
            self.assertEqual(limited["evaluation"]["actions"], [])
            self.assertNotIn("jam_check", limited)
            # An all-in call is not an aggressive all-in option.
            capped = client.preflop_drill(
                dict(players=2, sb=1, bb=2, stacks=[60, 22], hero="Ks9s",
                     history=[dict(action="all_in")], answer=dict(action="call"),
                     max_samples=16, stress=True))
            self.assertTrue(capped["evaluation"]["review_ready"])
            self.assertNotIn("all_in", [x["action"] for x in capped["choices"]])
            self.assertNotIn("jam_check", capped)
            with self.assertRaises(ApiError) as failure:
                client.preflop_drill(dict(q, answer=dict(action="check")))
            self.assertEqual(failure.exception.status, 422)

            fixed = dict(players=2, sb=1, bb=2, buy_in=30, hero="AsKd", seed=77,
                         history=[dict(action="all_in")])
            exact = client.preflop_precision(fixed, training_seed=42)
            through_cli = cli("preflop-drill", dict(fixed, inspect=True, precision_samples=32768),
                              "--adaptive", "--training-seed", "42")
            for model in (exact, through_cli):
                self.assertEqual(set(model), {"hero", "position", "actors", "choices", "inspected", "precision"})
                self.assertEqual(model["precision"]["samples"], 32768)
                self.assertEqual(model["precision"]["training_seed"], 42)
                model["precision"].pop("elapsed_ms")
            self.assertEqual(exact, through_cli)

            robust = client.preflop_robust(fixed, training_seed=42)
            command = cli("preflop-drill", dict(fixed, inspect=True, robust=True),
                          "--adaptive", "--training-seed", "42")
            for model in (robust, command):
                self.assertEqual(set(model), {"hero", "position", "actors", "choices", "inspected", "robust"})
                self.assertEqual(model["choices"], exact["choices"])
                self.assertEqual(model["robust"]["method"], "preflop_minimax_regret")
                self.assertEqual(model["robust"]["profiles"][0]["selection_ev"],
                                 [a["ev"] for a in exact["precision"]["actions"]])
                model["robust"].pop("elapsed_ms")
            self.assertEqual(robust, command)

            known = json.loads((Path(__file__).parent / "examples/showdown.json").read_bytes())
            for name, expected in (("call-equity", -50/13), ("call-review", -12.916653)):
                req = json.loads((Path(__file__).parent / f"examples/{name}.json").read_bytes())
                result = client.call_equity(req)
                cmd_result = cli("call-equity", req)
                for row in (result, cmd_result):
                    self.assertGreaterEqual(row.pop("elapsed_ms"), 0)
                self.assertEqual(result, cmd_result)
                self.assertEqual(result["method"], "exact")
                self.assertAlmostEqual(result["call_ev"], expected, places=5)
                self.assertEqual(result["verdict"], "fold")
            showdown = client.showdown(known)
            self.assertEqual(showdown, cli("showdown", known))
            self.assertEqual(showdown["boards"], 820)
            self.assertEqual([p["gross"] for p in showdown["pots"]], [2003, 1500, 1000])
            self.assertEqual(len(showdown["next"]), 41)
            self.assertAlmostEqual(sum(s["net"] for s in showdown["seats"]), -10)
            self.assertAlmostEqual(sum(t["payouts"][3] for t in showdown["next"]) / 41,
                                   showdown["seats"][3]["payout"])
            jam = dict(sb=1, bb=2, ante=1, stacks=[20, 30], iterations=100)
            tables = cli("hu-jam", jam)
            self.assertNotIn("class", tables)
            hero = client.hu_jam(dict(jam, hero="AsKd"))
            self.assertEqual(hero.pop("class"), "AKo")
            self.assertEqual(tables, hero)
            with self.assertRaises(ApiError) as failure:
                client.hu_jam(dict(jam, buy_in=20))
            self.assertEqual(failure.exception.status, 422)

    def test_hybrid_encrypted_restart(self):
        self.assertIn("hybrid", BOT_KINDS)
        with tempfile.TemporaryDirectory() as temp:
            d = Path(temp)
            seat, cfg = d / "seat.json", d / "config.json"
            cfg.write_text(json.dumps(dict(name="Host", capacity=3, bots=1, sb=1, bb=2,
                                           min_buy_in=40, buy_in=200, max_buy_in=400)))
            account = d / "auth.json"
            with self.private_server(d) as url:
                login = Client(url)
                login.login("sdk", "d" * 64)
                account.write_text(json.dumps(dict(url=url, **login.account_ticket())))
                with redirect_stdout(StringIO()):
                    main(["--account", str(account), "--session", str(seat),
                          "create", str(cfg), "--bot-kind", "hybrid"])
                c = Client(**json.loads(seat.read_text()), **login.account_ticket())
                st = c.state()
                self.assertEqual(st["players"][1]["kind"], "hybrid")
                for kind, baseline in [("hybrid", "steady"), ("book", "hybrid")]:
                    match = c.study("match", dict(players=7, rounds=2, sb=1, bb=2,
                                                  buy_in=200, seed=42, kind=kind, baseline=baseline))
                    self.assertEqual(match["hands"], 14)
                extra = c.add_bot(st["seq"], "hybrid", buy_in=150)
                self.assertEqual(extra["players"][2]["kind"], "hybrid")
                self.assertEqual(extra["players"][2]["stack"], 150)
                reduced = c.command(extra["seq"], "remove_bot", seat=2)
                start = c.command(reduced["seq"], "start")
                pending = c.command(start["seq"], "call")
                ticket = c.ticket()
                self.assertEqual(pending["hand"]["actor"], 1)
            self.assertNotIn(b"hybrid", (d/"state"/(ticket["room"]+".rr1")).read_bytes())
            time.sleep(.45)
            with self.private_server(d) as url:
                c = Client(url, **ticket)
                c.login("sdk", "d" * 64)
                state = c.state()
                self.assertEqual(state["seq"], pending["seq"] + 1)
                self.assertEqual(state["hand"]["seats"][1]["kind"], "hybrid")
                self.assertEqual(state["hand"]["seats"][1]["cards"], [])
                self.assertEqual(state["hand"]["seats"][0]["cards"],
                                 pending["hand"]["seats"][0]["cards"])

    def test_reject_login_key_as_storage_key(self):
        with tempfile.TemporaryDirectory() as temp:
            for key in ("d"*64, "D"*64, "+1"*32):
                with self.subTest(case=key[0]), self.private_server(Path(temp), storage_key=key,
                                                                    refuse=True):
                    pass

    def test_logout_while_uploading(self):
        with tempfile.TemporaryDirectory() as temp, self.private_server(Path(temp)) as url:
            c = Client(url)
            c.login("sdk", "d"*64)
            c.create(name="Host", capacity=2, bots=0, sb=1, bb=2,
                     min_buy_in=40, buy_in=200, max_buy_in=400)
            initial = c.state()
            bodies = [("command", "application/json", json.dumps(
                dict(action="add_bot", kind="hybrid", seq=initial["seq"])).encode()),
                      ("jobs/checkpoint-info", "application/octet-stream", b"x")]
            with ExitStack() as stack:
                uploads = []
                for path, mime, data in bodies:
                    addr = url.split("//")[1]
                    sock = stack.enter_context(socket.create_connection(("127.0.0.1", int(addr.split(":")[1])), 4))
                    reader = stack.enter_context(sock.makefile("rb"))
                    request = (f"POST /api/{path} HTTP/1.1\r\nHost: {addr}\r\n"
                               f"X-Session: {c.account_ticket()['session']}\r\n"
                               f"X-Room: {c.room}\r\nX-Token: {c.ticket()['token']}\r\n"
                               f"Content-Type: {mime}\r\nContent-Length: {len(data)}\r\n"
                               "Expect: 100-continue\r\nConnection: close\r\n\r\n")
                    sock.sendall(request.encode())
                    self.assertEqual(reader.readline().split()[1], b"100")
                    self.assertEqual(reader.readline(), b"\r\n")
                    uploads.append((sock, reader, data))
                c.logout()
                for sock, reader, data in uploads:
                    sock.sendall(data)
                    self.assertEqual(reader.readline().split()[1], b"401")
            c.login("sdk", "d"*64)
            self.assertEqual(c.state(), initial)

    def test_account_cli_book_ws_and_checkpoint(self):
        with tempfile.TemporaryDirectory() as temp:
            d = Path(temp)
            account = d / "identity.json"
            key = d / "user.key"
            seat = d / "seat.json"
            users = d / "server.json"
            key.write_text("d" * 64)
            users.write_text(json.dumps([dict(username="sdk", role="member",
                                              key_hash=hashlib.sha256(key.read_bytes()).hexdigest())]))
            env = dict(os.environ, POKERLAB_ACCOUNTS=str(users))
            for name in ("POKERLAB_CACHE", "POKERLAB_STATE", "POKERLAB_STATE_KEY_FILE"):
                env.pop(name, None)
            process = subprocess.Popen(
                [os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"],
                stdout=subprocess.PIPE, text=True, env=env,
            )
            try:
                url = process.stdout.readline().split()[1]

                def cli(*args):
                    buf = StringIO()
                    with redirect_stdout(buf):
                        main(["--account", str(account), *map(str, args)])
                    self.assertNotIn(key.read_text(), buf.getvalue())
                    return json.loads(buf.getvalue())

                with patch.dict(os.environ, {"POKERLAB_KEY_FILE": str(key), "POKERLAB_KEY": ""}):
                    status = cli("--url", url, "login", "sdk")
                self.assertEqual(status["username"], "sdk")
                self.assertNotIn("session", status)
                self.assertEqual(cli("whoami"), status)
                self.assertNotIn(key.read_text(), account.read_text())
                config = d / "config.json"
                config.write_text(json.dumps(dict(name="SDK", capacity=2, bots=1, bot_kind="book",
                                                  sb=1, bb=2, min_buy_in=40, max_buy_in=400, buy_in=200)))
                cli("--session", seat, "create", config)
                saved = json.loads(account.read_text())
                self.assertNotIn(saved["session"], seat.read_text())
                c = Client(**json.loads(seat.read_text()), session=saved["session"])
                stream = c.snapshots()
                try:
                    state = next(stream)
                    start = c.command(state["seq"], "start")
                    self.assertEqual(next(stream)["seq"], start["seq"])
                finally:
                    stream.close()
                meta = cli("book-meta")
                spot = dict(players=2, sb=1, bb=2, buy_in=200, hero="AsAd")
                config.write_text(json.dumps(spot))
                self.assertIn("legal", cli("book", config))
                result = cli("--session", seat, "suggest", start["seq"], "suggestion",
                             "--budget-ms", 500, "--max-samples", 16, "--use-book")
                self.assertEqual(result["book_version"], meta["version"])
                fitted = cli("--session", seat, "suggest", start["seq"], "fitv2",
                             "--budget-ms", 1000, "--max-samples", 16, "--range-model", "conditioned_v2")
                self.assertEqual(fitted["range_model"], "conditioned_v2")
                estimated = cli("--session", seat, "suggest", start["seq"], "fitv3",
                                "--budget-ms", 1000, "--max-samples", 16, "--range-model", "conditioned_v3")
                self.assertEqual(estimated["range_model"], "conditioned_v3")
                line = dict(players=2, sb=1, bb=2, buy_in=200, board=["Js","8h","4c"],
                            history=[dict(action="raise_to",to=5),dict(action="call")])
                config.write_text(json.dumps(line))
                reaches = cli("book-ranges", config)
                self.assertEqual(reaches, c.book_ranges(line))
                self.assertEqual([len(reaches[k]) for k in ("oop", "ip")], [1151,1176])
                study = dict(board=["2c", "5d", "8s", "Jh", "Kc"], oop=["AsAd", "7h6h"],
                             ip=["QcQd"], pot=100, stack=160, bets=[50], raises=[100],
                             max_raises=1, iterations=100, save_checkpoint=True)
                config.write_text(json.dumps(study))
                self.assertEqual(cli("estimate", config), c.estimate(study))
                job = c.submit(study)
                self.assertEqual(c.wait(job, timeout=5)["status"], "done")
                checkpoint = d / "test.rrcp"
                self.assertEqual(cli("checkpoint", job, checkpoint)["bytes"], checkpoint.stat().st_size)
                self.assertEqual(cli("checkpoint-info", checkpoint)["iterations"], 100)
                view = c.view_job(job)
                self.assertEqual(c.view_checkpoint(checkpoint.read_bytes()), view)
                self.assertEqual(cli("view-job", job), view)
                self.assertEqual(cli("view-checkpoint", checkpoint), view)
                self.assertEqual(view["result"]["iterations"], 100)
                opened = cli("open-checkpoint", checkpoint)
                self.assertEqual(opened["opened_at"], 100)
                self.assertEqual(opened["request"], view["request"])
                state = c.wait(opened["id"], timeout=5)
                self.assertEqual(state["result"], view["result"])
                self.assertEqual(c.view_job(opened["id"]), view)
                self.assertEqual(c.checkpoint(opened["id"]), checkpoint.read_bytes())
                for bad in (["Ts", "Ts"], [1], "Ts", ["Tc", "Js", "Ad"], ["2c&arg"]):
                    with self.assertRaises(ValueError):
                        c.view_job(job, bad)
                resumed = cli("resume-checkpoint", checkpoint, 200)
                self.assertEqual(resumed["resumed_from"], 100)
                self.assertNotIn("backend", resumed["request"])
                self.assertEqual(c.wait(resumed["id"], timeout=5)["status"], "done")
                local = cli("--high-memory", "resume-job", opened["id"], 200)
                self.assertEqual(local["resumed_from"], 100)
                self.assertEqual(c.wait(local["id"], timeout=5)["result"],
                                 c.poll(resumed["id"])["result"])
                switched = cli("resume-checkpoint", checkpoint, 150, "--backend", "auto")
                self.assertEqual(switched["request"], dict(resumed["request"], iterations=150, backend="auto"))
                self.assertEqual(c.wait(switched["id"], timeout=5)["status"], "done")
                extended = cli("resume-job", switched["id"], 200, "--backend", "cpu")
                self.assertEqual(extended["resumed_from"], 150)
                self.assertEqual(extended["request"], dict(switched["request"], iterations=200, backend="cpu"))
                self.assertEqual(c.wait(extended["id"], timeout=5)["result"],
                                 c.poll(resumed["id"])["result"])
                self.assertFalse(cli("logout")["authenticated"])
                self.assertFalse(account.exists())
                self.assertFalse(c.whoami()["authenticated"])
                with self.assertRaises(ApiError):
                    c.state()
            finally:
                process.terminate()
                process.wait(timeout=10)
                process.stdout.close()

    def test_rust_equity_loopback(self):
        process = subprocess.Popen(
            [os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"],
            stdout=subprocess.PIPE, text=True,
        )
        try:
            url = process.stdout.readline().split()[1]
            self.assertTrue(url.startswith("http://127.0.0.1:"))
            b = Bridge(equity_policy(port=int(url.rsplit(":", 1)[1]), samples=1200))
            b.receive({"type": "table_joined", "table_id": "t1", "seat": 5})
            b.receive({"type": "hand_start", "hand_id": "h1"})
            b.receive({"type": "hole_cards", "cards": ["Ac", "Kc"]})
            move = b.receive(dict(TURN, community_cards=["Qc", "Jc", "Tc", "2d", "5s"]))
            self.assertEqual((move["action"], move["amount"]), ("raise", 40))
        finally:
            process.terminate()
            process.wait(timeout=10)
            process.stdout.close()

    def test_review_cli_loopback(self):
        process = subprocess.Popen(
            [os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"],
            stdout=subprocess.PIPE, text=True,
        )
        try:
            url = process.stdout.readline().split()[1]
            c = Client(url)
            c.create(name="SDK", capacity=2, bots=1, sb=2, bb=5,
                     min_buy_in=100, max_buy_in=600, buy_in=350)
            seq = c.command(c.state()["seq"], "start")["seq"]
            with tempfile.TemporaryDirectory() as d:
                seat = Path(d) / "seat.json"
                seat.write_text(json.dumps(dict(url=url, **c.ticket())))
                with redirect_stdout(StringIO()) as response:
                    main(["--session", str(seat), "command", str(seq), "raise_to", "--to", "37", "--review"])
            paused = json.loads(response.getvalue())
            self.assertTrue(paused["hand"]["review_paused"])
            self.assertEqual(paused["hand"]["seats"][0]["bet"], 37)
            self.assertEqual(c.state(), paused)
            resumed = c.command(paused["seq"], "resume_review")
            self.assertEqual(resumed["seq"], paused["seq"] + 1)
            self.assertFalse(resumed["hand"].get("review_paused"))
        finally:
            process.terminate()
            process.wait(timeout=10)
            process.stdout.close()

    def test_sweep_job_cli(self):
        cmd = [os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"]
        with subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True) as server:
            try:
                url = server.stdout.readline().split()[1]
                c = Client(url)
                config = dict(board=["As", "Kh", "3s", "7c"], pot=100, stack=135, bets=[50],
                              oop=["QcQh", "QcTc"], ip=["8d8c", "AhAc"], raises=[], max_raises=0,
                              iterations=10, save_checkpoint=True)
                job = c.submit(config)
                state = c.wait(job, timeout=30)
                self.assertTrue(state["checkpoint_ready"], state.get("error"))
                report = c.sweep_job(job, [0, 0, 0])
                nodes = report["result"]["nodes"]
                self.assertEqual(len(nodes), 47)
                self.assertTrue(all(n["actor"] == "ip" and n["board"][-1] != "Qc" for n in nodes))
                self.assertAlmostEqual(sum(n["weight"] for n in nodes), 1.)
                with redirect_stdout(StringIO()) as out:
                    main(["--url", url, "sweep-job", job, "--path", "0", "0", "0"])
                self.assertEqual(json.loads(out.getvalue()), report)
                with self.assertRaises(ApiError) as malformed:
                    c.sweep_job(job, [1, 0])
                self.assertEqual(malformed.exception.status, 422)
            finally:
                server.terminate()
                server.wait(timeout=10)

    def test_practice_pack_cli(self):
        server = subprocess.Popen([os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"],
                                  stdout=subprocess.PIPE, text=True)
        try:
            url = server.stdout.readline().split()[1]
            c = Client(url)
            self.assertFalse(c.practice_library()["enabled"])
            catalog = c.practice_pack()
            self.assertTrue(catalog["enabled"])
            self.assertEqual(len(catalog["entries"]), 120)
            self.assertEqual(len({r["entry"] for r in catalog["entries"]}), 120)
            self.assertEqual(len({frozenset(r["board"]) for r in catalog["entries"]}), 66)
            self.assertTrue(all(not r.get("street_bytes") for r in catalog["entries"]))
            paired = [r for r in catalog["entries"] if r["board"] == ["Ts", "9s", "8s"]]
            self.assertEqual({r["pot"] for r in paired}, {181, 280})
            self.assertEqual(len(paired), 2)
            for lesson in paired:
                actual = c.practice_pack_flop(lesson["entry"], lesson["line"])
                self.assertEqual(actual["request"]["pot"], lesson["pot"])
                self.assertEqual(actual["result"]["iterations"], lesson["iterations"])
                self.assertTrue(all(n["board"] == lesson["board"] for n in actual["result"]["nodes"]))
                with self.assertRaises(ApiError) as absent:
                    c.practice_pack_view(lesson["entry"], lesson["line"], ["Ac", "Kd"])
                self.assertEqual(absent.exception.status, 404)
                with self.assertRaises(ApiError) as absent:
                    c.practice_pack_sweep(lesson["entry"], lesson["line"], [0, 0])
                self.assertEqual(absent.exception.status, 404)
            with self.assertRaises(ApiError) as mismatch:
                c.practice_pack_flop(paired[0]["entry"], paired[1]["line"])
            self.assertEqual(mismatch.exception.status, 409)
            row = min(catalog["entries"], key=lambda r: r["bytes"])
            self.assertEqual(row["source"], "pack")
            doc = c.practice_pack_flop(row["entry"], row["line"])
            self.assertIs(doc["request"]["save_checkpoint"], False)
            self.assertEqual(doc["request"]["board"], row["board"])
            self.assertEqual(doc["result"]["export_runout"], [])
            self.assertEqual([s["id"] for s in row["spots"]], [n["id"] for n in doc["result"]["nodes"]])
            for args, expected in [(["practice-pack"], catalog),
                                   (["practice-pack-flop", row["entry"], "--line", row["line"]], doc)]:
                with redirect_stdout(StringIO()) as out:
                    main(["--url", url, *args])
                self.assertEqual(json.loads(out.getvalue()), expected)
            other = next(r for r in catalog["entries"] if r["entry"] != row["entry"])
            with self.assertRaises(ApiError) as failure:
                c.practice_pack_flop(row["entry"], other["line"])
            self.assertEqual(failure.exception.status, 409)
        finally:
            server.terminate()
            server.wait(timeout=10)
            server.stdout.close()

    @unittest.skipUnless(os.environ.get("POKERLAB_STREET_PACK"), "Set POKERLAB_STREET_PACK for mounted views")
    def test_practice_pack_street_cli(self):
        archive = Path(os.environ["POKERLAB_STREET_PACK"]).resolve(strict=True)
        command = [os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0", "--street-pack", str(archive)]
        with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as server:
            try:
                url = server.stdout.readline().split()[1]
                c = Client(url)
                self.assertFalse(c.practice_library()["enabled"])
                available = [r for r in c.practice_pack()["entries"] if r.get("street_bytes", 0) > 0]
                self.assertTrue(available)
                item = min(available, key=lambda r: r["bytes"])
                self.assertIs(type(item["street_bytes"]), int)
                entry, line = item["entry"], item["line"]
                path = [x for x in ("Ac", "Kd", "7s", "3h", "9c") if x not in item["board"]][:2]
                flop = c.practice_pack_flop(entry, line)
                for runout in (path[:1], path):
                    doc = c.practice_pack_view(entry, line, runout)
                    self.assertEqual(doc["request"], dict(flop["request"], export_runout=runout))
                    self.assertIs(doc["request"]["save_checkpoint"], False)
                    self.assertEqual(doc["result"]["export_runout"], runout)
                    self.assertEqual(doc["result"]["iterations"], item["iterations"])
                    self.assertEqual(doc["result"]["nodes"][0]["combos"], flop["result"]["nodes"][0]["combos"])
                    self.assertTrue(any(n["board"] == item["board"] + runout for n in doc["result"]["nodes"]))
                    self.assertTrue(0 < doc["io"]["read_bytes"] < doc["io"]["archive_bytes"])
                    with redirect_stdout(StringIO()) as out:
                        main(["--url", url, "practice-pack-view", entry, "--line", line, "--runout", *runout])
                    self.assertEqual(json.loads(out.getvalue()), doc)
                report = c.practice_pack_sweep(entry, line, [0, 0, 0])
                self.assertEqual(report["result"]["export_runout"], [])
                self.assertTrue(0 < report["io"]["read_bytes"] <= report["io"]["archive_bytes"])
                self.assertEqual(len(report["result"]["nodes"]), 49)
                self.assertAlmostEqual(sum(n["weight"] for n in report["result"]["nodes"]), 1.)
                with redirect_stdout(StringIO()) as out:
                    main(["--url", url, "practice-pack-sweep", entry, "--line", line, "--path", "0", "0", "0"])
                self.assertEqual(json.loads(out.getvalue()), report)
            finally:
                server.terminate()
                server.wait(timeout=10)

    def test_range_equity_cli(self):
        server = subprocess.Popen([os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"],
                                  stdout=subprocess.PIPE, text=True)
        try:
            url = server.stdout.readline().split()[1]
            example = Path(__file__).with_name("examples") / "range-equity.json"
            q = json.loads(example.read_text(encoding="utf-8"))
            result = Client(url).range_equity(q)
            self.assertEqual(result["pairs"], 5)
            self.assertEqual(result["runouts"], 990)
            self.assertAlmostEqual(result["ip"]["equity"] + result["oop"]["equity"], 1)
            self.assertAlmostEqual(sum(r["probability"]*r["oop"] for r in result["next"]),
                                   result["oop"]["equity"])
            with redirect_stdout(StringIO()) as out:
                main(["--url", url, "range-equity", str(example)])
            self.assertEqual(result, json.loads(out.getvalue()))
            with self.assertRaises(ApiError):
                Client(url).range_equity(dict(q, oop=["JsJc"]))
        finally:
            server.terminate()
            server.wait(timeout=10)
            server.stdout.close()

    def test_decision_studies_cli_after_check(self):
        # Only the IP seat's actual cards enter the job. Generate a legal
        # opposing range using the public board and that player's cards.
        server = subprocess.Popen([os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"],
                                  stdout=subprocess.PIPE, text=True)
        try:
            url = server.stdout.readline().split()[1]
            players = [Client(url), Client(url)]
            room = players[0].create(name="A", capacity=2, bots=0, sb=2, bb=5, min_buy_in=30,
                                     max_buy_in=800, buy_in=500)
            players[1].join(room, "B", 480)
            state = players[0].command(players[0].state()["seq"], "start")
            while state["hand"]["street"] != "river":
                player = players[state["hand"]["actor"]]
                legal = player.state()["hand"]["legal"]
                state = player.command(state["seq"], "check" if legal["check"] else "call")
            hand = state["hand"]
            oop = hand["actor"]
            hero = players[1 - oop]
            cards = hero.state()["hand"]["seats"][1 - oop]["cards"]
            free = [r+s for r in "AKQJT98765432" for s in "cdhs" if r+s not in cards+hand["board"]]
            job = hero.submit(dict(oop=["".join(free[:2])], ip=["".join(cards)], pot=hand["pot"],
                                   board=hand["board"], stack=475, min_bet=5, iterations=20,
                                   bets=[100], algorithm="dcfr"))
            self.assertEqual(hero.wait(job)["status"], "done")
            seq = players[oop].command(state["seq"], "check")["seq"]
            with tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "seat.json"
                path.write_text(json.dumps(dict(url=url, **hero.ticket())), encoding="utf-8")

                def cli(command, *options):
                    out = StringIO()
                    with redirect_stdout(out):
                        main(["--session", str(path), command, str(seq), *options])
                    return json.loads(out.getvalue())

                found = cli("decision-studies", job)
                self.assertEqual(found, hero.decision_studies(seq, [job]))
                node, = found["studies"]
                self.assertEqual(node["actor"], "ip")
                self.assertGreater(node["node"], 0)
                result = cli("suggest", "sdkjob", "--job", job, "--budget-ms", "1000")
                self.assertEqual(result["study"]["node"], node["node"])
                self.assertEqual(hero.state()["seq"], seq)
        finally:
            server.terminate()
            server.wait(timeout=10)
            server.stdout.close()

    def test_suggest_and_apply(self):
        process = subprocess.Popen(
            [os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"],
            stdout=subprocess.PIPE, text=True,
        )
        try:
            url = process.stdout.readline().split()[1]
            c = Client(url)
            rule = dict(sb=2, bb=5, min_buy_in=100, max_buy_in=600, buy_in=350)
            self.assertEqual(c.check_buy_in(**rule)["depth_bb"], 70)
            c.create(name="SDK", capacity=2, bots=1, **rule)
            seq = c.command(c.state()["seq"], "start")["seq"]
            self.assertEqual(c.decision_studies(seq), {"seq": seq, "studies": []})
            for invalid in (JOB, [JOB]*33, ["unknown"]):
                with self.assertRaises(ValueError):
                    c.decision_studies(seq, invalid)
            suggestion=c.suggest(seq, "sdk", max_samples=16, budget_ms=1000, include_to=37)
            row, = [r for r in suggestion["actions"] if r["to"] == 37]
            self.assertEqual(row["visits"], 16)
            self.assertGreaterEqual(row["se"], 0)
            self.assertEqual(suggestion["seq"], seq)
            self.assertEqual(c.state()["seq"], seq)
            self.assertEqual(c.apply_suggestion(seq,"sdk")["seq"], seq+1)
            with self.assertRaises(ApiError):
                c.apply_suggestion(seq,"sdk")
        finally:
            process.terminate()
            process.wait(timeout=10)
            process.stdout.close()

    def test_loopback(self):
        process = subprocess.Popen(
            [os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"],
            stdout=subprocess.PIPE, text=True,
        )
        try:
            url = process.stdout.readline().split()[1]
            self.assertTrue(url.startswith("http://127.0.0.1:"))
            host, guest = Client(url), Client(url)
            room = host.create(name="A", capacity=2, bots=0, sb=1, bb=2,
                               min_buy_in=40, max_buy_in=400, buy_in=100)
            guest.join(room, "B", 100)
            stream = guest.snapshots()
            try:
                state = next(stream)
                mine = host.command(state["seq"], "start")
                theirs = next(stream)
                self.assertEqual(theirs["seq"], mine["seq"])
                self.assertEqual(theirs["hand"]["seats"][0]["cards"], [])
                self.assertEqual(len(mine["hand"]["seats"][0]["cards"]), 2)
                with self.assertRaises(ApiError):
                    host.command(state["seq"], "fold")
                host.command(mine["seq"], "fold")
                self.assertTrue(next(stream)["replay"])
            finally:
                stream.close()
            board = ["2c", "5d", "8s", "Jh", "Kc"]
            study = dict(board=board, oop=["AsAd", "7h6h"], ip=["QcQd"],
                         pot=100, stack=160, bets=[50, 100], raises=[100],
                         max_raises=1, iterations=100)
            job = host.submit(study)
            self.assertEqual(host.wait(job, timeout=5)["status"], "done")
            self.assertEqual(host.node(job, 0)["board"], board)
            self.assertEqual(host.query(job, 0, "AsAd", board)["row"]["combo"], "AsAd")
            self.assertIn(host.cancel(host.submit(study))["status"], ("cancelled", "done"))
        finally:
            process.terminate()
            process.wait(timeout=10)
            process.stdout.close()


class LeagueTest(unittest.TestCase):
    def test_equity_minimal_payload_and_fallback(self):
        for port in (0, -1, 65536, "127.0.0.1", True):
            with self.assertRaises(ValueError):
                equity_policy(port=port)
        for samples in (1, 150001, 3.1):
            with self.assertRaises(ValueError):
                equity_policy(samples=samples)
        with patch.object(Client, "study") as estimate:
            b = self.start(policy=equity_policy(samples=500))
            b.receive({"type": "table_state", "seats": [
                {"seat": 2, "folded": True}, {"seat": 3, "in_hand": False}]})
            players = TURN["players"] + [{"seat": 2, "stack": 100, "cards": ["Td", "Ts"]},
                                         {"seat": 3, "stack": 90}, {"seat": 4, "stack": 0}]
            estimate.return_value = {"equity": 0.40, "se": 0.01}
            self.assertEqual(b.receive(dict(TURN, players=players))["action"], "call")
            estimate.assert_called_once_with("equity", {
                "hero": "AcKh", "board": [], "players": 3, "samples": 500, "seed": 42})
            estimate.return_value = {"equity": 0.26, "se": 0.02}
            self.assertEqual(self.start(policy=equity_policy()).receive(TURN)["action"], "fold")
            estimate.side_effect = TimeoutError()
            choice = self.start(policy=equity_policy()).receive(
                dict(TURN, valid_actions=[{"action": "check"}]))
            self.assertEqual(choice["action"], "check")

    def test_real_loopback_reconnect_deadlines_and_rejections(self):
        # A synthetic seat already exists. Never enter matchmaking or use a real credential.
        now = [100.0]
        bridge = Bridge(lambda _: {"action": "raise_to", "to": 40}, clock=lambda: now[0])
        bridge.receive({"type": "table_joined", "table_id": "t1", "seat": 5})
        bridge.receive({"type": "hand_start", "hand_id": "h1"})
        bridge.receive({"type": "hole_cards", "cards": ["Ac", "Kh"]})
        received, failures = [], []

        def session(ws):
            def send(event):
                ws.send(json.dumps(event))

            def read():
                msg = json.loads(ws.recv(timeout=2))
                received.append(msg)
                return msg

            def recover(token, seq, minimum=40, replay=()):
                actions = [{"action": "raise", "min": minimum, "max": 200}]
                snap = SYNC["snapshot"]
                hero = dict(snap["hero"], turn_token=token, valid_actions=actions)
                send(dict(SYNC, to_table_seq=seq, snapshot=dict(snap, hero=hero),
                          replayed_events=list(replay)))

            def reject(code):
                send({"type": "action_rejected", "code": code})
                self.assertEqual(read()["type"], "resync_request")

            try:
                self.assertNotIn("Authorization", ws.request.headers)
                if not received:
                    send(TURN)
                    self.assertEqual(read()["amount"], 40)
                    ws.close(1013, "fixture disconnect")
                    return
                send({"type": "connected"})
                self.assertEqual(read(), {"type": "resync_request", "table_id": "t1",
                                          "last_table_seq": 19})
                recover("secret", 22)
                retry = read()
                self.assertEqual(retry, received[0])
                send({"type": "connected"})
                self.assertEqual(read()["type"], "resync_request")
                send({"type": "action_ack", "client_action_id": retry["client_action_id"],
                      "table_seq": 22, "hand_id": "h1"})
                recover("secret", 23)  # ACK during sync cannot be lost
                send(dict(TURN, table_seq=24, turn_token="expired", ts="1970-01-01T00:00:01Z"))
                send(dict(TURN, table_seq=25, turn_token="next"))
                self.assertEqual(read()["turn_token"], "next")
                reject("stale_turn_token")
                recover("next", 26)  # rejected action cannot be reused
                send(dict(TURN, table_seq=27, turn_token="final"))
                self.assertEqual(read()["turn_token"], "final")
                send({"type": "connected"})
                self.assertEqual(read()["type"], "resync_request")
                recover("final", 28, minimum=80)  # old raise out of bounds
                send(dict(TURN, table_seq=29, turn_token="valid"))
                valid = read()
                self.assertEqual(valid["turn_token"], "valid")
                send({"type": "connected"})
                self.assertEqual(read()["type"], "resync_request")
                recover("valid", 30, replay=[{"type": "action_ack", "hand_id": "h1",
                                             "client_action_id": valid["client_action_id"]}])
                send(dict(TURN, table_seq=31, turn_token="after-replay"))
                self.assertEqual(read()["turn_token"], "after-replay")
                send({"type": "table_closed"})
            except Exception as exc:
                failures.append(exc)
                ws.close(1000)

        with serve(session, "127.0.0.1", 0) as fixture:
            worker = Thread(target=fixture.serve_forever, daemon=True)
            worker.start()
            port = fixture.socket.getsockname()[1]
            def open_local():
                if failures:
                    raise failures[0]
                return connect(f"ws://127.0.0.1:{port}/ws", proxy=None, open_timeout=2)
            _transport(bridge, open_local, retry_delay=0.01)
        worker.join(2)
        self.assertEqual(failures, [])
        self.assertTrue(bridge.stopped)
        self.assertFalse(any(msg["type"] == "join_lobby" for msg in received))

    def start(self, **kwargs):
        b = Bridge(**kwargs)
        self.assertEqual(b.receive({"type": "connected"}), {"type": "join_lobby", "buy_in": 2000})
        b.receive({"type": "table_joined", "table_id": "t1", "seat": 5})
        b.receive({"type": "hand_start", "hand_id": "h1", "dealer_seat": 1, "table_seq": 4})
        b.receive({"type": "hole_cards", "cards": ["Ac", "Kh"], "table_seq": 6})
        return b

    def test_sparse_seats_forward_jumps_and_retries(self):
        views = []
        b = self.start(policy=lambda x: views.append(x) or {"action": "raise_to", "to": 60})
        msg = b.receive(TURN)
        self.assertEqual(msg["action"], "raise")
        self.assertEqual(msg["amount"], 60)
        self.assertEqual(msg["turn_token"], "secret")
        self.assertEqual(msg["hand_id"], "h1")
        self.assertEqual(views[0]["actor"], 1)
        self.assertEqual(views[0]["seats"][1]["cards"], ["Ac", "Kh"])
        self.assertNotRegex(json.dumps(views), "secret|token|redacted|never|slug")
        self.assertIsNone(b.receive(TURN))
        self.assertIsNone(b.receive(dict(TURN, table_seq=15)))
        self.assertEqual(b.receive({"type": "connected"}),
                         {"type": "resync_request", "table_id": "t1", "last_table_seq": 19})
        self.assertIsNone(b.receive(dict(TURN, table_seq=21)))
        self.assertEqual(b.receive(SYNC), msg)
        self.assertEqual(len(views), 1)
        b.receive({"type": "action_ack", "client_action_id": msg["client_action_id"]})
        b.receive({"type": "connected"})
        self.assertIsNone(b.receive(SYNC))

    def test_ack_before_during_and_after_resync(self):
        for when in ("before", "during", "replayed", "duplicate", "rejected"):
            with self.subTest(when=when):
                b = self.start()
                move = b.receive(TURN)
                receipt = dict(type="action_ack", table_id="t1", hand_id="h1",
                               table_seq=19, client_action_id=move["client_action_id"])
                if when == "before":
                    self.assertIsNone(b.receive(receipt))
                b.receive({"type": "connected"})
                if when == "during":
                    self.assertIsNone(b.receive(dict(receipt, table_seq=18)))
                replay = []
                if when == "duplicate":
                    self.assertEqual(b.receive(SYNC), move)
                    self.assertIsNone(b.receive(dict(SYNC, replayed_events=[receipt])))
                    b.receive({"type": "connected"})
                elif when in ("replayed", "rejected"):
                    if when == "rejected":
                        receipt.update(type="action_rejected", code="stale_turn_token")
                    replay = [receipt]
                self.assertIsNone(b.receive(dict(SYNC, replayed_events=replay)))
                self.assertFalse(b.syncing)
                self.assertIsNone(b.pending)
                self.assertEqual(b.seq, 22)
                if when != "rejected":
                    self.assertIsNone(b.receive(receipt))
                b.receive({"type": "connected"})
                self.assertIsNone(b.receive(SYNC))

    def test_receipts_only_match_current_action(self):
        b = self.start()
        move = b.receive(TURN)
        ack = dict(type="action_ack", client_action_id=move["client_action_id"])
        unrelated = [dict(ack, table_id="other"), dict(ack, hand_id="old"),
                     dict(ack, client_action_id="unknown"), dict(ack, turn_token="other"),
                     {"type": "action_ack"}]
        for event in unrelated:
            self.assertIsNone(b.receive(event))
        b.receive({"type": "connected"})
        self.assertEqual(b.receive(dict(SYNC, replayed_events=unrelated)), move)
        self.assertEqual(b.acknowledged, set())
        self.assertIsNone(b.receive(ack))
        b.receive({"type": "hand_start", "hand_id": "h1", "table_seq": 23})
        b.receive({"type": "connected"})
        self.assertIsNone(b.receive(dict(SYNC, to_table_seq=24)))
        b.receive({"type": "hand_start", "hand_id": "h2", "table_seq": 25})
        self.assertFalse(b.acted or b.acknowledged or b.expiries)

    def test_expiry_survives_clock_rollback_and_policy_delays(self):
        for mode in ("wall", "elapsed", "policy"):
            with self.subTest(mode=mode):
                now, tick = [100.0], [200.0]
                choices = []
                def choose(view):
                    choices.append(view)
                    if mode == "policy":
                        tick[0] += 44
                        now[0] -= 10
                    return {"action": "fold"}
                b = self.start(clock=lambda: now[0], monotonic=lambda: tick[0], policy=choose)
                self.assertEqual(b.receive(TURN) is None, mode == "policy")
                if mode == "wall":
                    now[0] += 44
                if mode == "elapsed":
                    tick[0] += 44
                    now[0] -= 10
                b.receive({"type": "connected"})
                self.assertIsNone(b.receive(SYNC))
                now[0] = 90
                b.receive({"type": "connected"})
                self.assertIsNone(b.receive(SYNC))
                self.assertEqual(len(choices), 1)

    def test_earliest_valid_deadline_wins(self):
        now, tick = [100.0], [200.0]
        b = self.start(clock=lambda: now[0], monotonic=lambda: tick[0])
        move = b.receive(TURN)
        # Original issue at t=70, discovered in an earlier turn during sync.
        b.receive({"type": "connected"})
        replay = dict(TURN, ts="1970-01-01T00:01:10Z")
        self.assertEqual(b.receive(dict(SYNC, replayed_events=[replay])), move)
        b.receive({"type": "connected"})
        tick[0] += 13
        now[0] -= 20
        self.assertEqual(b.receive(SYNC), move)
        tick[0] += 1
        b.receive({"type": "connected"})
        self.assertIsNone(b.receive(SYNC))
        b = self.start(clock=lambda: 100.0, monotonic=lambda: 200.0)
        b.receive(TURN)
        self.assertIsNone(b.receive(dict(TURN, ts="1970-01-01T00:00:56Z")))
        b.receive({"type": "connected"})
        self.assertIsNone(b.receive(SYNC))

    def test_history_can_shorten_time_but_never_grant_authority(self):
        # The same live snapshot may be the first observation of the hand,
        # or it may be replayed later with an earlier original turn time.
        past = dict(TURN, ts="1970-01-01T00:00:56Z")
        for duplicate in (False, True):
            with self.subTest(duplicate=duplicate):
                b = Bridge(clock=lambda: 100.0, monotonic=lambda: 200.0)
                b.receive({"type": "table_joined", "table_id": "t1", "seat": 5})
                if duplicate:
                    self.assertEqual(b.receive(SYNC)["action"], "fold")
                self.assertIsNone(b.receive(dict(SYNC, replayed_events=[past])))
                b.receive({"type": "connected"})
                self.assertIsNone(b.receive(SYNC))
        b = self.start(policy=lambda _: self.fail("No current turn authority"))
        self.assertIsNone(b.receive(dict(SYNC, snapshot=dict(SYNC["snapshot"], actor_seat=1))))

    def test_authority_expiry_and_hand_reset(self):
        now = [100]
        b = self.start(clock=lambda: now[0])
        self.assertIsNone(b.receive(dict(SYNC["snapshot"], type="table_state")))
        self.assertNotIn("amount", b.receive(TURN))
        now[0] += 46
        b.receive({"type": "connected"})
        self.assertIsNone(b.receive(SYNC))
        b.receive({"type": "hand_result", "hand_id": "h1"})
        self.assertFalse(b.holes)
        b = self.start(clock=lambda: now[0])
        self.assertIsNone(b.receive(dict(TURN, ts="1970-01-01T00:00:01Z")))
        b = self.start()
        self.assertEqual(b.receive({"type": "action_rejected", "code": "stale_turn_token"})["type"],
                         "resync_request")
        self.assertEqual(b.receive(SYNC)["action"], "fold")
        self.assertIsNone(b.receive({"type": "busted"}))
        self.assertTrue(b.stopped)

    def test_block_invalid_actions_and_no_implicit_connect(self):
        with patch("pokerlab.openpoker.connect") as connect:
            with self.assertRaises(ValueError):
                public_league()
            connect.assert_not_called()
        b = self.start(policy=lambda _: {"action": "raise_to", "to": 2})
        with self.assertRaises(ValueError):
            b.receive(TURN)
        b = self.start()
        self.assertIsNone(b.receive(dict(SYNC, role="spectator")))
        b = self.start()
        self.assertIsNone(b.receive(dict(SYNC, snapshot=dict(SYNC["snapshot"], actor_seat=1))))


PHH = """variant = "NT"
antes = [0, 0]
blinds_or_straddles = [1, 2]
min_bet = 2
starting_stacks = [100, 100]
finishing_stacks = [98, 102]
actions = ["d dh p1 AhAd", "d dh p2 KcKd", "p2 cc", "p1 cc",
           "d db 2c5d7h", "p1 cc", "p2 cc", "d db Ts", "p1 cc", "p2 cc",
           "d db Kh", "p1 cc", "p2 cc", "p1 sm AhAd", "p2 sm KcKd"]
"""
STARS = """PokerStars Hand #234: Hold'em No Limit ($0.50/$1.00 USD) - 2026
Table 'Sample' 6-max Seat #5 is the button
Seat 1: Ann ($100 in chips)
Seat 5: Ben ($100 in chips)
Ben: posts small blind $0.50
Ann: posts big blind $1
*** HOLE CARDS ***
Dealt to Ben [As Td]
Ben: raises $2 to $3
Ann: folds
Uncalled bet ($2) returned to Ben
Ben collected $2 from pot
*** SUMMARY ***
Total pot $2 | Rake $0
"""


class ImportTest(unittest.TestCase):
    def test_heads_up_phh_and_no_future_information(self):
        result = from_phh(PHH, hero=1)
        opening = result["replay"][0]
        self.assertEqual([s["bet"] for s in opening["seats"]], [2, 1])
        self.assertEqual(opening["actor"], 1)
        self.assertEqual(opening["board"], [])
        self.assertEqual(opening["seats"][1]["cards"], ["Kc", "Kd"])
        self.assertEqual(opening["seats"][0]["cards"], [])
        self.assertEqual(result["hand"]["payouts"], [0, 4])
        self.assertEqual(result["hand"]["seats"][0]["cards"], ["Ah", "Ad"])
        with self.assertRaises(ValueError):
            from_phh(PHH.replace("[98, 102]", "[100, 104]"))
        with self.assertRaises(ValueError):
            from_phh(PHH.replace("Kh", "Kc"))

    def test_stars_exact_cents_payout_and_anonymity(self):
        result = from_stars(STARS)
        self.assertEqual(result["me"], 1)
        self.assertEqual(result["hand"]["pot"], 200)
        self.assertEqual([s["stack"] for s in result["hand"]["seats"]], [9900, 10100])
        self.assertNotIn("Ben", json.dumps(result))
        for invalid in (STARS.split("*** SUMMARY")[0], STARS.replace("Rake $0", "Rake $1")):
            with self.assertRaises(ValueError):
                from_stars(invalid)


if __name__ == "__main__":
    unittest.main()
