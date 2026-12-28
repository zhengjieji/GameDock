"""Start the local server first. Runs one hand against a built-in AI."""
from pathlib import Path
import json
from pokerlab import Client
from pokerlab.client import decision


def policy(view):
    legal = view["legal"]
    if legal["check"]:
        return {"action": "check"}
    return {"action": "call" if legal["call_add"] <= view["bb"] else "fold"}


if __name__ == "__main__":
    client = Client()
    table = json.loads(Path(__file__).with_name("table.json").read_text())
    client.create(**table)
    client.command(client.state()["seq"], "start")
    stream = client.snapshots()
    try:
        for state in stream:
            if state["hand"]["street"] == "finished":
                print("Payouts", state["hand"]["payouts"])
                client.command(state["seq"], "leave")
                break
            move = decision(state, policy)
            if move:
                client.command(state["seq"], **move)
    finally:
        stream.close()
