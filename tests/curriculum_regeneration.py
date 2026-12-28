"""Check paired lesson regeneration and archive binding without a GPU."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "scripts"), str(ROOT / "packaging")]

from build_paired_flops import BOOK, CASES, PACK, encode, projection, public_line
from build_street_library import identical
from flop_vectors import Responses
from street_pack import bind


class Regeneration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.name = next(iter(CASES))
        line = public_line(cls.name, BOOK, CASES)
        vectors = Responses(PACK / "responses.bin")
        for data, manifest in (("flops.bin", "manifest.json"), ("pairs.bin", "pairs.json")):
            with (PACK / data).open("rb") as stream:
                for entry in json.loads((PACK / manifest).read_bytes()):
                    raw = stream.read(entry["info"]["bytes"])
                    doc = json.loads(raw)
                    archives = vectors.archives.copy()
                    quality = vectors.take(raw, doc[2])
                    if entry["info"]["line"] == line:
                        cls.info = entry["info"]
                        cls.original, cls.raw, cls.quality = doc, raw, quality
                        cls.archive, = vectors.archives - archives
                        return
        raise AssertionError("paired lesson missing")

    def setUp(self):
        _, request, result = deepcopy(self.original)
        self.request, self.result = request, result
        self.result["gpu"]["setup_ms"] += 5
        self.result["flop_quality"] = deepcopy(self.quality)

    def check_profile(self):
        return identical(self.name, self.original, dict(self.request, save_checkpoint=True), self.result)

    def test_profile_and_response_are_independently_verified(self):
        actual, archive = projection(self.name, self.original, self.request, self.result)
        self.assertEqual(actual, self.raw)
        self.assertEqual(archive, self.archive)
        self.assertEqual(self.check_profile(), archive)
        del self.result["flop_quality"]
        self.assertEqual(self.check_profile(), archive)

    def test_reject_different_training_state(self):
        self.result["gpu"]["iterations"] += 1
        with self.assertRaisesRegex(ValueError, "gpu"):
            self.check_profile()

    def test_reject_different_ev(self):
        hand = next(h for h in self.result["nodes"][0]["combos"] if h["reach"])
        hand["action_ev"][0] += 1e-10
        with self.assertRaisesRegex(ValueError, "nodes"):
            self.check_profile()

    def test_reject_unknown_fields(self):
        self.result["unexpected"] = None
        with self.assertRaisesRegex(ValueError, "unexpected"):
            self.check_profile()

    def test_reject_different_response_without_changing_gain(self):
        row = next(r for r in self.result["flop_quality"]["0"]["rows"] if r)
        row[1] = 0.25
        with self.assertRaisesRegex(ValueError, "flop_quality"):
            self.check_profile()

    def test_reject_different_response_ev(self):
        row = next(r for r in self.result["flop_quality"]["0"]["rows"] if r)
        row[-1] += 1e-10
        with self.assertRaisesRegex(ValueError, "flop_quality"):
            self.check_profile()

    def test_reject_extra_response_fields(self):
        self.result["flop_quality"]["0"]["extra"] = True
        with self.assertRaisesRegex(ValueError, "flop_quality"):
            self.check_profile()

    def test_reject_missing_response_node(self):
        self.result["flop_quality"].pop("0")
        with self.assertRaisesRegex(ValueError, "incomplete flop"):
            self.check_profile()

    def test_preserve_new_saved_response_and_require_original_checkpoint(self):
        line = self.info["line"]
        paired = {line: (self.name, self.original)}
        new_id = "b" * 32
        raw = encode([new_id, self.request, self.result])
        record = dict(info=dict(self.info, entry=new_id), sha256=list(self.archive),
                      flop=dict(sha256=list(sha256(raw).digest())))
        item, bound = bind(line, record, raw, {}, paired)
        self.assertEqual(json.loads(bound), [self.info["entry"], self.request, self.result])
        self.assertEqual(bytes(item["flop"]["sha256"]), sha256(bound).digest())
        record["sha256"][0] ^= 1
        with self.assertRaisesRegex(ValueError, "checkpoint"):
            bind(line, record, raw, {}, paired)


if __name__ == "__main__":
    unittest.main()
