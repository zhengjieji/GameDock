"""Console commands. Use python -m pokerlab --help."""
import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import sys

from websockets.exceptions import WebSocketException

from . import BOT_KINDS, Client, prepare_replay
from .client import _BACKENDS, _KEEP_BACKEND
from .replay import _NO_TRAINING_SEED
from .history import from_phh, from_stars
from .openpoker import cautious, equity_policy, public_league


def output(value):
    print(json.dumps(value, ensure_ascii=True), flush=True)


def secret(name):
    path = os.environ.get(name + "_FILE")
    value = os.environ.get(name)
    if bool(path) == bool(value):
        raise ValueError(f"Set exactly one of {name}_FILE or {name}")
    if path:
        return Path(path).read_text(encoding="utf-8-sig").rstrip("\r\n")
    return value


@contextmanager
def create_private(path):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            yield f
    except BaseException:
        path.unlink(missing_ok=True)
        raise


def main(argv=None):
    root = argparse.ArgumentParser(prog="pokerlab-client")
    training_help = "Override the training seed only (0..2^53-1, requires adaptive mode)"
    root.add_argument("--workstation", action="store_true",
                      help="Allow workstation checkpoint transfers up to 3456 MiB with 120s timeout")
    root.add_argument("--high-memory", action="store_true",
                      help="Allow high-memory transfers up to 10 GiB with 420s timeout")
    root.add_argument("--url", help="HTTP(S) origin, default http://127.0.0.1:8787")
    root.add_argument("--session", type=Path, help="Private local seat file")
    root.add_argument("--account", type=Path, help="Private account session file, separate from the seat")
    root.add_argument("--gateway", action="store_true",
                      help="Use HTTPS gateway credentials from the environment with an explicit --url")
    sub = root.add_subparsers(dest="op", required=True)
    p = sub.add_parser("login", help="Read POKERLAB_KEY_FILE or POKERLAB_KEY")
    p.add_argument("username")
    for op in ("whoami", "logout", "book-meta", "preflop-library", "practice-library"):
        sub.add_parser(op)
    sub.add_parser("practice-pack", help="List read-only exercises and available street archives")
    for op, help_text in (("practice-pack-flop", "Read a built-in flop without a local library"),
                          ("practice-pack-view", "Read a turn or river for a row with positive street_bytes")):
        p = sub.add_parser(op, help=help_text)
        p.add_argument("entry", help="Entry ID from practice-pack")
        p.add_argument("--line", required=True, help="Matching b2- line from the same practice-pack row")
        if op == "practice-pack-view":
            p.add_argument("--runout", required=True, nargs="+", help="Turn and optional river, e.g. Ac Kd")
    p = sub.add_parser("save-practice", help="Save a completed full-range flop job, replacing the same line")
    p.add_argument("job")
    p.add_argument("line", help="Canonical b2- practice line including the book version")
    p = sub.add_parser("index-practice", help="Add a missing index to an older practice entry")
    p.add_argument("job", help="Completed open-practice or open-checkpoint job for this exact archive")
    p.add_argument("entry")
    p.add_argument("line", help="Canonical b2- line from practice-library")
    for op, help_text in (("open-practice", "Open the full checkpoint without further iterations"),
                          ("practice-flop", "Read only the saved flop response"),
                          ("practice-view", "Read an indexed turn or river without starting a job")):
        p = sub.add_parser(op, help=help_text)
        p.add_argument("entry")
        source = p.add_mutually_exclusive_group(required=True)
        source.add_argument("config", nargs="?", type=Path, help="Original job request JSON")
        source.add_argument("--line", help="Canonical b2- line from practice-library")
        if op == "open-practice":
            p.add_argument("--runout", nargs="*", help="Override export_runout with zero to two cards")
        elif op == "practice-view":
            p.add_argument("--runout", nargs="+", help="One or two public cards, e.g. 2s Th")
    p = sub.add_parser("delete-practice", help="Permanently remove one practice library entry")
    p.add_argument("entry")
    for op in ("create", "submit", "estimate", "study", "river", "book", "book-ranges",
               "preflop-drill", "hu-jam", "showdown", "call-equity", "range-equity", "review"):
        p = sub.add_parser(op)
        if op == "study":
            p.add_argument("kind")
        if op == "review":
            p.add_argument("--response-check", action=argparse.BooleanOptionalAction,
                           help="Compare postflop call thresholds on paired deals (overrides the JSON flag)")
        if op in ("preflop-drill", "review"):
            p.add_argument("--adaptive", action=argparse.BooleanOptionalAction,
                           help="Train and evaluate all preflop options (overrides the JSON flag)")
            p.add_argument("--training-seed", type=int, default=_NO_TRAINING_SEED, help=training_help)
            p.add_argument("--branch-check", action=argparse.BooleanOptionalAction,
                           help="Compare six profiles at a multiway preflop shove decision. "
                                "Enabling fills missing robust, adaptive and drill inspect flags.")
            p.add_argument("--stress", action=argparse.BooleanOptionalAction,
                           help="Check shove EV with separate evaluation after heads-up CFR+ "
                                "or multiway sampled training (overrides the JSON flag)")
        if op == "create":
            p.add_argument("--bot-kind", choices=BOT_KINDS,
                           help="Override bot_kind for the AI seats in this configuration")
        p.add_argument("config", type=Path, help="Input JSON document")
    p = sub.add_parser("review-replay", help="Compare your decision in a completed PokerLab replay")
    p.add_argument("file", type=Path, help="Local PokerLab replay JSON")
    p.add_argument("--frame", type=int, required=True, help="One-based decision frame in the replay player")
    p.add_argument("--to", type=int, action="append", default=[],
                   help="Additional legal street total, repeatable. The original wager is included automatically.")
    p.add_argument("--explain", action="store_true",
                   help="Include modelled opponent ranges and simulated responses for each action")
    p.add_argument("--response-check", action="store_true",
                   help="Compare three opponent call thresholds on the same postflop deals")
    p.add_argument("--optimize-sizes", action="store_true",
                   help="Search legal wager totals and compare them on independent samples (needs at least 128)")
    p.add_argument("--adaptive", action="store_true",
                   help="Train and evaluate all options at a preflop decision")
    p.add_argument("--training-seed", type=int, default=_NO_TRAINING_SEED, help=training_help)
    p.add_argument("--stress", action="store_true",
                   help="Separately check shove EV at an eligible preflop decision")
    p.add_argument("--seed", type=int)
    p.add_argument("--max-samples", type=int)
    p.add_argument("--budget-ms", type=int)
    p = sub.add_parser("join")
    p.add_argument("room")
    p.add_argument("name")
    p.add_argument("buy_in", type=int)
    for op in ("state", "watch", "play"):
        sub.add_parser(op)
    p = sub.add_parser("decision-studies")
    p.add_argument("seq", type=int)
    p.add_argument("jobs", nargs="*", help="Known local job ids for an anonymous session")
    for op in ("suggest", "apply"):
        p = sub.add_parser(op)
        p.add_argument("seq", type=int)
        p.add_argument("decision_id")
        if op == "suggest":
            p.add_argument("--budget-ms", type=int, default=100)
            p.add_argument("--max-samples", type=int, default=1000)
            p.add_argument("--conditioned", action="store_true",
                           help="Infer ranges from this hand's public actions (experimental)")
            p.add_argument("--range-model", choices=("legacy_v1", "conditioned_v1", "conditioned_v2", "conditioned_v3"))
            p.add_argument("--include-to", type=int,
                           help="Compare a legal bet or raise to this street total")
            source = p.add_mutually_exclusive_group()
            source.add_argument("--job")
            source.add_argument("--use-book", action="store_true")
    p = sub.add_parser("command", epilog=(
        "Cash host between hands: replace_bots --buy-in CHIPS replaces all zero-stack AI "
        "seats in place. Use --seat INDEX for just one. Save the last hand first, "
        "as success clears the room replay."))
    p.add_argument("seq", type=int)
    p.add_argument("action")
    p.add_argument("--review", action="store_true", default=None,
                   help="Solo only. Pause after a move until command SEQ resume_review")
    p.add_argument("--to", type=int)
    p.add_argument("--seat", type=int, help="Zero-based index in players")
    p.add_argument("--buy-in", type=int, help="For replace_bots, required chips per AI seat")
    p.add_argument("--kind", choices=BOT_KINDS,
                   help="Default steady for add_bot. Omit to preserve each strategy for replace_bots")
    for op in ("poll", "wait", "pause", "resume", "cancel", "node", "query"):
        p = sub.add_parser(op)
        p.add_argument("job")
        if op == "poll":
            p.add_argument("--summary", action="store_true")
        if op in ("node", "query"):
            p.add_argument("index", type=int)
        if op == "query":
            p.add_argument("combo")
            p.add_argument("--board", nargs="+")
    p = sub.add_parser("view-job")
    p.add_argument("job")
    p.add_argument("runout", nargs="*", help="Zero to two public cards, e.g. Ts 7d")
    for op, source in (("sweep-job", "a finished checkpoint job"),
                       ("practice-pack-sweep", "a read-only street pack"),
                       ("practice-sweep", "an indexed local drill")):
        p = sub.add_parser(op, help="Compare every next card of " + source)
        if op == "sweep-job":
            p.add_argument("job")
        else:
            p.add_argument("entry")
            p.add_argument("--line", required=True, help="Exact b2- line from the same catalog row")
        p.add_argument("--path", type=int, nargs="+", required=True, metavar="INDEX",
                       help="Zero-based actions from the root, skipping deals, e.g. 0 0 0")
        p.add_argument("--runout", nargs=1, default=[], metavar="TURN",
                       help="Known turn for a river comparison starting from the flop")
    def resume_options(parser):
        parser.add_argument("iterations", type=int, help="New total iterations")
        parser.add_argument("--backend", choices=_BACKENDS, default=_KEEP_BACKEND,
                            help="Override the saved backend for this continuation")

    p = sub.add_parser("resume-job", help="Extend a completed job without transferring its checkpoint")
    p.add_argument("job")
    p.add_argument("--target-gap", type=float, help="Tighten an existing stopping threshold in chips")
    resume_options(p)
    for op in ("checkpoint", "checkpoint-info", "resume-checkpoint", "view-checkpoint", "open-checkpoint"):
        p = sub.add_parser(op)
        if op == "checkpoint":
            p.add_argument("job")
        p.add_argument("file", type=Path)
        if op == "open-checkpoint":
            p.add_argument("runout", nargs="*", help="Override the saved line with one or two public cards")
            p.add_argument("--root", action="store_true", help="Open at the starting street")
        if op == "view-checkpoint":
            p.add_argument("runout", nargs="*", help="Zero to two public cards, e.g. Ts 7d")
        if op == "resume-checkpoint":
            resume_options(p)
    p = sub.add_parser("convert")
    p.add_argument("format", choices=["phh", "stars"])
    p.add_argument("file", type=Path)
    p.add_argument("--scale", type=int)
    p.add_argument("--hero", type=int, help="Zero-based PHH seat")
    p = sub.add_parser("openpoker", help="Opt in to public virtual-chip play")
    p.add_argument("--public-virtual", action="store_true", required=True)
    p.add_argument("--buy-in", type=int, default=2000)
    p.add_argument("--policy", choices=("cautious", "equity"), default="cautious")
    p.add_argument("--equity-port", type=int, default=8787, help="127.0.0.1 only")
    p.add_argument("--samples", type=int, default=4000)
    a = root.parse_args(argv)
    op = a.op
    if op == "command" and a.action == "replace_bots":
        if a.buy_in is None:
            root.error("replace_bots requires --buy-in")
        if a.to or a.review:
            root.error("replace_bots does not take a wager or --review")
    if op == "suggest" and a.range_model and (a.job is not None or a.conditioned):
        root.error("--range-model cannot be combined with --job or --conditioned")
    if op == "suggest" and a.conditioned and a.job is not None:
        root.error("--conditioned cannot be combined with --job")
    if op == "suggest" and a.include_to is not None:
        if a.job is not None:
            root.error("--include-to cannot be combined with --job")
        if a.include_to <= 0:
            root.error("--include-to must be positive")
    if op == "convert":
        text = a.file.read_text(encoding="utf-8-sig")
        if a.scale is not None and a.scale <= 0:
            root.error("Scale must be positive")
        if a.format == "stars":
            if a.hero is not None:
                root.error("PokerStars uses Dealt to for the hero")
            output(from_stars(text, scale=a.scale or 100))
        else:
            output(from_phh(text, hero=a.hero, scale=a.scale or 1))
        return
    if op == "openpoker":
        policy = equity_policy(port=a.equity_port, samples=a.samples) if a.policy == "equity" else cautious
        return public_league(opt_in=a.public_virtual, buy_in=a.buy_in, policy=policy)
    if op in ("login", "logout") and not a.account:
        root.error("Specify --account with a private account session path")
    url = a.url
    credentials = {}
    if a.gateway:
        if not a.url:
            root.error("Gateway login requires --url")
        credentials["gateway"] = (os.environ.get("POKERLAB_GATEWAY_USER"),
                                  secret("POKERLAB_GATEWAY_PASSWORD"))
    if a.account and op != "login":
        account = json.loads(a.account.read_text(encoding="utf-8"))
        if url and url != account["url"]:
            root.error("Refusing to transfer account credentials to another origin")
        url = account["url"]
        credentials["session"] = account["session"]
    if op in ("watch", "play", "state", "command", "suggest", "apply", "decision-studies"):
        if not a.session:
            root.error("--session is required")
        session = json.loads(a.session.read_text(encoding="utf-8"))
        if url and url != session["url"]:
            root.error("Refusing to transfer seat credentials to another origin")
        url = session["url"]
        credentials.update(room=session["room"], token=session["token"])
    url = url or "http://127.0.0.1:8787"
    c = Client(url, workstation=a.workstation, high_memory=a.high_memory, **credentials)
    config = None
    if getattr(a, "config", None) is not None:
        config = json.loads(a.config.read_text(encoding="utf-8-sig"))
    if op == "review" and a.response_check is not None:
        config["response_check"] = a.response_check
    if op in ("preflop-drill", "review") and a.branch_check is not None:
        config["branch_check"] = a.branch_check
        if a.branch_check:
            config.setdefault("adaptive", True)
            config.setdefault("robust", True)
            if op == "preflop-drill":
                config.setdefault("inspect", True)
    if op == "login":
        with create_private(a.account) as f:
            identity = c.login(a.username, secret("POKERLAB_KEY"))
            f.write(json.dumps(dict(url=url, **c.account_ticket())).encode())
        output(identity)
    elif op == "whoami":
        output(c.whoami())
    elif op == "logout":
        identity = c.logout()
        if set(account) == {"url", "session"} and account == json.loads(a.account.read_text()):
            a.account.unlink()
        output(identity)
    elif op in ("create", "join"):
        if not a.session:
            root.error("Specify --session with a NEW private file path")
        with create_private(a.session) as f:
            if op == "create":
                if a.bot_kind is not None:
                    config["bot_kind"] = a.bot_kind
                c.create(**config)
            else:
                c.join(a.room, a.name, a.buy_in)
            f.write(json.dumps(dict(url=url, **c.ticket())).encode())
        output({"room": c.room})
    elif op == "command":
        if a.action == "replace_bots":
            output(c.replace_bots(a.seq, a.buy_in, seat=a.seat, kind=a.kind))
            return
        fields = {k: v for k, v in vars(a).items() if k in ("to", "seat", "buy_in", "kind", "review")
                  and v is not None}
        output(c.command(a.seq, a.action, **fields))
    elif op == "decision-studies":
        output(c.decision_studies(a.seq, a.jobs))
    elif op == "suggest":
        output(c.suggest(a.seq, a.decision_id, budget_ms=a.budget_ms,
                         max_samples=a.max_samples, job=a.job, use_book=a.use_book,
                         include_to=a.include_to, conditioned=a.conditioned, range_model=a.range_model))
    elif op == "apply":
        output(c.apply_suggestion(a.seq, a.decision_id))
    elif op == "state":
        output(c.state())
    elif op == "watch":
        for state in c.snapshots():
            output(state)
    elif op == "play":
        c.play()
    elif op == "estimate":
        output(c.estimate(config))
    elif op == "submit":
        output({"id": c.submit(config)})
    elif op == "study":
        output(c.study(a.kind, config))
    elif op == "river":
        output(c.river(config))
    elif op == "showdown":
        output(c.showdown(config))
    elif op == "call-equity":
        output(c.call_equity(config))
    elif op == "range-equity":
        output(c.range_equity(config))
    elif op == "book":
        output(c.book(config))
    elif op == "book-ranges":
        output(c.book_ranges(config))
    elif op == "preflop-drill":
        output(c.preflop_drill(config, stress=a.stress, adaptive=a.adaptive, training_seed=a.training_seed))
    elif op == "hu-jam":
        output(c.hu_jam(config))
    elif op == "review":
        output(c.review(config, stress=a.stress, adaptive=a.adaptive, training_seed=a.training_seed))
    elif op == "review-replay":
        replay = json.loads(a.file.read_text(encoding="utf-8-sig"))
        data = prepare_replay(replay, a.frame, include_to=a.to, seed=a.seed,
                              max_samples=a.max_samples, budget_ms=a.budget_ms, explain=a.explain,
                              optimize_sizes=a.optimize_sizes, stress=a.stress, adaptive=a.adaptive,
                              training_seed=a.training_seed, response_check=a.response_check)
        output(dict(original=data["original"], assumed_rake=data["assumed_rake"],
                    result=c.review(data["request"])))
    elif op == "book-meta":
        output(c.book_meta())
    elif op == "preflop-library":
        output(c.preflop_library())
    elif op == "practice-library":
        output(c.practice_library())
    elif op == "practice-pack":
        output(c.practice_pack())
    elif op == "practice-pack-flop":
        output(c.practice_pack_flop(a.entry, a.line))
    elif op == "practice-pack-view":
        output(c.practice_pack_view(a.entry, a.line, a.runout))
    elif op == "save-practice":
        output(c.save_practice(a.job, a.line))
    elif op == "open-practice":
        output(c.open_practice(a.entry, config, line=a.line, runout=a.runout))
    elif op == "practice-flop":
        output(c.practice_flop(a.entry, config, line=a.line))
    elif op == "practice-view":
        output(c.practice_view(a.entry, config, line=a.line, runout=a.runout))
    elif op == "index-practice":
        output(c.index_practice(a.job, a.entry, a.line))
    elif op == "delete-practice":
        output(c.delete_practice(a.entry))
    elif op == "checkpoint":
        with create_private(a.file) as f:
            size = c.checkpoint_to(a.job, f)
        output({"bytes": size})
    elif op == "view-job":
        output(c.view_job(a.job, a.runout))
    elif op == "sweep-job":
        output(c.sweep_job(a.job, a.path, runout=a.runout))
    elif op == "practice-pack-sweep":
        output(c.practice_pack_sweep(a.entry, a.line, a.path, runout=a.runout))
    elif op == "practice-sweep":
        output(c.practice_sweep(a.entry, a.line, a.path, runout=a.runout))
    elif op == "resume-job":
        output(c.resume_job(a.job, a.iterations, backend=a.backend, target_gap=a.target_gap))
    elif op in ("checkpoint-info", "resume-checkpoint", "view-checkpoint", "open-checkpoint"):
        with a.file.open("rb") as f:
            if op == "open-checkpoint":
                if a.root and a.runout:
                    root.error("--root cannot be combined with public cards")
                output(c.open_checkpoint(f, [] if a.root else a.runout or None))
            elif op == "view-checkpoint":
                output(c.view_checkpoint(f, a.runout))
            elif op == "checkpoint-info":
                output(c.checkpoint_info(f))
            else:
                output(c.resume_checkpoint(f, a.iterations, backend=a.backend))
    elif op == "poll":
        output(c.poll(a.job, summary=a.summary))
    elif op in ("wait", "cancel"):
        output(getattr(c, op)(a.job))
    elif op in ("pause", "resume"):
        output(c.pause(a.job, op == "pause"))
    elif op == "node":
        output(c.node(a.job, a.index))
    elif op == "query":
        output(c.query(a.job, a.index, a.combo, a.board))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, IndexError, TypeError, KeyError, RuntimeError, WebSocketException) as exc:
        sys.exit(f"{type(exc).__name__} {exc}")
