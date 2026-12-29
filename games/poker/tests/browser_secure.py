"""Run authenticated browser acceptance with ephemeral credentials."""
import json
import os
import subprocess
from security import Security


def capture_replay(case):
    """Save the host's public export from a real authenticated two-player hand."""
    sessions = [case.login(name) for name in ("practice", "bob")]
    host = case.api("create", dict(name="FixtureBTN", capacity=2, bots=0, sb=1, bb=2,
                                   buy_in=200, min_buy_in=40, max_buy_in=400), sessions[0])
    guest = case.api("join", dict(name="FixtureBB", room=host["room"], buy_in=200), sessions[1])
    for actor, move in [(0, "start"), (0, 5), (1, "call"), (1, "check"), (0, 7), (1, "call"),
                        (1, "check"), (0, "check"), (1, "check"), (0, 11), (1, "fold")]:
        seat, session = (host, guest)[actor], sessions[actor]
        state = case.api("state", session=session, seat=seat)
        if move != "start":
            case.assertEqual(state["hand"]["actor"], actor)
        command = dict(action="raise_to", to=move) if isinstance(move, int) else dict(action=move)
        case.api("command", dict(seq=state["seq"], **command), session, seat)
    final = case.api("state", session=sessions[0], seat=host)
    case.assertEqual(final["hand"]["street"], "finished")
    file = case.base / "hand.json"
    file.write_text(json.dumps({key: final[key] for key in ("me", "replay")}), encoding="utf-8")
    return str(file)


case = Security()
try:
    case.setUp()
    env = dict(os.environ, QA_ORIGIN=case.url, QA_KEY=case.keys["alice"], QA_KEY_B=case.keys["bob"],
               QA_PLAYER_KEY=case.keys["practice"], QA_REPLAY=capture_replay(case))
    subprocess.run(["node", "tests/browser_secure.cjs"], env=env, check=True)
finally:
    case.doCleanups()
