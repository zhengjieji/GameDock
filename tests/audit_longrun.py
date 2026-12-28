"""Offline evidence checks for the continuous-day test. Does not run a server.

python tests/audit_longrun.py REPORT BINARY [--progress]
Without --progress this rejects incomplete, short and superseded reports.
"""
import argparse
from datetime import datetime
from hashlib import sha256
import json
import math
from pathlib import Path
from statistics import median


def require(condition, message):
    if not condition:
        raise ValueError(message)


def audit(data, digest, progress=False):
    require(data["sha256"] == digest, "executable mismatch")
    require(data["status"] in ({"passed", "running"} if progress else {"passed"}),
            "failed or incomplete record")
    require(data["seconds"] >= 86400, "less than one day requested")
    require(data["required_expiries"] == data["seconds"] // 43200, "unexpected cycle count")
    require(0.15 <= data["interval"] <= 10 and 0 < data["max_tick_s"] < 55,
            "unexpected tick interval")
    require(data["server_pid"] > 0 and data["harness_pid"] > 0
            and data["server_pid"] != data["harness_pid"], "invalid process identifiers")
    duration = data["elapsed_s"]
    observed = (datetime.fromisoformat(data["updated"])-datetime.fromisoformat(data["start"])).total_seconds()
    require(abs(observed-duration) < 55, "wall time disagrees with elapsed time")
    samples = data["samples"]
    require(samples and samples[0]["t"] < 55 and samples[0]["moves"] == 0,
            "missing initial sample")
    last = samples[-1]
    require(0 <= duration-last["t"] < 55 and last["moves"] == data["moves"],
            "missing last sample or movements")
    for a, b in zip(samples, samples[1:]):
        require(0 < b["t"]-a["t"] < 356, "sampling interrupted")
        require(a["moves"] < b["moves"], "sample without play")
    require(data["frames"] > data["moves"] >= data["hands"] >= 0, "inconsistent counts")
    require(0 <= data["fallbacks"] <= data["moves"], "invalid fallback count")
    require(all(0 < row["bytes"] for row in samples), "missing encrypted snapshot")
    if data["moves"]:
        times = [data["decision_ms"]["p"+str(p)] for p in (50, 95, 99, 100)]
        require(all(math.isfinite(t) and t >= 0 for t in times) and sorted(times) == times,
                "invalid latency quantiles")
    require(data["auth_expiries"] == len(data["auth_events"]), "missing expiry events")
    prev = 0
    for event in data["auth_events"]:
        for k in ("issued_after_s", "issued_before_s", "http_401_s", "lifetime_s", "expires_unix_s"):
            require(len(event[k]) == 2, "missing seat event")
        for i in (0, 1):
            at = event["issued_after_s"][i]
            after = event["http_401_s"][i]
            require(prev <= at <= event["issued_before_s"][i] < after <= event["ws_closed_s"] <= duration+.01,
                    "invalid session timeline")
            require(43199 <= after-at < 43255 and abs(after-at-event["lifetime_s"][i]) < .003,
                    "expiry not supported by monotonic timestamps")
        prev = event["ws_closed_s"]
    if duration > 11000 or data["idle_file_removed"]:
        require(data["idle_expired"] and data["idle_http_status"] in (404, 410),
                "idle table still accessible")
        require(data["idle_file_removed"] and 10810 <= data["idle_rejected_s"]
                and data["idle_rejected_s"]+119.999 <= data["idle_file_checked_s"] <= duration+.01,
                "missing two-sweep cleanup evidence")
    passed = data["status"] == "passed"
    if passed:
        require(data["seconds"] <= data["continuous_s"] <= duration+.01,
                "duration includes final restart")
        require(last["t"] >= data["seconds"]-.01 and data["final_restart_verified"],
                "missing end-of-day sample or restart")
        require(data["auth_expiries"] >= data["required_expiries"], "not enough expiry cycles")
    metrics = {}
    for key in ("rss", "private", "handles", "bytes"):
        if key not in samples[0]:
            continue
        series = [s[key] for s in samples]
        require(all(isinstance(n, int) and n > 0 for n in series), key+" not recorded")
        # A window is about an hour on a complete 24-hour run.
        width = min(12, max(1, len(series)//2))
        metrics[key] = dict(first=series[0], last=series[-1], peak=max(series),
                            end_minus_start_medians=median(series[-width:])-median(series[:width]))
    return dict(record_complete=passed, sha256=digest, updated=data["updated"],
                elapsed_s=duration, continuous_s=data.get("continuous_s"), samples=len(samples),
                moves=data["moves"], hands_started=data["hands"], frames=data["frames"],
                fallbacks=data["fallbacks"], decision_ms=data.get("decision_ms"),
                max_tick_s=data["max_tick_s"], auth_expiries=data["auth_expiries"],
                idle_file_removed=data["idle_file_removed"], resources=metrics)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("report", type=Path)
    p.add_argument("exe", type=Path)
    p.add_argument("--progress", action="store_true")
    args = p.parse_args()
    result = audit(json.loads(args.report.read_text("utf-8")),
                   sha256(args.exe.read_bytes()).hexdigest(), args.progress)
    print(json.dumps(result, indent=2, allow_nan=False))
