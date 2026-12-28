"""Verify regenerated solutions against the published projection and responses."""
from functools import cache
from hashlib import sha256
from math import isfinite
from struct import Struct

from build_flop_quality import MAGIC, PACK, encode as encode_quality
from build_preflop_library import require


PAIRED = "015766ef3a2907b347d6f6ce9f904d67e88123bc3aca9207caeef9d06f058039"
PAIRED_INDEX = "c5c29e3293bacc002c6e716bd43f260fa1721a27657668860fdc5a4587b1071f"
RESPONSES = "c6137a515240399a8cba69d8609dd7f363456b1eaaf7181453dfd5fd57b8e26c"


@cache
def bindings():
    data = (PACK / "responses.bin").read_bytes()
    require(data.startswith(MAGIC) and sha256(data).hexdigest() == RESPONSES,
            "invalid compiled response data")
    header = Struct("<32s32s32sI")
    result = {}
    pos = len(MAGIC)
    while pos < len(data):
        public, _, archive, length = header.unpack_from(data, pos)
        pos += header.size
        require(public not in result and 0 < length <= len(data)-pos, "invalid response record")
        result[public] = archive, memoryview(data)[pos:pos+length]
        pos += length
    require(len(result) == 120, "incomplete response data")
    return result


def binding(public):
    key = sha256(public).digest()
    require(key in bindings(), "unknown public projection")
    return bindings()[key]


def checked_profile(name, original, result):
    """Keep the historical wire format while verifying the new output separately."""
    profile = result.copy()
    # Reproducing the original asset also reproduces its recorded start-up
    # time. All other GPU fields describe the training configuration or work.
    gpu = profile.get("gpu")
    setup = gpu.get("setup_ms") if isinstance(gpu, dict) else None
    require(type(setup) in (float, int) and isfinite(setup) and setup >= 0, f"{name}: GPU time")
    profile["gpu"] = dict(gpu, setup_ms=original["gpu"]["setup_ms"])
    profile.pop("flop_quality", None)
    changed = sorted(k for k in set(original) | set(profile)
                     if k not in profile or k not in original or profile[k] != original[k])
    require(not changed, f"{name}: different solution {changed}")
    return profile


def verify_quality(name, public, result):
    archive, expected = binding(public)
    if "flop_quality" in result:
        quality = result["flop_quality"]
        fields = {"source_id", "actor", "board", "oop_gain", "ip_gain", "rows"}
        require(isinstance(quality, dict) and all(
            isinstance(info, dict) and set(info) == fields and type(info["source_id"]) is int
            and all(type(info[k]) in (int, float) for k in ("oop_gain", "ip_gain"))
            and isinstance(info["rows"], list) and all(
                row is None or (isinstance(row, list) and all(type(v) in (int, float) for v in row[1:]))
                for row in info["rows"])
            for info in quality.values()), f"{name}: malformed flop_quality")
        require(encode_quality(result, quality) == expected, f"{name}: different flop_quality")
    return archive
