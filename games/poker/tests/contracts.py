"""Offline OpenAPI checks. Set POKERLAB_BIN or POKERLAB_URL to exercise examples too."""
from contextlib import contextmanager
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import rooms
from preflop_policy import check_breakdown


ROOT = Path(__file__).resolve().parents[1]
SERVER = ROOT / "apps/arena-server"
JSON = "application/json"
BINARY = "application/octet-stream"


def distinct(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError("Duplicate key in OpenAPI document")
    return result


SPEC = json.loads((SERVER / "openapi.json").read_text("utf-8"), object_pairs_hook=distinct)
PATHS = SPEC["paths"]
SCHEMAS = SPEC["components"]["schemas"]


def resolve(ref):
    assert ref.startswith("#/components/"), ref
    node = SPEC
    for key in ref[2:].split("/"):
        node = node[key]
    return node


def operations():
    for path, methods in PATHS.items():
        for method, operation in methods.items():
            yield path, method, operation


def rust_routes():
    """Read the chained API routes, including get(...).post(...).delete(...)."""
    main = (SERVER / "src/main.rs").read_text("utf-8")
    result = {}
    for route in re.split(r"\.route\(\s*\"", main)[1:]:
        path, _, handlers = route.partition('"')
        if not path.startswith("/api/"):
            continue
        handlers = handlers.split(".layer(middleware::", 1)[0]
        methods = re.findall(r"(?:^,\s*|\.)(?:axum::routing::)?(get|post|patch|delete|put|options|head)\(",
                             handlers)
        if not methods or path in result:
            raise ValueError(f"Unexpected Axum route for {path}")
        result[path] = sorted(methods)
    return result


def rust_fields(file, name):
    """Flat input structs use serde(default) and Option for optional fields."""
    source = (ROOT / file).read_text("utf-8")
    body = re.search(rf"\bstruct {name}\s*\{{([^}}]*)\}}", source).group(1)
    optional, skipped, fields, required = False, False, set(), set()
    for line in body.splitlines():
        if "#[serde(skip)]" in line:
            skipped = True
        if "#[serde(default" in line:
            optional = True
        m = re.match(r"\s*(?:pub )?(\w+):\s*(.+),", line)
        if m:
            if skipped:
                skipped = False
                continue
            fields.add(m[1])
            if not optional and not m[2].startswith("Option<"):
                required.add(m[1])
            optional = False
    return fields, required


class Contract(unittest.TestCase):
    def test_routes_and_versions(self):
        manifest = (SERVER / "Cargo.toml").read_text("utf-8")
        self.assertEqual(SPEC["info"]["version"], re.search(r'^version = "([^"]+)"', manifest, re.M)[1])
        self.assertEqual(SPEC["openapi"], "3.1.0")
        prefix = SPEC["servers"][0]["url"]
        self.assertEqual({prefix + path: sorted(methods) for path, methods in PATHS.items()}, rust_routes())
        ids = set()
        for path, method, op in operations():
            with self.subTest(path=path, method=method):
                self.assertNotIn(op["operationId"], ids)
                ids.add(op["operationId"])
                params = [p for p in op.get("parameters", []) if p["in"] == "path"]
                self.assertCountEqual([p["name"] for p in params], re.findall(r"{(\w+)}", path))
                self.assertTrue(all(p["required"] for p in params))
                self.assertEqual("requestBody" in op, method in ("post", "patch"))
                self.assertIn("403", op["responses"])  # Origin is checked even on public routes.
                if "requestBody" in op:
                    self.assertTrue(op["requestBody"]["required"])
                    size = 100 * 1024 * 1024 if BINARY in op["requestBody"]["content"] else (
                        192 * 1024 if path in ("/jobs", "/jobs/estimate", "/study/practice-library/open",
                                              "/study/practice-library/flop", "/study/practice-library/view") else
                        256 * 1024 if path in ("/study/call-equity", "/study/range-equity") else
                        32 * 1024 if path == "/study/review" else 8192)
                    self.assertEqual(op["x-max-body-bytes"], size)
                    self.assertTrue({"413", "422", "429"} <= op["responses"].keys())

    def test_references(self):
        def check(node):
            if isinstance(node, list):
                for child in node:
                    check(child)
            elif isinstance(node, dict):
                if "$ref" in node:
                    self.assertTrue(resolve(node["$ref"]))
                if node.get("type") == "object" and "required" in node:
                    self.assertTrue(set(node["required"]) <= node["properties"].keys(), node)
                if "pattern" in node:
                    re.compile(node["pattern"])
                for value in node.values():
                    check(value)

        check(SPEC)

    def test_serde_requests(self):
        routes = {
            "apps/arena-server/src/room.rs": {
                "Create": "NewTable", "Command": "Command", "Level": "Level", "Join": "Join"},
            "apps/arena-server/src/auth.rs": {"Login": "Login"},
            "apps/arena-server/src/jobs/sweep.rs": {"Sweep": "Sweep", "PracticeSweep": "PracticeSweep"},
            "apps/arena-server/src/review.rs": {"Review": "Review", "Move": "ReviewMove"},
            "apps/arena-server/src/decisions.rs": {"Query": "Suggest", "Apply": "Apply", "BuyIn": "BuyIn"},
            "apps/arena-server/src/decisions/study.rs": {"Candidates": "StudyCandidates"},
            "crates/postflop-solver/src/equity.rs": {"Request": "RangeEquity"},
            "crates/strategy-engine/src/lib.rs": {"Match": "Match", "Inputs": "Icm", "Spot": "Equity"},
            "crates/strategy-engine/src/call_equity.rs": {
                "Request": "CallEquity", "Scenario": "CallScenario", "Seat": "CallSeat",
                "Position": "CallPosition", "Move": "ReviewMove"},
            "crates/strategy-engine/src/book.rs": {"Request": "Book", "Move": "BookMove"},
            "crates/strategy-engine/src/book/ranges.rs": {"RangeRequest": "BookRanges"},
            "crates/strategy-engine/src/preflop.rs": {"Request": "Preflop"},
            "crates/strategy-engine/src/hu_jam.rs": {"Request": "HuJam"},
            "crates/postflop-solver/src/lib.rs": {"Config": "Solve", "StreetMenu": "StreetMenu",
                                                  "ExactAction": "ExactAction"},
        }
        for file, mappings in routes.items():
            for rust, name in mappings.items():
                with self.subTest(schema=name):
                    fields, required = rust_fields(file, rust)
                    if name == "Solve":
                        fields.add("save_checkpoint")  # The job queue consumes this flag.
                    self.assertEqual(fields, SCHEMAS[name]["properties"].keys())
                    self.assertEqual(required, set(SCHEMAS[name]["required"]))
        # Drill flattens the common book fields and parses them as Request.
        extra, required = rust_fields("crates/strategy-engine/src/book/drill.rs", "Drill")
        book = SCHEMAS["Book"]
        drill = SCHEMAS["PreflopDrill"]
        self.assertEqual(required, {"book"})
        self.assertEqual(drill["properties"].keys(), book["properties"].keys() | (extra - {"book"}))
        self.assertCountEqual(drill["required"], set(book["required"]) - {"hero"})
        self.assertCountEqual(drill["allOf"][0]["oneOf"],
                              [{"required": ["hero"]}, {"required": ["deal_seed"]}])
        self.assertEqual(drill["dependentSchemas"]["deal_seed"]["properties"],
                         {"answer": False, "inspect": {"const": False}})
        self.assertFalse(drill["properties"]["stress"]["default"])
        response = SCHEMAS["PreflopDrillResult"]
        self.assertNotIn("jam_check", response["required"])
        self.assertEqual(resolve(response["properties"]["jam_check"]["$ref"]), SCHEMAS["DrillJamCheck"])
        jam = SCHEMAS["DrillJamCheck"]
        self.assertCountEqual(jam["oneOf"], [{"required": ["fold_ev"]}, {"required": ["check_ev"]}])
        self.assertTrue({"training", "train_samples", "train_iterations", "base_all_fold_frequency"}
                        <= set(jam["required"]))
        base = jam["properties"]["base_all_fold_frequency"]
        self.assertEqual((base["minimum"], base["maximum"]), (0, 1))
        self.assertCountEqual(jam["properties"]["training"]["enum"], ["full_hu_cfr_plus", "sampled"])
        self.assertEqual(jam["if"]["properties"]["training"]["const"], "full_hu_cfr_plus")
        self.assertEqual(jam["then"]["properties"],
                         {"train_samples": {"const": 0}, "train_iterations": {"const": 1500}})
        self.assertEqual(jam["else"]["properties"],
                         {"train_samples": {"minimum": 1}, "train_iterations": {"const": 0}})

    def test_preflop_inspection_contract(self):
        drill = SCHEMAS["PreflopDrill"]
        self.assertFalse({"inspect", "include_to", "second_to"} & set(drill["required"]))
        inspect = drill["properties"]["inspect"]
        self.assertEqual(inspect["type"], "boolean")
        self.assertIs(inspect["default"], False)
        self.assertCountEqual(drill["not"]["required"], ["answer", "inspect"])
        self.assertIs(drill["not"]["properties"]["inspect"]["const"], True)
        amount = drill["properties"]["include_to"]
        self.assertEqual((amount["type"], amount["minimum"]), ("integer", 1))
        self.assertEqual(drill["dependentRequired"]["second_to"], ["include_to"])
        for k in ("type", "minimum", "maximum"):
            self.assertEqual(drill["properties"]["second_to"][k], amount[k])
        self.assertEqual(SCHEMAS["Review"]["properties"]["include_to"]["type"], "array")
        self.assertNotIn("second_to", SCHEMAS["Review"]["properties"])
        result = SCHEMAS["PreflopDrillResult"]
        self.assertEqual(result["properties"]["choices"]["maxItems"], 7)
        self.assertEqual(result["properties"]["range_eval"]["properties"]["ev"]["maxItems"], 7)
        self.assertEqual(SCHEMAS["PreflopPrecision"]["properties"]["actions"]["maxItems"], 7)
        self.assertEqual(SCHEMAS["PreflopPrecisionErrors"]["maxItems"], 7)
        half = SCHEMAS["PreflopPrecisionHalf"]["properties"]
        self.assertEqual((half["ev"]["maxItems"], half["difference_se"]["maxItems"]), (7, 7))
        self.assertNotIn("inspected", result["required"])
        self.assertIs(result["properties"]["inspected"]["const"], True)
        self.assertCountEqual(result["dependentRequired"]["answer"], ["book", "evaluation"])
        self.assertEqual(result["dependentRequired"]["range_eval"], ["inspected"])
        inspection = next(r for r in result["allOf"] if r["if"].get("required") == ["inspected"])
        self.assertCountEqual(inspection["then"]["oneOf"],
                              [{"required": [s]} for s in ("evaluation", "range_eval", "precision", "robust")])
        self.assertEqual(drill["properties"]["range_samples"]["enum"], [256, 1024, 4096])
        rule = next(r for r in result["allOf"] if r["if"].get("required") == ["evaluation"])
        self.assertCountEqual(rule["then"]["oneOf"], [{"required": ["answer"]}, {"required": ["inspected"]}])
        # Analysis may ask for both extra models without submitting an answer.
        for condition in (result["then"], result["dependentSchemas"]["jam_check"]):
            self.assertEqual(condition["required"], ["evaluation"])
            self.assertIs(condition["properties"]["evaluation"]["properties"]["review_ready"]["const"], True)

    def test_preflop_precision_contract(self):
        drill = SCHEMAS["PreflopDrill"]
        amounts = drill["properties"]["precision_samples"]
        self.assertEqual((amounts["type"], amounts["enum"]), ("integer", [32768, 131072]))
        self.assertNotIn("precision_samples", SCHEMAS["Review"]["properties"])
        inspection = drill["dependentSchemas"]["precision_samples"]
        self.assertCountEqual(inspection["required"], ["inspect", "adaptive", "hero"])
        fields = inspection["properties"]
        for k in ("inspect", "adaptive", "table", "stress"):
            self.assertIs(fields[k]["const"], k in ("inspect", "adaptive"))
        for k in ("answer", "deal_seed", "range_samples", "budget_ms", "max_samples"):
            self.assertIs(fields[k], False)
        response = SCHEMAS["PreflopDrillResult"]
        self.assertEqual(response["dependentRequired"]["precision"], ["inspected"])
        model = resolve(response["properties"]["precision"]["$ref"])
        ordinary = SCHEMAS["AdaptivePreflop"]
        self.assertFalse(model["additionalProperties"])
        self.assertEqual(set(model["required"]), set(ordinary["required"]) |
                         {"mix_ev", "mix_se", "vs_mix_se", "halves"})
        p = model["properties"]
        self.assertEqual(set(p), set(model["required"]) | {"policy_source"})
        self.assertIs(resolve(p["samples"]["$ref"]), amounts)
        for name in set(ordinary["properties"]) - {"actions", "samples"}:
            self.assertIs(resolve(p[name]["$ref"]), ordinary["properties"][name])
        self.assertEqual((p["halves"]["minItems"], p["halves"]["maxItems"]), (2, 2))
        half = resolve(p["halves"]["items"]["$ref"])
        self.assertFalse(half["additionalProperties"])
        self.assertCountEqual(half["required"], ["ev", "se", "difference_se", "mix_ev"])
        errors = resolve(p["vs_mix_se"]["$ref"])
        self.assertEqual(errors["items"], {"type":"number", "minimum":0})
        self.assertIs(resolve(half["properties"]["se"]["$ref"]), errors)
        self.assertIs(resolve(half["properties"]["difference_se"]["items"]["$ref"]), errors)
        self.assertEqual(drill["properties"]["max_samples"]["maximum"], 10000)
        self.assertEqual(ordinary["properties"]["samples"]["maximum"], 10000)
        for definition, limit in [(ordinary, 10000), (model, 131072)]:
            action = resolve(definition["properties"]["actions"]["items"]["$ref"])
            self.assertCountEqual(action["required"], SCHEMAS["AdaptiveAction"]["required"])
            self.assertFalse(action["additionalProperties"])
            b = action["properties"]["breakdown"]["properties"]
            self.assertEqual(b["outcomes"]["items"]["properties"]["count"]["maximum"], limit)
            self.assertEqual(b["opponent_jams"]["maximum"], limit)
        self.assertEqual(model["if"]["properties"]["samples"]["const"], 32768)
        b = model["then"]["properties"]["actions"]["items"]["properties"]["breakdown"]["properties"]
        self.assertEqual(b["outcomes"]["items"]["properties"]["count"]["maximum"], 32768)
        self.assertEqual(b["opponent_jams"]["maximum"], 32768)

    def test_preflop_robust_contract(self):
        drill = SCHEMAS["PreflopDrill"]
        flag = drill["properties"]["robust"]
        self.assertEqual(flag["type"], "boolean")
        self.assertIs(flag["default"], False)
        rule = drill["dependentSchemas"]["robust"]
        self.assertIs(rule["if"]["properties"]["robust"]["const"], True)
        self.assertCountEqual(rule["then"]["required"], ["inspect", "adaptive", "hero"])
        fields = rule["then"]["properties"]
        for k in ("inspect", "adaptive", "table", "stress"):
            self.assertIs(fields[k]["const"], k in ("inspect", "adaptive"))
        for k in ("answer", "deal_seed", "range_samples", "precision_samples", "budget_ms", "max_samples"):
            self.assertIs(fields[k], False)
        response = SCHEMAS["PreflopDrillResult"]
        self.assertEqual(response["dependentRequired"]["robust"], ["inspected"])
        model = resolve(response["properties"]["robust"]["$ref"])
        p = model["properties"]
        self.assertEqual(p["method"]["const"], "preflop_minimax_regret")
        self.assertEqual((p["selection_samples"]["const"], p["validation_samples"]["const"]), (32768, 131072))
        for name in ("profiles", "model_weights"):
            self.assertEqual((p[name]["minItems"], p[name]["maxItems"]), (3, 3))
        profile = resolve(p["profiles"]["items"]["$ref"])
        for schema in (model, profile):
            self.assertFalse(schema["additionalProperties"])
            self.assertCountEqual(schema["properties"], schema["required"])
        probabilities = resolve(p["strategy"]["$ref"])
        self.assertEqual(probabilities["items"], {"type":"number", "minimum":0, "maximum":1})
        self.assertIs(resolve(profile["properties"]["frequencies"]["$ref"]), probabilities)
        for name in ("se", "selection_se", "vs_strategy_se"):
            self.assertIs(resolve(profile["properties"][name]["$ref"]), SCHEMAS["PreflopRobustErrors"])
        limits = response["properties"]["robust"]["properties"]
        self.assertEqual(limits["strategy"]["maxItems"], 7)
        self.assertEqual(limits["profiles"]["items"]["properties"]["difference_se"]["maxItems"], 7)

    def test_review_robust_contract(self):
        review = SCHEMAS["Review"]
        flag = review["properties"]["robust"]
        self.assertEqual(flag["type"], "boolean")
        self.assertIs(flag["default"], False)
        rule = review["dependentSchemas"]["robust"]
        self.assertIs(rule["if"]["properties"]["robust"]["const"], True)
        self.assertEqual(rule["then"]["required"], ["adaptive"])
        fields = rule["then"]["properties"]
        self.assertIs(fields["adaptive"]["const"], True)
        self.assertEqual(fields["board"]["maxItems"], 0)
        self.assertIs(fields["range_samples"], False)
        for k in ("optimize_sizes", "stress"):
            self.assertIs(fields[k]["const"], False)
        response = SCHEMAS["ReviewResult"]
        self.assertEqual(response["dependentRequired"]["robust"], ["adaptive"])
        model = resolve(response["properties"]["robust"]["$ref"])
        self.assertIs(model, SCHEMAS["PreflopRobust"])
        for key in ("strategy", "representative_indices"):
            self.assertEqual(resolve(model["properties"][key]["$ref"])["maxItems"], 32)
        profile = resolve(model["properties"]["profiles"]["items"]["$ref"])["properties"]
        for key in ("selection_ev", "selection_se", "ev", "se", "vs_strategy_se", "frequencies"):
            self.assertEqual(resolve(profile[key]["$ref"])["maxItems"], 32)
        self.assertEqual(profile["difference_se"]["maxItems"], 32)
        self.assertEqual(profile["response_counts"]["maxItems"], 32)
        self.assertEqual(resolve(profile["difference_se"]["items"]["$ref"])["maxItems"], 32)

    def test_branch_check_contract(self):
        model = SCHEMAS["PreflopBranchCheck"]
        self.assertFalse(model["additionalProperties"])
        self.assertCountEqual(model["properties"], model["required"])
        self.assertEqual(set(model["required"]), set(SCHEMAS["PreflopRobust"]["required"]) |
                         {"baseline_max_regret", "baseline_validated_max_regret"})
        props = model["properties"]
        self.assertEqual(props["method"]["const"], "preflop_branch_minimax")
        for k in ("baseline_max_regret", "baseline_validated_max_regret"):
            self.assertEqual((props[k]["type"], props[k]["minimum"]), ("number", 0))
        for k in ("profiles", "model_weights"):
            self.assertEqual((props[k]["minItems"], props[k]["maxItems"]), (6, 6))
        for k, n in (("selection_samples", 32768), ("validation_samples", 131072)):
            self.assertEqual(resolve(props[k]["$ref"])["const"], n)
        self.assertIs(resolve(props["profiles"]["items"]["$ref"]), SCHEMAS["PreflopRobustProfile"])
        for endpoint in ("Review", "PreflopDrill"):
            request = SCHEMAS[endpoint]
            flag = request["properties"]["branch_check"]
            self.assertEqual(flag["type"], "boolean")
            self.assertIs(flag["default"], False)
            dep = request["dependentSchemas"]["branch_check"]
            self.assertIs(dep["if"]["properties"]["branch_check"]["const"], True)
            self.assertEqual(dep["then"]["required"], ["robust"])
            self.assertIs(dep["then"]["properties"]["robust"]["const"], True)
            self.assertEqual(dep["then"]["properties"]["stacks"]["minItems"], 3)
            result = SCHEMAS[endpoint + "Result"]
            self.assertEqual(result["dependentRequired"]["branch_check"], ["robust"])
            schema = result["properties"]["branch_check"]
            self.assertIs(resolve(schema["$ref"]), model)
            if endpoint == "PreflopDrill":
                self.assertEqual(dep["then"]["properties"]["players"]["minimum"], 3)
                self.assertEqual(schema["properties"], result["properties"]["robust"]["properties"])

    def test_adaptive_preflop_contract(self):
        model = SCHEMAS["AdaptivePreflop"]
        self.assertIn("training_seed", model["required"])
        indices = model["properties"]["representative_indices"]
        self.assertEqual((indices["type"], indices["minItems"], indices["maxItems"]), ("array", 2, 32))
        self.assertEqual(indices["items"], dict(type="integer", minimum=0, maximum=31))
        matrix = SCHEMAS["PreflopRangeEvaluation"]
        self.assertIn("representative_indices", matrix["required"])
        self.assertEqual(resolve(matrix["properties"]["representative_indices"]["$ref"]), indices)
        for schema in ("AdaptivePreflop", "PreflopDrill", "Review"):
            seed = SCHEMAS[schema]["properties"]["training_seed"]
            self.assertEqual((seed["type"], seed["minimum"], seed["maximum"]), ("integer", 0, 2**53 - 1))
            # The default follows the evaluation seed. No fixed number is appropriate here.
            self.assertNotIn("default", seed)
        for name in ("PreflopDrill", "Review"):
            flag = SCHEMAS[name]["properties"]["adaptive"]
            self.assertEqual(flag["type"], "boolean")
            self.assertIs(flag["default"], False)
            self.assertNotIn("adaptive", SCHEMAS[name]["required"])
            self.assertNotIn("training_seed", SCHEMAS[name]["required"])
            dependency = SCHEMAS[name]["dependentSchemas"]["training_seed"]
            self.assertEqual(dependency["required"], ["adaptive"])
            self.assertIs(dependency["properties"]["adaptive"]["const"], True)
            result = SCHEMAS[name + "Result"]
            self.assertEqual(resolve(result["properties"]["adaptive"]["$ref"]), model)
            self.assertEqual(result["properties"]["adaptive_error"]["type"], "string")
            self.assertFalse({"adaptive", "adaptive_error"} & set(result["required"]))
            rules = result["allOf"][0] if name == "Review" else result
            self.assertCountEqual(rules["not"]["required"], ["adaptive", "adaptive_error"])
        self.assertEqual(model["properties"]["method"]["const"], "preflop_mccfr")
        table = model["properties"]["table"]
        self.assertEqual((table["minItems"], table["maxItems"]), (169, 169))
        self.assertEqual(resolve(table["items"]["$ref"]), SCHEMAS["AdaptiveClass"])
        self.assertEqual(SCHEMAS["AdaptiveClass"]["then"]["properties"]["frequencies"]["maxItems"], 0)
        self.assertEqual(resolve(model["properties"]["actions"]["items"]["$ref"]), SCHEMAS["AdaptiveAction"])
        action = SCHEMAS["AdaptiveAction"]
        self.assertEqual(set(action["required"]), set(SCHEMAS["ReviewEstimate"]["required"])
                         | {"frequency", "all_fold_frequency", "breakdown", "switch_to"})
        trace = action["properties"]["breakdown"]
        self.assertCountEqual(trace["required"], ["outcomes", "opponent_jams", "decisions", "untrained"])
        for name in ("opponent_jams", "decisions", "untrained"):
            counter = trace["properties"][name]
            self.assertEqual((counter["type"], counter["minimum"]), ("integer", 0))
            self.assertEqual(action["then"]["properties"]["breakdown"]["properties"][name]["const"], 0)
        outcomes = trace["properties"]["outcomes"]
        self.assertEqual((outcomes["minItems"], outcomes["maxItems"]), (4, 4))
        row = outcomes["items"]
        self.assertCountEqual(row["required"], ["kind", "count", "ev", "contribution"])
        kinds = ["fold", "uncontested", "runout", "postflop"]
        self.assertEqual(row["properties"]["kind"]["enum"], kinds)
        self.assertEqual([p["properties"]["kind"]["const"] for p in outcomes["allOf"][0]["prefixItems"]], kinds)
        self.assertEqual(row["properties"]["count"]["minimum"], 0)
        self.assertEqual(row["properties"]["count"]["maximum"], model["properties"]["samples"]["maximum"])
        self.assertEqual(row["if"]["properties"]["count"]["const"], 0)
        self.assertEqual(row["then"]["properties"]["ev"], {"type": "null"})
        self.assertEqual(row["then"]["properties"]["contribution"]["const"], 0)
        self.assertEqual(row["else"]["properties"]["ev"], {"type": "number"})
        for schema in (trace, row):
            self.assertFalse(schema["additionalProperties"])
            self.assertCountEqual(schema["required"], schema["properties"])
        self.assertEqual(model["properties"]["policy_source"]["const"], "library")
        self.assertIs(resolve(matrix["properties"]["policy_source"]["$ref"]),
                      model["properties"]["policy_source"])
        for name in ("AdaptivePreflop", "AdaptiveAction", "AdaptiveClass", "PreflopRangeEvaluation"):
            schema = SCHEMAS[name]
            self.assertFalse(schema["additionalProperties"])
            optional = {"policy_source"} if name in ("AdaptivePreflop", "PreflopRangeEvaluation") else set()
            self.assertCountEqual(schema["required"], set(schema["properties"]) - optional)

    def test_accounts_and_seats(self):
        schemes = SPEC["components"]["securitySchemes"]
        for key in ("Session", "Room", "Token"):
            self.assertEqual(schemes[key]["type"], "apiKey")
            self.assertEqual(schemes[key]["in"], "header")
            self.assertEqual(schemes[key]["name"], "X-" + key)
        for path, method, op in operations():
            with self.subTest(path=path, method=method):
                if path in ("/openapi.json", "/health") or (path, method) == ("/auth/session", "post"):
                    self.assertEqual(op["security"], [])
                    continue
                seat = path in ("/state", "/command", "/decisions", "/decisions/apply", "/decisions/studies")
                extra = {"Room": [], "Token": []} if seat else {}
                self.assertCountEqual(op["security"], [dict(Session=[], **extra), extra])
                if path != "/auth/session":
                    study = path.startswith(("/jobs", "/study/", "/solve/"))
                    self.assertCountEqual(op["x-roles"], ["member", "analyst" if study else "player"])
                    self.assertTrue({"401", "403", "429"} <= op["responses"].keys())
                if seat:
                    self.assertTrue({"404", "409", "410"} <= op["responses"].keys())
        self.assertIn("408", PATHS["/decisions"]["post"]["responses"])
        first = resolve(PATHS["/ws"]["get"]["x-first-message"]["$ref"])
        self.assertEqual(set(first["required"]), {"room", "token"})
        self.assertIn("session", first["properties"])
        self.assertIn("session", SCHEMAS["LoginResult"]["required"])
        self.assertNotIn("session", SCHEMAS["Session"]["properties"])

    def test_books_and_study_dispatch(self):
        engine = (ROOT / "crates/strategy-engine/src/lib.rs").read_text("utf-8")
        kinds = set(re.findall(r'^\s*"(\w+)"\s*=>', engine.split("#[cfg(test)]")[0], re.M))
        study = PATHS["/study/{kind}"]["post"]
        mapping = study["x-study-schemas"]
        self.assertEqual(kinds, mapping.keys())
        self.assertEqual(kinds, set(study["parameters"][0]["schema"]["enum"]))
        request = study["requestBody"]["content"][JSON]
        response = study["responses"]["200"]["content"][JSON]
        self.assertEqual(kinds, request["examples"].keys())
        # A plain Book request is also a valid drill question. Only the URL
        # kind disambiguates those two shapes. Responses remain disjoint.
        for key, media, union in (("request", request, "anyOf"), ("response", response, "oneOf")):
            self.assertCountEqual(media["schema"][union], [v[key] for v in mapping.values()])
        for kind, schema in (("preflop_drill", "PreflopDrill"), ("hu_jam", "HuJam")):
            self.assertEqual(resolve(mapping[kind]["request"]["$ref"]), SCHEMAS[schema])
            self.assertEqual(resolve(mapping[kind]["response"]["$ref"]), SCHEMAS[schema + "Result"])
            self.assertFalse(SCHEMAS[schema]["additionalProperties"])
            self.assertCountEqual(SCHEMAS[schema]["oneOf"], [{"required":["buy_in"]}, {"required":["stacks"]}])
            self.assertFalse(SCHEMAS[schema + "Result"]["additionalProperties"])
            example = ROOT / "sdk" / "examples" / (kind.replace("_", "-") + ".json")
            self.assertEqual(request["examples"][kind]["value"], json.loads(example.read_text("utf-8")))
        for table in ("shove", "call"):
            rows = SCHEMAS["HuJamResult"]["properties"][table]
            self.assertEqual((rows["minItems"], rows["maxItems"]), (169, 169))
            self.assertEqual(resolve(rows["items"]["$ref"]), SCHEMAS["HuJamRow"])
        self.assertEqual(request["examples"]["book_meta"]["value"], {})
        self.assertEqual(SCHEMAS["BookFlop"]["minItems"], 3)
        self.assertEqual(SCHEMAS["BookFlop"]["maxItems"], 3)
        self.assertEqual(SCHEMAS["BookReach"]["maxItems"], 1176)
        self.assertEqual(SCHEMAS["BookResult"]["properties"]["table"]["minItems"], 169)
        self.assertTrue({"projection", "actors", "actions", "legal"} <= set(SCHEMAS["BookResult"]["required"]))
        self.assertFalse(SCHEMAS["Suggest"]["properties"]["use_book"]["default"])
        self.assertCountEqual(SCHEMAS["Suggest"]["not"]["required"], ["use_book", "job"])
        self.assertEqual(SCHEMAS["Suggest"]["properties"]["include_to"]["minimum"], 1)
        self.assertFalse(SCHEMAS["Suggest"]["properties"]["conditioned"]["default"])
        self.assertEqual(SCHEMAS["Suggest"]["dependentSchemas"]["job"]["not"]["anyOf"],
                         [{"required": ["include_to"]}, {"required": ["conditioned"],
                           "properties": {"conditioned": {"const": True}}}, {"required": ["range_model"]}])
        self.assertTrue({"book_version", "book_action"} <= SCHEMAS["Advice"]["properties"].keys())
        room = (SERVER / "src/room.rs").read_text("utf-8")
        kinds = json.loads(re.search(r"const KINDS: .*? = (\[.*?\]);", room)[1])
        self.assertIn("hybrid", kinds)
        self.assertCountEqual(SCHEMAS["NewTable"]["properties"]["bot_kind"]["enum"], kinds)
        self.assertCountEqual(SCHEMAS["Command"]["properties"]["kind"]["enum"], [*kinds, None])
        for name in ("Player", "HandSeat"):
            self.assertCountEqual(SCHEMAS[name]["properties"]["kind"]["enum"], ["human", *kinds])
        for field in ("kind", "baseline"):
            self.assertCountEqual(SCHEMAS["Match"]["properties"][field]["enum"], set(kinds) - {"search"})

    def test_replace_bots(self):
        command = SCHEMAS["Command"]
        fields = command["properties"]
        self.assertIn("replace_bots", fields["action"]["enum"])
        self.assertNotIn("default", fields["kind"])
        for key in ("seat", "kind", "to"):
            self.assertIn("null", fields[key]["type"])
        rules = {rule["if"]["properties"]["action"]["const"]: rule["then"]
                 for rule in command["allOf"] if "const" in rule["if"]["properties"]["action"]}
        self.assertEqual(rules["add_bot"]["properties"]["kind"]["default"], "steady")
        self.assertEqual(rules["replace_bots"]["required"], ["buy_in"])
        replace = rules["replace_bots"]["properties"]
        self.assertFalse(replace["review"]["const"])
        self.assertCountEqual(replace["to"]["enum"], [0, None])
        self.assertNotIn("kind", replace)
        self.assertNotIn("seat", replace)

    def test_practice_library(self):
        catalog = "/study/practice-library"
        def ref(path, method, status):
            return PATHS[path][method]["responses"][status]["content"][JSON]["schema"]["$ref"]

        self.assertEqual(ref(catalog, "get", "200"), "#/components/schemas/PracticeLibrary")
        self.assertEqual(ref("/jobs/{id}/practice", "post", "200"), "#/components/schemas/PracticeEntry")
        self.assertEqual(ref(catalog + "/open", "post", "202"), "#/components/schemas/PracticeOpened")
        self.assertEqual(ref(catalog + "/flop", "post", "200"), "#/components/schemas/PracticeFlopResult")
        self.assertIn("410", PATHS[catalog + "/flop"]["post"]["responses"])
        listing = SCHEMAS["PracticeLibrary"]
        self.assertEqual(listing["properties"]["entries"]["items"]["$ref"],
                         "#/components/schemas/PracticeEntry")
        self.assertEqual(listing["then"]["properties"]["entries"]["maxItems"], 0)
        for name in ("PracticeLibrary", "PracticeEntry", "PracticeSave", "PracticeFlopResult", "PracticeOpened"):
            self.assertFalse(SCHEMAS[name]["additionalProperties"])
            self.assertCountEqual(SCHEMAS[name]["required"], SCHEMAS[name]["properties"])
        self.assertCountEqual(SCHEMAS["PracticeEntry"]["required"],
                              "entry line board oop ip pot stack iterations bytes mean_gap_pct".split())
        for path, model in (("/jobs/{id}/practice", "PracticeSave"), (catalog + "/open", "PracticeOpen"),
                            (catalog + "/flop", "PracticeFlop")):
            op = PATHS[path]["post"]
            self.assertEqual(op["requestBody"]["content"][JSON]["schema"]["$ref"],
                             "#/components/schemas/" + model)
            self.assertTrue({"403", "404", "409", "422"} <= op["responses"].keys())
        selector = SCHEMAS["PracticeOpen"]
        self.assertFalse(selector["additionalProperties"])
        self.assertEqual(selector["required"], ["entry"])
        self.assertEqual(selector["oneOf"], [
            {"required": ["request"], "properties": {"line": False, "runout": False}},
            {"required": ["line", "runout"], "properties": {"request": False}}])
        flop = SCHEMAS["PracticeFlop"]
        self.assertEqual(flop["$ref"], "#/components/schemas/PracticeOpen")
        self.assertEqual(flop["properties"]["runout"]["maxItems"], 0)
        self.assertEqual(flop["properties"]["request"]["properties"]["export_runout"]["maxItems"], 0)
        request = resolve(selector["properties"]["request"]["$ref"])
        self.assertEqual(request["$ref"], "#/components/schemas/Solve")
        self.assertCountEqual(request["required"], ["export_runout", "large_tree", "save_checkpoint",
                                                    "min_bet", "raises", "max_raises", "allow_all_in"])
        for field in ("large_tree", "save_checkpoint"):
            self.assertIs(request["properties"][field]["const"], True)
        for key, constant in dict(bets=[50], raises=[], max_raises=0, allow_all_in=False).items():
            self.assertEqual(request["properties"][key]["const"], constant)
        self.assertCountEqual(SCHEMAS["PracticeOpened"]["required"], ["id", "opened_at", "request"])
        self.assertCountEqual(SCHEMAS["PracticeFlopResult"]["required"], ["result", "request"])
        delete = PATHS[catalog + "/{entry}"]["delete"]
        self.assertEqual(delete["parameters"][0]["schema"], SCHEMAS["PracticeOpen"]["properties"]["entry"])
        reply = delete["responses"]["200"]["content"][JSON]["schema"]
        self.assertEqual(reply["required"], ["deleted"])
        self.assertIs(reply["properties"]["deleted"]["const"], True)
        self.assertEqual(SCHEMAS["PracticeId"]["pattern"], "^[0-9a-f]{32}$")
        line = SCHEMAS["PracticeLine"]
        self.assertEqual(line["maxLength"], 2048)
        example = "b2-9-4-6-1-2-200-0-5-13-Js8h4c-rrbook-1-a"
        for suffix in ("", "~m13.33,75.70.1.0", "~m13...0.1!4...0.1!5...0.1"):
            self.assertRegex(example + suffix, line["pattern"])
        for invalid in (example.replace("b2-", "b1-"), example + "/path", example.replace("4c-", "4x-")):
            self.assertNotRegex(invalid, line["pattern"])

    def test_practice_view_and_index(self):
        for path, model, response in (
                ("/study/practice-library/view", "PracticeView", "PracticeViewResult"),
                ("/jobs/{id}/practice-index", "PracticeIndex", "PracticeIndexed")):
            op = PATHS[path]["post"]
            self.assertEqual(op["requestBody"]["content"][JSON]["schema"]["$ref"],
                             "#/components/schemas/" + model)
            self.assertEqual(op["responses"]["200"]["content"][JSON]["schema"]["$ref"],
                             "#/components/schemas/" + response)
            self.assertNotIn("202", op["responses"])
            self.assertTrue({"403", "404", "422"} <= op["responses"].keys())
        view = PATHS["/study/practice-library/view"]["post"]
        self.assertTrue({"409", "410"} <= view["responses"].keys())
        body = SCHEMAS["PracticeView"]
        self.assertEqual(body["$ref"], "#/components/schemas/PracticeOpen")
        result = SCHEMAS["PracticeViewResult"]["properties"]
        for runout in (body["properties"]["runout"], body["properties"]["request"]["properties"]["export_runout"],
                       result["request"]["properties"]["export_runout"]):
            self.assertEqual((runout["minItems"], runout["maxItems"]), (1, 2))
        self.assertEqual(result["request"]["$ref"], "#/components/schemas/PracticeRequest")
        self.assertEqual(result["result"]["$ref"], "#/components/schemas/SolveResult")
        self.assertEqual(result["io"]["$ref"], "#/components/schemas/PracticeViewIO")
        for schema, keys in (("PracticeViewResult", ("request", "result", "io")),
                             ("PracticeViewIO", ("archive_bytes", "read_bytes", "spans")),
                             ("PracticeIndex", ("entry", "line")), ("PracticeIndexed", ("indexed", "bytes"))):
            self.assertFalse(SCHEMAS[schema]["additionalProperties"])
            self.assertCountEqual(SCHEMAS[schema]["required"], keys)
            self.assertCountEqual(SCHEMAS[schema]["properties"], keys)
        self.assertIs(SCHEMAS["PracticeIndexed"]["properties"]["indexed"]["const"], True)
        for field in SCHEMAS["PracticeViewIO"]["properties"].values():
            self.assertEqual(field["type"], "integer")
            self.assertEqual(field["minimum"], 1)

    def test_sweep_contract(self):
        for source, request, response in (
                ("/study/practice-pack", "PracticeSweep", "PracticePackSweepResult"),
                ("/study/practice-library", "PracticeSweep", "PracticeSweepResult"),
                ("/jobs/{id}", "Sweep", "JobSweepResult")):
            op = PATHS[source + "/sweep"]["post"]
            self.assertEqual(op["x-roles"], PATHS[source + "/view"]["post"]["x-roles"])
            self.assertEqual(op["requestBody"]["content"][JSON]["schema"]["$ref"],
                             "#/components/schemas/" + request)
            self.assertEqual(op["responses"]["200"]["content"][JSON]["schema"]["$ref"],
                             "#/components/schemas/" + response)
            self.assertTrue({"404", "409", "422", "429", "500"} <= op["responses"].keys())
            self.assertNotIn("202", op["responses"])
            self.assertEqual("410" in op["responses"], source != "/study/practice-pack")
            self.assertEqual("io" in SCHEMAS[response]["required"], request == "PracticeSweep")
            self.assertEqual(SCHEMAS[response]["properties"]["result"]["$ref"],
                             "#/components/schemas/SweepResult")
        for name in ("Sweep", "PracticeSweep", "SweepResult", "SweepNode", "SweepAction"):
            fields = SCHEMAS[name]
            self.assertFalse(fields["additionalProperties"])
            self.assertCountEqual(fields["properties"], fields["required"])
        self.assertEqual(SCHEMAS["Sweep"]["properties"]["runout"]["maxItems"], 1)
        path = SCHEMAS["Sweep"]["properties"]["path"]
        self.assertEqual((path["minItems"], path["maxItems"]), (2, 32))
        self.assertEqual((path["items"]["minimum"], path["items"]["maximum"]), (0, 10))
        self.assertEqual(SCHEMAS["SweepNode"]["properties"]["combos"]["$ref"],
                         "#/components/schemas/Node/properties/combos")

    def test_solver_transport(self):
        solver = SCHEMAS["Solve"]["properties"]
        self.assertCountEqual(solver["backend"]["enum"], ("cpu", "cuda", "auto"))
        self.assertEqual(solver["backend"]["default"], "cpu")
        self.assertFalse(solver["save_checkpoint"]["default"])
        self.assertFalse(solver["large_tree"]["default"])
        self.assertNotIn("high_memory", solver)
        self.assertEqual(SCHEMAS["Job"]["properties"]["checkpoint_bytes"]["maximum"], 10 << 30)
        health = PATHS["/health"]["get"]["responses"]["200"]["content"][JSON]["schema"]
        self.assertTrue(health["properties"]["high_memory"]["const"])
        self.assertEqual(health["dependentRequired"]["high_memory"], ["workstation"])
        self.assertTrue({"gpu", "backend", "nodes", "gap"} <= set(SCHEMAS["SolveResult"]["required"]))
        fields = {"checkpoint_ready", "checkpoint_bytes", "checkpoint_iteration", "resumed_from",
                  "opened_at", "indexed_view", "view_index_bytes"}
        self.assertTrue(fields <= set(SCHEMAS["Job"]["required"]))
        opened = PATHS["/jobs/checkpoint-open"]["post"]
        self.assertEqual(opened["x-roles"], PATHS["/jobs/checkpoint-view"]["post"]["x-roles"])
        self.assertTrue(opened["parameters"][0]["allowEmptyValue"])
        result = resolve(opened["responses"]["202"]["content"][JSON]["schema"]["$ref"])
        self.assertCountEqual(result["required"], ["id", "request", "opened_at", "goal_met"])
        for path in ("/jobs/resume", "/jobs/checkpoint-info", "/jobs/checkpoint-view", "/jobs/checkpoint-open"):
            op = PATHS[path]["post"]
            self.assertEqual(op["x-workstation-max-body-bytes"], 3456 << 20)
            self.assertEqual(op["x-high-memory-max-body-bytes"], 10 << 30)
            self.assertEqual(set(op["requestBody"]["content"]), {BINARY})
            self.assertTrue({"400", "408", "413", "422", "429"} <= op["responses"].keys())
            for code in ("400", "408"):
                response = resolve(op["responses"][code]["$ref"])
                self.assertEqual(response["content"][JSON]["schema"]["$ref"], "#/components/schemas/Error")
        resume = PATHS["/jobs/resume"]["post"]
        local = PATHS["/jobs/{id}/resume"]["post"]
        self.assertEqual(local["responses"]["202"]["content"], resume["responses"]["202"]["content"])
        self.assertEqual(local["requestBody"]["content"][JSON]["schema"]["required"], ["iterations"])
        self.assertTrue({"202", "409"} <= resume["responses"].keys())
        param, backend = resume["parameters"]
        self.assertEqual((backend["in"], backend["name"], backend.get("required", False)),
                         ("query", "backend", False))
        body = local["requestBody"]["content"][JSON]["schema"]
        self.assertFalse(body["additionalProperties"])
        self.assertEqual(body["properties"]["backend"], backend["schema"])
        self.assertEqual(resolve(backend["schema"]["$ref"])["enum"], ["cpu", "cuda", "auto"])
        self.assertEqual((param["in"], param["name"], param["required"]), ("query", "iterations", True))
        self.assertEqual(param["schema"]["maximum"], 20000)
        download = PATHS["/jobs/{id}/checkpoint"]["get"]["responses"]
        self.assertEqual(set(download["200"]["content"]), {BINARY})
        self.assertTrue({"404", "409"} <= download.keys())


@unittest.skipUnless(os.environ.get("POKERLAB_BIN") or os.environ.get("POKERLAB_URL"),
                     "Set POKERLAB_BIN or POKERLAB_URL for live HTTP examples")
class Examples(rooms.Rooms):
    test_bot = test_river = test_room = None

    def check_policy_fields(self, result, name):
        schema = SCHEMAS[name]
        fields = set(schema["required"])
        if "policy_source" in result:
            source = schema["properties"]["policy_source"]
            if "$ref" in source:
                source = resolve(source["$ref"])
            self.assertEqual(result["policy_source"], source["const"])
            catalog = self.adaptive_request("study/preflop_library", {})
            self.assertGreater(catalog["count"], 0)
            self.assertEqual(result["training_seed"], catalog["training_seed"])
            self.assertEqual(result["train_samples"], catalog["train_samples"])
            fields.add("policy_source")
        self.assertCountEqual(result, fields)

    def adaptive_request(self, path, query, status=200):
        # Axum type errors can arrive as plain text. Study validation errors
        # use the JSON form. Both are documented by InvalidInput.
        request = urllib.request.Request(self.url + "/api/" + path, data=json.dumps(query).encode(),
                                         headers={"Content-Type": "application/json"})
        try:
            reply = self.transport.open(request, timeout=240 if query.get("branch_check") is True else 40)
        except urllib.error.HTTPError as error:
            reply = error
        with reply:
            self.assertEqual(reply.status, status)
            if status == 422:
                invalid = SPEC["components"]["responses"]["InvalidInput"]["content"]
                self.assertIn(reply.headers.get_content_type(), invalid)
                self.assertTrue(reply.read())
                return
            return json.load(reply)

    def test_review_robust_on_original_preflop_history(self):
        q = json.loads((ROOT / "sdk/examples/review-robust.json").read_text("utf-8"))
        path = "study/review"
        for change in (dict(robust=None), dict(robust="true"), dict(robust=1), dict(adaptive=False),
                       dict(stress=True), dict(optimize_sizes=True), dict(range_samples=256),
                       dict(max_samples=7), dict(precision_samples=32768)):
            with self.subTest(change=change):
                self.adaptive_request(path, dict(q, **change), 422)
        self.adaptive_request(path, {k:v for k,v in q.items() if k != "adaptive"}, 422)
        # Legal flop in the same hand, not a malformed street transition.
        history = q["history"] + [dict(street="preflop", seat=i, action="call", to=0) for i in (1, 2)]
        flop = dict(q, history=history, board=["2s", "7h", "9c"], include_to=[])
        self.assertTrue(self.adaptive_request(path, dict(flop, robust=False))["review_ready"])
        self.adaptive_request(path, flop, 422)
        baseline = self.adaptive_request(path, dict(q, robust=False))
        self.assertNotIn("robust", baseline)
        report = self.adaptive_request(path, q)
        self.assertTrue(report["review_ready"])
        self.assertEqual(report["samples"], q["max_samples"])
        self.assertEqual(report["position"]["actor"], q["viewer"])
        self.assertEqual(report["position"]["street"], "preflop")
        self.assertNotIn("adaptive_error", report)
        self.assertFalse({"range_eval", "sizing", "jam_check"} & report.keys())
        for key in ("position", "actions", "explanation"):
            self.assertEqual(report[key], baseline[key])
        for key in ("actions", "table"):
            self.assertEqual(report["adaptive"][key], baseline["adaptive"][key])
        menu = [dict(action=a["action"], to=a["to"]) for a in report["actions"]]
        self.assertGreater(len(menu), 7)  # Longer than preflop_drill's menu.
        self.check_adaptive(report["adaptive"], menu, q, "KQo")
        model = report["robust"]
        self.check_robust_model(model, q, len(menu))
        self.assertEqual(model["representative_indices"], report["adaptive"]["representative_indices"])
        self.assertEqual(model["profiles"][0]["frequencies"],
                         [a["frequency"] for a in report["adaptive"]["actions"]])
        jam = menu.index(dict(action="all_in", to=0))
        for amount in (37, 39):
            i = menu.index(dict(action="raise_to", to=amount))
            self.assertEqual(model["representative_indices"][i], jam)

    def test_review_range_uses_the_same_decision(self):
        query = json.loads((ROOT / "sdk/examples/review-adaptive.json").read_text("utf-8"))
        path = "study/review"
        q = dict(query, range_samples=256, training_seed=97086, include_to=[7, 9, 13])
        for change in (dict(range_samples=None), dict(range_samples=True), dict(range_samples=512),
                       dict(range_samples=0), dict(range_samples=4097), dict(adaptive=False),
                       dict(stress=True), dict(optimize_sizes=True), dict(board=["As", "Kh", "Qd"])):
            self.adaptive_request(path, dict(q, **change), 422)
        base = self.adaptive_request(path, {k: v for k, v in q.items() if k != "range_samples"})
        self.assertNotIn("range_eval", base)
        response = self.adaptive_request(path, q)
        self.assertEqual(response["position"], base["position"])
        for key in ("actions", "table"):
            self.assertEqual(response["adaptive"][key], base["adaptive"][key])
        report = response["range_eval"]
        self.check_policy_fields(report, "PreflopRangeEvaluation")
        self.assertEqual((report["training_seed"], report["seed"], report["samples_per_class"]), (97086, 42, 256))
        self.assertTrue({7, 9, 13} <= {a["to"] for a in base["adaptive"]["actions"]})
        table = {r["class"]: r for r in report["table"]}
        self.assertEqual(len(table), 169)
        self.assertAlmostEqual(sum(r["reach"] for r in table.values()), 1)
        for row in base["adaptive"]["table"]:
            r = table[row["class"]]
            self.assertEqual(r["frequencies"], row["frequencies"])
            self.assertEqual(len(r["ev"]), len(base["adaptive"]["actions"]))
            self.assertAlmostEqual(sum(p*v for p,v in zip(r["frequencies"], r["ev"])), r["mix_ev"])
        # Changing the player's private cards affects single-hand EV but
        # never the public range; even the action order must be reproducible.
        second = self.adaptive_request(path, dict(q, hole=["2s", "2c"]))
        actions = lambda obj: [(a["action"], a["to"]) for a in obj["adaptive"]["actions"]]
        self.assertEqual(actions(response), actions(second))
        self.assertEqual(second["range_eval"]["table"], report["table"])
        self.assertNotEqual(second["adaptive"]["actions"], response["adaptive"]["actions"])

    def test_preflop_equivalent_amounts(self):
        common = dict(sb=5, bb=10, ante=0, stacks=[1000, 50, 50], history=[],
                      adaptive=True, seed=42, training_seed=120)
        review = dict(common, button=0, viewer=0, board=[], hole=["8d", "4c"],
                      rake_bps=0, rake_cap=0, max_samples=128)
        drill = dict(common, players=3, hero="8d4c")
        custom = dict(action="raise_to", to=57)

        def verify(out, query, cap, matrix=None):
            actions = out["choices"] if "choices" in out else out["actions"]
            model = out["adaptive"]
            self.check_adaptive(model, actions, query, "84o")
            jam = next(i for i, a in enumerate(actions) if a["action"] == "all_in")
            aliases = [i for i, a in enumerate(actions) if a["action"] == "raise_to" and a["to"] >= cap]
            expected = [jam if i in aliases else i for i in range(len(actions))]
            self.assertEqual(model["representative_indices"], expected)
            for i in aliases:
                row, target = model["actions"][i], model["actions"][jam]
                self.assertEqual(row["frequency"], 0)
                for key in ("ev", "se", "breakdown", "all_fold_frequency", "difference_se", "difference_loo"):
                    self.assertEqual(row[key], target[key])
                self.assertEqual(row["difference_se"][jam], 0)
                self.assertEqual(row["difference_loo"][jam], [0, 0])
            if matrix is None:
                return
            self.check_policy_fields(matrix, "PreflopRangeEvaluation")
            self.assertEqual(matrix["representative_indices"], expected)
            self.assertEqual(matrix["adjustment_per_class"], model["adjustment_per_class"])
            self.assertAlmostEqual(sum(matrix["frequencies"]), 1)
            for i in aliases:
                self.assertEqual(matrix["ev"][i], matrix["ev"][jam])
                self.assertEqual(matrix["frequencies"][i], 0)
            for row, fitted in zip(matrix["table"], model["table"], strict=True):
                self.assertCountEqual(row, SCHEMAS["PreflopRangeRow"]["required"])
                for key in ("class", "frequencies", "before_adjustment"):
                    self.assertEqual(row[key], fitted[key])
                self.assertAlmostEqual(sum(p * v for p, v in zip(row["frequencies"], row["ev"], strict=True)),
                                       row["mix_ev"])
                for i in aliases:
                    self.assertEqual(row["frequencies"][i], 0)
                    if row["before_adjustment"] is not None:
                        self.assertEqual(row["before_adjustment"][i], 0)
                    for key in ("ev", "se", "difference_se"):
                        self.assertEqual(row[key][i], row[key][jam])
                    self.assertTrue(all(axis[i] == axis[jam] for axis in row["difference_se"]))

        # Both opponents can reach 50. At 49, a player still has a chip
        # left. Compare the same fit without any redundant custom amounts.
        amounts = [49, 50, 51, 60, 70, 100, 200]
        result = self.adaptive_request("study/review", dict(review, include_to=amounts, range_samples=256))
        self.assertTrue(set(amounts) <= {a["to"] for a in result["actions"]})
        verify(result, review, 50, result["range_eval"])
        distinct = self.adaptive_request("study/review", dict(review, include_to=[49]))
        self.assertEqual(distinct["adaptive"]["representative_indices"],
                         list(range(len(distinct["actions"]))))
        canonical = {(a["action"], a["to"]): a for i, a in enumerate(result["adaptive"]["actions"])
                     if result["adaptive"]["representative_indices"][i] == i}
        self.assertEqual(len(canonical), len(distinct["actions"]))
        for compact in distinct["adaptive"]["actions"]:
            row = canonical[(compact["action"], compact["to"])]
            for key in ("action", "to", "frequency", "ev", "se", "breakdown"):
                self.assertEqual(row[key], compact[key])

        # The learner's exact amount and an earlier pinned amount both
        # survive in the UI menu, even when the strategy belongs to jam.
        path = "study/preflop_drill"
        for cap in (50, 58):
            q = dict(drill, stacks=[1000, 50, cap], include_to=50, answer=custom, max_samples=128)
            result = self.adaptive_request(path, q)
            self.assertEqual(result["answer"], custom)
            self.assertIn(custom, result["choices"])
            self.assertIn(dict(action="raise_to", to=50), result["choices"])
            verify(result, q, cap)

        # When all listed raises cover the table, the trained game has
        # only fold, call and jam. No opening adjustment is applicable.
        short = dict(drill, stacks=[1000, 15, 20], include_to=57)
        q = dict(short, answer=custom, max_samples=128)
        answered = self.adaptive_request(path, q)
        inspection = self.adaptive_request(path, dict(short, inspect=True, range_samples=256))
        self.assertEqual(inspection["choices"], answered["choices"])
        self.assertEqual(inspection["range_eval"]["adjustment_per_class"], 0)
        verify(answered, q, 20, inspection["range_eval"])

    def test_preflop_conditional_deal(self):
        path = "study/preflop_drill"
        q = dict(players=2, sb=3, bb=7, stacks=[431, 572], deal_seed=3,
                 history=[dict(action="raise_to", to=18), dict(action="raise_to", to=59)])
        before = self.adaptive_request(path, q)
        self.assertCountEqual(before, ["hero", "actors", "position", "choices"])
        self.assertEqual(before["actors"], [0, 1])
        self.assertEqual(before["position"]["actor"], 0)
        self.assertRegex(before["hero"], r"^(?:[AKQJT2-9][shdc]){2}$")
        self.assertNotEqual(before["hero"][:2], before["hero"][2:])
        self.assertFalse(any("cards" in seat for seat in before["position"]["seats"]))
        self.assertEqual(self.adaptive_request(path, dict(q, seed=9527)), before)
        fixed = dict(q, hero=before["hero"])
        del fixed["deal_seed"]
        self.assertEqual(self.adaptive_request(path, fixed), before)
        result = self.adaptive_request(path, dict(fixed, answer=dict(action="call"), max_samples=128))
        self.assertEqual(result["hero"], before["hero"])
        self.assertEqual(result["position"], before["position"])
        for change in (dict(hero=None), dict(hero="AsKh"), dict(deal_seed=None),
                       dict(deal_seed=-1), dict(deal_seed=2**53), dict(deal_seed=True),
                       dict(inspect=True), dict(answer=dict(action="call"))):
            self.adaptive_request(path, dict(q, **change), 422)

    def test_preflop_range_estimates(self):
        path = "study/preflop_drill"
        q = json.loads((ROOT / "sdk/examples/preflop-range.json").read_text("utf-8"))
        for change in (dict(inspection=True), dict(inspect=False), dict(adaptive=False),
                       dict(answer=dict(action="fold")), dict(max_samples=128),
                       dict(range_samples=0), dict(range_samples=None), dict(range_samples=512),
                       dict(range_samples=4097), dict(stress=True), dict(table=True), dict(budget_ms=100)):
            self.adaptive_request(path, dict(q, **change), 422)
        result = self.adaptive_request(path, q)
        self.assertCountEqual(result, ["hero", "actors", "position", "choices", "inspected", "range_eval"])
        self.assertIn(dict(action="raise_to", to=19), result["choices"])
        r = result["range_eval"]
        self.check_policy_fields(r, "PreflopRangeEvaluation")
        self.assertEqual(r["adjustment_per_class"], 256)
        self.assertEqual((r["samples_per_class"], r["training_seed"], r["reach_samples"]), (256, 42, 8192))
        table = r["table"]
        self.assertEqual(len(table), 169)
        self.assertEqual(len({x["class"] for x in table}), 169)
        self.assertAlmostEqual(sum(x["reach"] for x in table), 1)
        self.assertAlmostEqual(sum(x["reach"] * x["mix_ev"] for x in table), r["mix_ev"])
        n = len(result["choices"])
        for i in range(n):
            for metric in ("ev", "frequencies"):
                self.assertAlmostEqual(sum(x["reach"] * x[metric][i] for x in table), r[metric][i])
        for row in table:
            self.assertCountEqual(row, SCHEMAS["PreflopRangeRow"]["required"])
            self.check_adjustment(row, True)
            self.assertAlmostEqual(sum(row["frequencies"]), 1)
            self.assertAlmostEqual(sum(p * v for p, v in zip(row["frequencies"], row["ev"])), row["mix_ev"])
            self.assertEqual(row["ev"][0], 0)
            for i in range(n):
                self.assertEqual(row["difference_se"][i][0], row["se"][i])
                for j in range(n):
                    self.assertEqual(row["difference_se"][i][j], row["difference_se"][j][i])
        r.pop("elapsed_ms")
        other = self.adaptive_request(path, dict(q, hero="3d2c"))["range_eval"]
        other.pop("elapsed_ms")
        self.assertEqual(r, other)

    def test_preflop_precision_validation(self):
        path = "study/preflop_drill"
        query = json.loads((ROOT / "sdk/examples/preflop-precision.json").read_text("utf-8"))
        for value in [None, True, "32768", 32768.5, 0, 10000, 32769, 131071, 131073]:
            with self.subTest(samples=value):
                self.adaptive_request(path, dict(query, precision_samples=value), 422)
        for field in ("hero", "inspect", "adaptive"):
            self.adaptive_request(path, {k: v for k, v in query.items() if k != field}, 422)
        for change in (dict(answer=dict(action="call")), dict(deal_seed=42), dict(range_samples=256),
                       dict(max_samples=256), dict(budget_ms=10), dict(table=True), dict(stress=True),
                       dict(adaptive=False), dict(inspect=False), dict(training_seed=2**53)):
            with self.subTest(change=change):
                self.adaptive_request(path, dict(query, **change), 422)
        question = {k:v for k,v in query.items() if k != "hero"}
        self.adaptive_request(path, dict(question, deal_seed=42), 422)
        normal = {k:v for k,v in query.items() if k != "precision_samples"}
        self.adaptive_request(path, dict(normal, max_samples=32768), 422)

    def check_precision(self, result, q, ordinary):
        self.assertCountEqual(result, ["hero", "actors", "position", "choices", "inspected", "precision"])
        self.assertIs(result["inspected"], True)
        for field in ("hero", "actors", "position", "choices"):
            self.assertEqual(result[field], ordinary[field])
        model = result["precision"]
        self.check_adaptive(model, result["choices"], q, "AKo", precision=True)
        for field in ("table", "train_samples", "adjustment_per_class", "representative_indices"):
            self.assertEqual(model[field], ordinary["adaptive"][field])
        rows = model["actions"]
        n = len(rows)
        self.assertEqual(len(model["vs_mix_se"]), n)
        self.assertEqual(len(model["halves"]), 2)
        freq = [a["frequency"] for a in rows]
        self.assertAlmostEqual(model["mix_ev"], math.fsum(a["ev"]*a["frequency"] for a in rows))
        # Half the expected pairwise difference variance is the term
        # subtracted from the weighted action variances in Var(sum p_i X_i).
        spread = [math.fsum(w*s*s for w,s in zip(freq, a["difference_se"], strict=True)) for a in rows]
        dispersion = math.fsum(w*v for w,v in zip(freq, spread)) / 2
        mixed = math.fsum(a["frequency"] * a["se"]**2 for a in rows) - dispersion
        self.assertGreaterEqual(model["mix_se"], 0)
        self.assertAlmostEqual(model["mix_se"]**2, mixed, places=10)
        for i, se in enumerate(model["vs_mix_se"]):
            self.assertGreaterEqual(se, 0)
            self.assertAlmostEqual(se**2, spread[i] - dispersion, places=10)
            rep = model["representative_indices"][i]
            self.assertEqual(se, model["vs_mix_se"][rep])
            if rep != i:
                self.assertEqual(rows[i]["frequency"], 0)
                for field in ("ev", "se", "difference_se", "switch_to", "breakdown"):
                    self.assertEqual(rows[i][field], rows[rep][field])
        for half in model["halves"]:
            self.assertCountEqual(half, SCHEMAS["PreflopPrecisionHalf"]["required"])
            for field in ("ev", "se", "difference_se"):
                self.assertEqual(len(half[field]), n)
            self.assertAlmostEqual(half["mix_ev"], math.fsum(p*x for p,x in zip(freq, half["ev"])))
            for i, rep in enumerate(model["representative_indices"]):
                for field in ("ev", "se", "difference_se"):
                    self.assertEqual(half[field][i], half[field][rep])
                self.assertGreaterEqual(half["se"][i], 0)
                self.assertEqual(len(half["difference_se"][i]), n)
                self.assertEqual(half["difference_se"][i][i], 0)
                for j, s in enumerate(half["difference_se"][i]):
                    self.assertGreaterEqual(s, 0)
                    self.assertEqual(s, half["difference_se"][j][i])

        # Independently pool both equal-sized halves, including the
        # between-half sum of squares, for every action and every pair.
        m = model["samples"] // 2
        def pooled_se(x, y, sx, sy):
            ss = m*(m-1)*(sx*sx+sy*sy) + m*(x-y)**2/2
            return math.sqrt(ss / (2*m*(2*m-1)))
        a,b = model["halves"]
        self.assertAlmostEqual((a["mix_ev"]+b["mix_ev"])/2, model["mix_ev"])
        for i, row in enumerate(rows):
            x, y = a["ev"][i], b["ev"][i]
            self.assertAlmostEqual(row["ev"], (x+y)/2)
            self.assertAlmostEqual(row["se"], pooled_se(x, y, a["se"][i], b["se"][i]), places=10)
            for j, s in enumerate(row["difference_se"]):
                expected = pooled_se(x-a["ev"][j], y-b["ev"][j],
                                     a["difference_se"][i][j], b["difference_se"][i][j])
                self.assertAlmostEqual(s, expected, places=10)

    def test_preflop_precision_at_both_budgets_and_covered_sizes(self):
        path = "study/preflop_drill"
        q = json.loads((ROOT / "sdk/examples/preflop-precision.json").read_text("utf-8"))
        count = q.pop("precision_samples")
        ordinary = self.adaptive_request(path, dict(q, max_samples=128))
        self.assertIn(dict(action="raise_to", to=19), ordinary["choices"])
        sample = dict(q, precision_samples=count)
        first = self.adaptive_request(path, sample)
        self.check_precision(first, sample, ordinary)
        second = self.adaptive_request(path, sample)
        for result in (first, second):
            result["precision"].pop("elapsed_ms")
        self.assertEqual(first, second)
        # One amount covers both opponents. Re-expand the full precision
        # report including the two half matrices and comparison to the mix.
        short = dict(players=3, sb=5, bb=10, stacks=[1000, 15, 20], include_to=57,
                     hero="AsKd", inspect=True, adaptive=True, seed=71, training_seed=120)
        ordinary = self.adaptive_request(path, dict(short, max_samples=128))
        seen = []
        for count in (32768, 131072):
            sample = dict(short, precision_samples=count)
            result = self.adaptive_request(path, sample)
            self.check_precision(result, sample, ordinary)
            model = result["precision"]
            i = result["choices"].index(dict(action="raise_to", to=57))
            self.assertEqual(result["choices"][model["representative_indices"][i]]["action"], "all_in")
            self.assertEqual(model["actions"][0]["breakdown"]["outcomes"][0]["count"], count)
            seen.append(model)
        self.assertNotEqual(seen[0]["halves"][0]["ev"], seen[1]["halves"][0]["ev"])

    def test_preflop_robust_validation(self):
        path = "study/preflop_drill"
        query = json.loads((ROOT / "sdk/examples/preflop-robust.json").read_text("utf-8"))
        for key in ("hero", "inspect", "adaptive"):
            self.adaptive_request(path, {k: v for k, v in query.items() if k != key}, 422)
        for change in (dict(robust=None), dict(robust="true"), dict(robust=1), dict(robust=0),
                       dict(precision_samples=32768), dict(answer=dict(action="fold")), dict(table=True),
                       dict(range_samples=256), dict(deal_seed=42), dict(budget_ms=500), dict(max_samples=128),
                       dict(inspect=False), dict(adaptive=False), dict(stress=True), dict(seed=2**53)):
            with self.subTest(change=change):
                self.adaptive_request(path, dict(query, **change), 422)
        question = {k: v for k, v in query.items() if k not in ("inspect", "robust")}
        self.assertEqual(self.adaptive_request(path, dict(question, robust=False)),
                         self.adaptive_request(path, question))

    def check_robust(self, result, query):
        fields = ["hero", "actors", "position", "choices", "inspected", "robust"]
        if query.get("branch_check"):
            fields.append("branch_check")
        self.assertCountEqual(result, fields)
        self.assertIs(result["inspected"], True)
        self.check_robust_model(result["robust"], query, len(result["choices"]))
        if query.get("branch_check"):
            self.check_robust_model(result["branch_check"], query, len(result["choices"]), result["robust"])

    def check_robust_model(self, model, query, n, baseline=None):
        paired = baseline is not None
        size = 6 if paired else 3
        schema = "PreflopBranchCheck" if paired else "PreflopRobust"
        self.assertCountEqual(model, SCHEMAS[schema]["required"])
        self.assertEqual(model["method"], "preflop_branch_minimax" if paired else "preflop_minimax_regret")
        self.assertEqual((model["selection_samples"], model["validation_samples"]), (32768, 131072))
        self.assertEqual(model["seed"], query.get("seed", 42))
        self.assertEqual(model["training_seed"], query.get("training_seed", model["seed"]))
        self.assertTrue(math.isfinite(model["elapsed_ms"]) and model["elapsed_ms"] >= 0)
        reps = model["representative_indices"]
        self.assertEqual(len(reps), n)
        self.assertTrue(all(type(r) is int and 0 <= r < n and reps[r] == r for r in reps))

        def probability(v, length):
            self.assertEqual(len(v), length)
            self.assertTrue(all(0 <= x <= 1 for x in v))
            self.assertAlmostEqual(math.fsum(v), 1, places=10)

        def dot(x, y):
            return math.fsum(a*b for a, b in zip(x, y, strict=True))

        strategy = model["strategy"]
        weights = model["model_weights"]
        probability(strategy, n)
        probability(weights, size)
        self.assertEqual(len(model["profiles"]), size)
        losses, validated = [], []
        for i, row in enumerate(model["profiles"]):
            self.assertCountEqual(row, SCHEMAS["PreflopRobustProfile"]["required"])
            self.assertEqual(row["training_seed"], (model["training_seed"] + (i % 3)*0x3c6ef373) % 2**53)
            self.assertEqual(row["seed"], (model["seed"] + (i % 3)*0x9e3779b9) % 2**53)
            if paired and i < 3:
                # The reference fit is identical. Only the policy used to
                # compute the strategy value and its paired errors changes.
                for key in row.keys() - {"strategy_ev", "vs_strategy_se"}:
                    self.assertEqual(row[key], baseline["profiles"][i][key], key)
            probability(row["frequencies"], n)
            self.assertEqual(len(row["response_counts"]), n)
            for j, counts in enumerate(row["response_counts"]):
                self.assertEqual(set(counts), {"decisions", "untrained"})
                self.assertTrue(all(type(v) is int for v in counts.values()))
                self.assertTrue(0 <= counts["untrained"] <= counts["decisions"])
                self.assertEqual(counts, row["response_counts"][model["representative_indices"][j]])
            for k in ("selection_ev", "selection_se", "ev", "se", "vs_strategy_se", "difference_se"):
                self.assertEqual(len(row[k]), n)
                for j, r in enumerate(reps):
                    self.assertEqual(row[k][j], row[k][r])
            matrix = row["difference_se"]
            for j, errors in enumerate(matrix):
                self.assertEqual(len(errors), n)
                self.assertEqual(errors[j], 0)
                self.assertTrue(all(math.isfinite(a) and a >= 0 for a in errors))
                self.assertEqual(errors, [m[j] for m in matrix])
                if reps[j] != j:
                    self.assertEqual((strategy[j], row["frequencies"][j]), (0, 0))
                for k in ("selection_se", "se", "vs_strategy_se"):
                    self.assertTrue(math.isfinite(row[k][j]) and row[k][j] >= 0)
            # Var(X_j - sum pX) from the full matrix of paired differences.
            spread = [dot(strategy, [s*s for s in values]) for values in matrix]
            offset = dot(strategy, spread) * 0.5
            for j in range(n):
                self.assertAlmostEqual(row["vs_strategy_se"][j]**2, spread[j] - offset, places=7)
            self.assertAlmostEqual(row["strategy_ev"], dot(strategy, row["ev"]), places=8)
            selected = row["selection_ev"]
            losses.append([max(selected) - x for x in selected])
            validated.append(max(row["ev"]) - row["strategy_ev"])

        # Primal and dual certificates use the selection batch exclusively.
        primal = max(dot(strategy, row) for row in losses)
        dual = min(dot(weights, column) for column in zip(*losses, strict=True))
        for k, value in [("max_regret", primal), ("lower_bound", dual),
                         ("validated_max_regret", max(validated))]:
            self.assertGreaterEqual(model[k], 0)
            self.assertAlmostEqual(model[k], value, places=7)
        self.assertAlmostEqual(primal, dual, places=7)
        # With positive probability, the corresponding constraint is tight.
        for p, loss in zip(weights, losses, strict=True):
            if p > 1e-8:
                self.assertAlmostEqual(dot(strategy, loss), primal, places=7)
        for p, column in zip(strategy, zip(*losses, strict=True), strict=True):
            if p > 1e-8:
                self.assertAlmostEqual(dot(weights, column), dual, places=7)
        if paired:
            self.assertEqual(reps, baseline["representative_indices"])
            # Score the old three-model strategy on *all six* scenarios.
            # Optimizing the training objective cannot worsen that bound.
            # The separate validation outcome may move in either direction.
            old = baseline["strategy"]
            selected = max(dot(old, loss) for loss in losses)
            checked = max(max(r["ev"]) - dot(old, r["ev"]) for r in model["profiles"])
            self.assertAlmostEqual(model["baseline_max_regret"], selected, places=7)
            self.assertAlmostEqual(model["baseline_validated_max_regret"], checked, places=7)
            self.assertLessEqual(primal, selected + 1e-7)
            self.assertLessEqual(baseline["max_regret"], primal + 1e-7)
            self.assertLessEqual(baseline["validated_max_regret"], checked + 1e-7)

    def test_branch_check_validation(self):
        for endpoint, example in (("study/preflop_drill", "preflop"), ("study/review", "review")):
            q = json.loads((ROOT / f"sdk/examples/{example}-robust.json").read_bytes())
            enabled = dict(q, branch_check=True)
            for change in (dict(branch_check=1), dict(branch_check=None), dict(branch_check="true"),
                           dict(robust=False), dict(adaptive=False), dict(stress=True), dict(range_samples=256)):
                with self.subTest(endpoint=endpoint, change=change):
                    self.adaptive_request(endpoint, dict(enabled, **change), 422)
            self.adaptive_request(endpoint, {k:v for k,v in enabled.items() if k != "robust"}, 422)
            disabled = self.adaptive_request(endpoint, dict(q, branch_check=False, robust=False))
            self.assertNotIn("branch_check", disabled)
            self.assertNotIn("robust", disabled)

        path = "study/preflop_drill"
        q = dict(players=3, stacks=[40, 30, 80], sb=5, bb=10, hero="AsKd", seed=42,
                 adaptive=True, inspect=True, robust=True)
        # A legal shove heads up, an earlier fold, and a call for the whole
        # stack despite two opponents with chips are all ineligible.
        for d in (dict(q, players=2, stacks=[40, 30]), dict(q, history=[dict(action="fold", to=0)]),
                  dict(q, history=[dict(action="raise_to", to=30)])):
            ordinary = self.adaptive_request(path, d)
            self.check_robust(ordinary, d)
            self.adaptive_request(path, dict(d, branch_check=True), 422)

    def test_branch_check_profiles(self):
        path = "study/preflop_drill"
        # Replay both training methods from the independent, pre-API
        # experiment. The second set must not be three copies of V27.
        archive = json.loads((ROOT / "docs/benchmarks/jam-pin-0330.json").read_bytes())
        q = json.loads((ROOT / "sdk/examples/preflop-robust.json").read_bytes())
        q.update(seed=archive["header"]["seed"], branch_check=True)
        result = self.adaptive_request(path, q)
        self.check_robust(result, q)
        self.assertEqual(result["choices"], archive["header"]["choices"])
        jam = result["choices"].index(dict(action="all_in", to=0))
        branch = result["branch_check"]
        self.assertGreater(branch["max_regret"], 0)
        self.assertGreater(sum(p > 1e-8 for p in branch["strategy"]), 1)
        for i, rule in ((0, "v27"), (3, "integrated")):
            reference = next(r for r in archive["records"]
                             if r["rules"] == rule and r["training_seed"] == q["training_seed"])
            profile = branch["profiles"][i]
            for actual, expected in ((profile["ev"], reference["ev"]), (profile["se"], reference["se"]),
                                     (profile["frequencies"], reference["frequency"]),
                                     (profile["difference_se"][jam], reference["jam_difference_se"])):
                for a, b in zip(actual, expected, strict=True):
                    self.assertAlmostEqual(a, b, places=7)
            self.assertEqual(profile["response_counts"][jam],
                             {k:reference["jam_breakdown"][k] for k in ("decisions", "untrained")})
        # A subsequent request must still read the original three fits.
        reference = self.adaptive_request(path, dict(q, branch_check=False))
        self.assertNotIn("branch_check", reference)
        for key in result["robust"].keys() - {"elapsed_ms"}:
            self.assertEqual(reference["robust"][key], result["robust"][key])

    def test_branch_check_side_pot(self):
        # The first seat has already shoved. The next player can still
        # shove into two unequal stacks for a side pot. Pin two additional
        # prices that are equivalent to that shove and wrap both seeds.
        path = "study/preflop_drill"
        q = dict(players=4, stacks=[15, 1000, 25, 30], history=[dict(action="all_in", to=0)],
                 sb=5, bb=10, hero="AsKd", seed=2**53-1, adaptive=True, robust=True,
                 inspect=True, branch_check=True)
        extra = dict(q, include_to=57, second_to=73)
        original = self.adaptive_request(path, q)
        expanded = self.adaptive_request(path, extra)
        self.check_robust(original, q)
        self.check_robust(expanded, extra)
        menu = expanded["choices"]
        self.assertEqual(len(menu), 7)
        jam = menu.index(dict(action="all_in", to=0))
        model = expanded["branch_check"]
        for size in (57, 73):
            i = menu.index(dict(action="raise_to", to=size))
            self.assertEqual(model["representative_indices"][i], jam)
        original_slots = [menu.index(a) for a in original["choices"]]
        for k in ("model_weights", "max_regret", "lower_bound", "validated_max_regret",
                  "baseline_max_regret", "baseline_validated_max_regret"):
            self.assertEqual(model[k], original["branch_check"][k])
        self.assertEqual([model["strategy"][i] for i in original_slots], original["branch_check"]["strategy"])
        for a, b in zip(model["profiles"], original["branch_check"]["profiles"], strict=True):
            for k in ("ev", "se", "frequencies", "selection_ev", "selection_se", "response_counts"):
                self.assertEqual([a[k][i] for i in original_slots], b[k])

    def test_review_branch_check(self):
        # More than seven choices, rake, uneven stacks and a custom wager.
        q = json.loads((ROOT / "sdk/examples/review-robust.json").read_bytes())
        q["branch_check"] = True
        result = self.adaptive_request("study/review", q)
        menu = [dict(action=a["action"], to=a["to"]) for a in result["actions"]]
        self.assertGreater(len(menu), 7)
        self.assertTrue(result["review_ready"])
        self.assertIn("explanation", result)
        self.check_robust_model(result["robust"], q, len(menu))
        model = result["branch_check"]
        self.check_robust_model(model, q, len(menu), result["robust"])
        self.assertEqual(model["representative_indices"], result["adaptive"]["representative_indices"])
        jam = menu.index(dict(action="all_in", to=0))
        for amount in (37, 39):
            i = menu.index(dict(action="raise_to", to=amount))
            self.assertEqual(model["representative_indices"][i], jam)

    def test_preflop_robust_profiles_and_independent_validation(self):
        path = "study/preflop_drill"
        query = json.loads((ROOT / "sdk/examples/preflop-robust.json").read_text("utf-8"))
        result = self.adaptive_request(path, query)
        self.check_robust(result, query)
        model = result["robust"]
        original = model["profiles"][0]
        for count, prefix in ((32768, "selection_"), (131072, "")):
            same = dict(query, robust=False, precision_samples=count)
            precision = self.adaptive_request(path, same)
            for k in ("choices", "hero", "position", "actors"):
                self.assertEqual(precision[k], result[k])
            reference = precision["precision"]
            self.assertEqual(reference["representative_indices"], model["representative_indices"])
            rows = reference["actions"]
            self.assertEqual(original["frequencies"], [r["frequency"] for r in rows])
            for k in ("ev", "se"):
                self.assertEqual(original[prefix + k], [r[k] for r in rows])
            if not prefix:
                self.assertEqual(original["difference_se"], [r["difference_se"] for r in rows])
        # p3-face-s0 gives a nontrivial mixed strategy on the fixed corpus.
        # Check its certificate independently of the exact percentages.
        mixed = json.loads((ROOT / "sdk/examples/preflop-robust-mix.json").read_text("utf-8"))
        blend = self.adaptive_request(path, mixed)
        self.check_robust(blend, mixed)
        self.assertGreater(blend["robust"]["lower_bound"], 0)
        self.assertGreater(sum(p > 1e-8 for p in blend["robust"]["strategy"]), 1)
        # Both manual sizes cover every other seat. The seeds wrap safely
        # at the 53-bit boundary and aliases cannot change the optimizer.
        short = dict(players=3, sb=5, bb=10, stacks=[1000, 15, 20], hero="AsKd", seed=2**53-1,
                     inspect=True, adaptive=True, robust=True)
        query = dict(short, include_to=57, second_to=73)
        expanded = self.adaptive_request(path, query)
        self.check_robust(expanded, query)
        moves = expanded["choices"]
        jam = moves.index(dict(action="all_in", to=0))
        for size in (57, 73):
            j = moves.index(dict(action="raise_to", to=size))
            self.assertEqual(expanded["robust"]["representative_indices"][j], jam)
        base = self.adaptive_request(path, short)
        self.check_robust(base, short)
        for k in ("model_weights", "max_regret", "lower_bound", "validated_max_regret"):
            self.assertEqual(expanded["robust"][k], base["robust"][k])
        self.assertEqual([expanded["robust"]["strategy"][moves.index(a)] for a in base["choices"]],
                         base["robust"]["strategy"])

    def test_preflop_preserve_both_sizes(self):
        path = "study/preflop_drill"
        q = json.loads((ROOT / "sdk/examples/preflop-drill.json").read_text("utf-8"))
        del q["max_samples"], q["table"]
        built_in = self.adaptive_request(path, q)["choices"]
        first, second = (dict(action="raise_to", to=t) for t in (31, 19))
        menu = built_in + [first, second]  # Pin in play order, not numeric order.
        self.assertEqual(len(menu), 7)
        study = dict(q, adaptive=True, training_seed=7654, include_to=31)
        played = self.adaptive_request(path, dict(study, answer=second, max_samples=128))
        self.assertEqual(played["choices"], menu)
        self.assertEqual(played["answer"], second)
        kept = dict(q, include_to=31, second_to=19)
        self.assertEqual(self.adaptive_request(path, kept)["choices"], menu)
        inspect = dict(study, second_to=19, inspect=True)
        sample = dict(inspect, precision_samples=32768)
        self.check_precision(self.adaptive_request(path, sample), sample, played)
        matrix = self.adaptive_request(path, dict(inspect, range_samples=256))
        self.assertEqual(matrix["choices"], menu)
        table = {r["class"]:r for r in matrix["range_eval"]["table"]}
        self.assertEqual(len(table), 169)
        for row in played["adaptive"]["table"]:
            other = table[row["class"]]
            if row["visits"]:
                self.assertEqual(row["frequencies"], other["frequencies"])
            self.assertEqual(len(other["difference_se"]), len(menu))
            self.assertTrue(all(len(r) == len(menu) for r in other["difference_se"]))

        # A built-in raise, either saved price, or a passive action is still
        # legal. Entering the jam as a raise does not use a custom slot.
        original = next(a for a in built_in if a["action"] == "raise_to")
        for choice in (original, first, second, dict(action="call", to=0), dict(action="raise_to", to=49)):
            response = self.adaptive_request(path, dict(kept, answer=choice, max_samples=32))
            self.assertEqual(response["choices"], menu)
            self.assertEqual(response["answer"], choice if choice["to"] != 49 else dict(action="all_in", to=0))
        for duplicate in (31, original["to"], 49):
            response = self.adaptive_request(path, dict(kept, second_to=duplicate, answer=second, max_samples=32))
            self.assertEqual(response["choices"], menu)
        self.adaptive_request(path, dict(kept, answer=dict(action="raise_to", to=35)), 422)
        self.adaptive_request(path, dict(q, second_to=19), 422)
        for bad in (0, 9, 50, 19.5, "19", [19], None, True):
            with self.subTest(second_to=bad):
                self.adaptive_request(path, dict(kept, second_to=bad), 422)

    def test_preflop_inspection_and_custom_total(self):
        path = "study/preflop_drill"
        file = ROOT / "sdk" / "examples" / "preflop-drill.json"
        query = json.loads(file.read_text("utf-8"))
        query["max_samples"] = 32
        initial = self.api(path, query)
        custom = dict(action="raise_to", to=19)
        self.assertNotIn(custom, initial["choices"])
        flags = dict(query, include_to=19, adaptive=True, stress=True)
        question = self.api(path, flags)
        self.assertEqual(question, dict(initial, choices=initial["choices"] + [custom]))
        analysis = self.adaptive_request(path, dict(flags, inspect=True))
        self.assertEqual(set(analysis), set(question) | {"inspected", "book", "evaluation", "adaptive", "jam_check"})
        self.assertIs(analysis["inspected"], True)
        self.assertEqual(len(analysis["book"]["table"]), 169)
        self.assertEqual([dict(action=a["action"], to=a["to"]) for a in analysis["evaluation"]["actions"]],
                         question["choices"])
        self.check_adaptive(analysis["adaptive"], question["choices"], flags, "AKo")
        answered = self.adaptive_request(path, dict(flags, inspect=False, answer=dict(action="call")))
        self.assertNotIn("inspected", answered)
        self.assertEqual(answered["answer"], dict(action="call", to=0))
        for key in (*question, "book", "jam_check"):
            self.assertEqual(analysis[key], answered[key])
        for key in ("evaluation", "adaptive"):
            def estimates(result):
                return {k: v for k, v in result[key].items() if k != "elapsed_ms"}
            self.assertEqual(estimates(analysis), estimates(answered))
        # An unlisted custom answer can coexist with the explicitly pinned price.
        another = next(dict(action="raise_to", to=i) for i in range(20, 49)
                       if dict(action="raise_to", to=i) not in question["choices"])
        both = self.api(path, dict(query, include_to=19, answer=another))
        self.assertEqual(both["choices"], question["choices"] + [another])
        self.assertEqual(both["answer"], another)
        self.assertEqual([dict(action=a["action"], to=a["to"]) for a in both["evaluation"]["actions"]],
                         both["choices"])
        same = self.api(path, dict(query, include_to=19, answer=custom))
        self.assertEqual(same["choices"], question["choices"])
        self.assertEqual(self.api(path, dict(query, include_to=49)), initial)
        change = self.api(path, dict(query, hero="QcQh", inspect=True, include_to=19, table=False))
        self.assertEqual(change["choices"], question["choices"])
        self.assertEqual(change["book"]["class"], "QQ")
        self.assertNotIn("table", change["book"])
        self.assertNotIn("answer", change)
        small = self.api(path, dict(flags, inspect=True, max_samples=7))
        self.assertIs(small["inspected"], True)
        self.assertFalse(small["evaluation"]["review_ready"])
        self.assertEqual(small["evaluation"]["actions"], [])
        self.assertFalse({"adaptive", "adaptive_error", "jam_check"} & small.keys())
        short = dict(players=3, sb=1, bb=2, stacks=[100, 9, 100], hero="QcQh",
                     history=[dict(action="raise_to", to=6)], include_to=9)
        self.assertEqual(self.api(path, short)["choices"].count(dict(action="all_in", to=0)), 1)
        passive = dict(players=2, sb=1, bb=2, stacks=[60, 22], hero="Ks9s",
                       history=[dict(action="all_in")], include_to=22)
        invalid = [passive, dict(query, inspect=True, answer=dict(action="call"))]
        invalid.extend(dict(query, inspect=bad) for bad in (1, "true", None))
        invalid.extend(dict(query, include_to=bad) for bad in (0, 9, 50, 19.5, "19", [19], None))
        invalid.extend([dict(query, inspect=True, include_to=9), dict(query, answer=custom, include_to=50)])
        for body in invalid:
            with self.subTest(invalid=body):
                self.adaptive_request(path, body, status=422)

    def test_adaptive_training_seed(self):
        for kind, example in (("preflop_drill", "preflop-adaptive"), ("review", "review-adaptive")):
            with self.subTest(kind=kind):
                path = "study/" + kind
                file = ROOT / "sdk" / "examples" / (example + ".json")
                q = dict(json.loads(file.read_text("utf-8")), seed=0, stress=True, max_samples=64)
                absent = {k: v for k, v in q.items() if k != "adaptive"}
                for inactive in (absent, dict(q, adaptive=False)):
                    self.adaptive_request(path, dict(inactive, training_seed=0), status=422)
                for bad in (None, True, False, -1, 2**53, 1.5, "0", [0]):
                    self.adaptive_request(path, dict(q, training_seed=bad), status=422)

                def run(**options):
                    response = self.adaptive_request(path, dict(q, **options))
                    model = response["adaptive"]
                    ordinary = response.get("evaluation", response)
                    expected = options.get("seed", q["seed"])
                    self.assertEqual((model["seed"], model["training_seed"]),
                                     (expected, options.get("training_seed", expected)))
                    self.assertEqual(ordinary["seed"], expected)
                    self.assertEqual(response["jam_check"]["seed"], expected)
                    self.assertEqual(ordinary["samples"], q["max_samples"])
                    self.assertEqual([(a["action"], a["to"]) for a in model["actions"]],
                                     [(a["action"], a["to"]) for a in ordinary["actions"]])
                    return ({k: v for k, v in model.items() if k != "elapsed_ms"},
                            ordinary["actions"], response["jam_check"])

                def strategy(model):
                    # The same wager can be a preset for one seed but a
                    # manually included amount for another. Match identities,
                    # keeping each response in its own public action order.
                    keys = [(a["action"], a["to"]) for a in model["actions"]]
                    self.assertEqual(len(set(keys)), len(keys))
                    self.assertEqual(len(model["table"]), 169)
                    table = {row["class"]: (row["visits"], dict(zip(keys, row["frequencies"], strict=True))
                                            if row["visits"] else {}) for row in model["table"]}
                    return table, dict(zip(keys, (a["frequency"] for a in model["actions"]), strict=True))

                inherited = run()
                self.assertEqual(inherited, run(training_seed=0))
                # Fix the training stream and change only the evaluation stream.
                evaluated = run(seed=73, training_seed=0)
                first, second = strategy(inherited[0]), strategy(evaluated[0])
                self.assertCountEqual(first[1], second[1], "fixture no longer has the same candidate set")
                self.assertEqual(first, second)
                def evs(model):
                    return {(a["action"], a["to"]): a["ev"] for a in model["actions"]}
                self.assertNotEqual(evs(inherited[0]), evs(evaluated[0]))
                # A new training stream cannot affect either of the earlier models.
                retrained = run(training_seed=2**53 - 1)
                self.assertNotEqual(first, strategy(retrained[0]))
                self.assertEqual(inherited[1:], retrained[1:])

    def test_adaptive_examples(self):
        # The dedicated training pass is outside the regular review budget.
        for kind, example, label in (("preflop_drill", "preflop-adaptive", "AKo"),
                                     ("review", "review-adaptive", "AJo")):
            with self.subTest(kind=kind):
                path = "study/" + kind
                file = ROOT / "sdk" / "examples" / (example + ".json")
                q = json.loads(file.read_text("utf-8"))
                self.assertIs(q["adaptive"], True)
                for bad in (1, "true", None):
                    self.adaptive_request(path, dict(q, adaptive=bad), status=422)
                for small in (dict(q, adaptive=False), dict(q, max_samples=7)):
                    out = self.api(path, small)
                    self.assertFalse({"adaptive", "adaptive_error"} & out.keys())
                if kind == "preflop_drill":
                    question = self.api(path, {k: v for k, v in q.items() if k != "answer"})
                    self.assertEqual(set(question), {"actors", "position", "choices", "hero"})
                result = self.adaptive_request(path, q)
                self.assertNotIn("adaptive_error", result)
                self.assertFalse({"jam_check", "jam_check_error", "explanation"} & result.keys())
                if kind == "preflop_drill":
                    self.assertNotIn("table", result["book"])
                baseline = result["evaluation"] if kind == "preflop_drill" else result
                self.assertTrue(baseline["review_ready"])
                self.check_adaptive(result["adaptive"], baseline["actions"], q, label)

    def check_adjustment(self, row, enabled):
        raw = row["before_adjustment"]
        if not enabled:
            self.assertIsNone(raw)
            return
        self.assertAlmostEqual(sum(raw), 1)
        for p, q in zip(raw, row["frequencies"], strict=True):
            self.assertTrue(0 <= p <= 1)
            self.assertTrue(p*p-1e-12 <= q <= 2*p-p*p+1e-12)

    def check_adaptive(self, model, actions, query, hero, *, precision=False):
        self.check_policy_fields(model, "PreflopPrecision" if precision else "AdaptivePreflop")
        reps = model["representative_indices"]
        self.assertEqual(len(reps), len(actions))
        self.assertTrue(all(type(r) is int and 0 <= r < len(reps) and reps[r] == r for r in reps))
        adjust = any(a["action"] == "raise_to" and reps[i] == i for i, a in enumerate(actions))
        self.assertEqual(model["adjustment_per_class"], 256 if adjust else 0)
        self.assertEqual((model["method"], model["samples"], model["seed"]),
                         ("preflop_mccfr", query["precision_samples" if precision else "max_samples"], query["seed"]))
        self.assertEqual(model["training_seed"], query.get("training_seed", query["seed"]))
        self.assertGreater(model["train_samples"], 0)
        self.assertGreaterEqual(model["elapsed_ms"], 0)
        rows = model["actions"]
        self.assertEqual([(r["action"], r["to"]) for r in rows],
                         [(r["action"], r["to"]) for r in actions])
        for i, row in enumerate(rows):
            self.assertCountEqual(row, SCHEMAS["PreflopPrecisionAction" if precision else "AdaptiveAction"]["required"])
            self.assertTrue(math.isfinite(row["ev"]) and math.isfinite(row["se"]) and row["se"] >= 0)
            self.assertTrue(0 <= row["frequency"] <= 1 and 0 <= row["all_fold_frequency"] <= 1)
            check_breakdown(row, model["samples"])
            self.assertEqual(len(row["switch_to"]), len(rows))
            for j, flows in enumerate(row["switch_to"]):
                # Both marginals must be the actual single-action holdouts.
                self.assertEqual(len({(x, y) for x, y, *_ in flows}), len(flows))
                self.assertTrue(all(0 <= x < 4 and 0 <= y < 4 and n > 0 for x, y, n, *_ in flows))
                self.assertCountEqual([[y, x, n, b, a] for x, y, n, a, b in flows], rows[j]["switch_to"][i])
                for k, stop in enumerate(row["breakdown"]["outcomes"]):
                    self.assertEqual(sum(r[2] for r in flows if r[0] == k), stop["count"])
                    self.assertAlmostEqual(sum(r[3] for r in flows if r[0] == k) / model["samples"],
                                           stop["contribution"])
                delta = sum(new - old for _, _, _, old, new in flows) / model["samples"]
                self.assertAlmostEqual(delta, rows[j]["ev"] - row["ev"])
                if i == j:
                    self.assertTrue(all(x == y and a == b for x, y, _, a, b in flows))
            if row["action"] == "fold":
                self.assertEqual((row["all_fold_frequency"], row["ev"]), (0, 0))
            self.assertEqual(len(row["difference_se"]), len(rows))
            self.assertEqual(len(row["difference_loo"]), len(rows))
            self.assertEqual(row["difference_se"][i], 0)
            self.assertEqual(row["difference_loo"][i], [0, 0])
            for j, other in enumerate(rows):
                self.assertGreaterEqual(row["difference_se"][j], 0)
                self.assertAlmostEqual(row["difference_se"][j], other["difference_se"][i])
                low, high = row["difference_loo"][j]
                reverse_low, reverse_high = other["difference_loo"][i]
                self.assertLessEqual(low, high)
                self.assertAlmostEqual(low, -reverse_high)
                self.assertAlmostEqual(high, -reverse_low)
        ranks = "AKQJT98765432"
        expected = {a + a for a in ranks} | {
            a + b + suit for i, a in enumerate(ranks) for b in ranks[i + 1:] for suit in ("s", "o")}
        self.assertCountEqual((r["class"] for r in model["table"]), expected)
        self.assertEqual(sum(r["visits"] for r in model["table"]), model["train_samples"])
        for hand in model["table"]:
            self.assertCountEqual(hand, SCHEMAS["AdaptiveClass"]["required"])
            self.check_adjustment(hand, adjust and hand["visits"] > 0)
            self.assertIs(type(hand["visits"]), int)
            self.assertGreaterEqual(hand["visits"], 0)
            freq = hand["frequencies"]
            if hand["visits"]:
                self.assertEqual(len(freq), len(rows))
                self.assertTrue(all(0 <= v <= 1 for v in freq))
                self.assertAlmostEqual(sum(freq), 1)
            else:
                self.assertEqual(freq, [])
            if hand["class"] == hero:
                self.assertEqual(freq, [r["frequency"] for r in rows])

    def test_examples(self):
        study = PATHS["/study/{kind}"]["post"]
        examples = study["requestBody"]["content"][JSON]["examples"]
        for kind, binding in study["x-study-schemas"].items():
            with self.subTest(kind=kind):
                result = self.api("study/" + kind, examples[kind]["value"])
                schema = resolve(binding["response"]["$ref"])
                self.assertTrue(set(schema["required"]) <= result.keys())
                self.assertTrue(result.keys() <= schema["properties"].keys())
                if kind == "book":
                    self.assertEqual(len(result["table"]), 169)
                    self.assertEqual(result["actors"], [0, 1])
                    self.assertEqual(result["position"], 2)
                    self.assertEqual(result["class"], "AKo")
                    self.assertEqual(set(result["projection"]), set(SCHEMAS["BookProjection"]["required"]))
                    for row in result["table"]:
                        self.assertAlmostEqual(sum(x["frequency"] for x in row["actions"]), 1)
                elif kind == "preflop_drill":
                    self.check_preflop_drill(examples[kind]["value"], result)
                elif kind == "hu_jam":
                    self.check_hu_jam(result)
        self.api("study/book_meta", {"unknown": True}, status=422)

    def check_preflop_drill(self, query, question):
        self.assertEqual(set(question), {"actors", "position", "choices", "hero"})
        self.assertEqual(question["actors"], [0, 1])
        pos = question["position"]
        self.assertEqual((pos["actor"], pos["pot"], pos["board"], pos["street"]),
                         (2, 13, [], "preflop"))
        self.assertEqual(pos["legal"], dict(check=False, call_add=5, min_raise_to=10,
                                            max_raise_to=49, all_in=True))
        for row in question["choices"]:
            self.assertEqual(set(row), {"action", "to"})
        config = ROOT / "sdk" / "examples" / "preflop-answer.json"
        answered = json.loads(config.read_text("utf-8"))
        self.assertEqual(answered, dict(query, answer=dict(action="raise_to", to=19)))
        out = self.api("study/preflop_drill", answered)
        self.assertNotIn("jam_check", out)
        self.assertEqual(out["answer"], answered["answer"])
        self.assertIn(out["answer"], out["choices"])
        self.assertEqual(out["position"], pos)
        self.assertEqual(out["book"]["class"], "AKo")
        self.assertEqual(len(out["book"]["table"]), 169)
        ev = out["evaluation"]
        self.assertEqual(set(ev), set(SCHEMAS["DrillEvaluation"]["required"]))
        self.assertTrue(ev["review_ready"])
        self.assertEqual([dict(action=r["action"], to=r["to"]) for r in ev["actions"]], out["choices"])
        for i, r in enumerate(ev["actions"]):
            self.assertEqual(set(r), set(SCHEMAS["ReviewEstimate"]["required"]))
            self.assertEqual(len(r["difference_se"]), len(out["choices"]))
            self.assertEqual(len(r["difference_loo"]), len(out["choices"]))
            self.assertEqual(r["difference_se"][i], 0)
            self.assertEqual(r["difference_loo"][i], [0, 0])
        self.api("study/preflop_drill", dict(query, answer=None), status=422)
        self.api("study/preflop_drill", dict(query, stress=1), status=422)
        # The chosen 19 is not a shove. The supplementary check still
        # evaluates shoving the entire 49, including the small blind.
        checked = self.api("study/preflop_drill", dict(answered, stress=True))
        jam = checked["jam_check"]
        self.assertEqual(set(jam), set(SCHEMAS["DrillJamCheck"]["required"]) | {"fold_ev"})
        self.assertEqual(jam["method"], "prefix_jam_self_play")
        self.assertEqual((jam["to"], jam["seed"], jam["samples"], jam["fold_ev"]),
                         (49, query["seed"], query["max_samples"], 0))
        self.assertEqual((jam["training"], jam["train_iterations"]), ("sampled", 0))
        self.assertGreater(jam["train_samples"], 0)
        self.assertGreaterEqual(jam["se"], 0)
        self.assertAlmostEqual(jam["difference_se"], jam["se"])
        self.assertLessEqual(jam["difference_loo"][0] - 1e-8, jam["ev"])
        self.assertGreaterEqual(jam["difference_loo"][1] + 1e-8, jam["ev"])
        self.assertTrue(0 <= jam["base_all_fold_frequency"] <= 1)
        self.assertEqual(jam["all_fold_frequency"], jam["uncontested_frequency"])
        self.assertAlmostEqual(jam["uncontested_frequency"] + jam["showdown_frequency"], 1)
        self.assertEqual([(x["seat"], x["call_add"]) for x in jam["responses"]], [(3, 47), (0, 43)])
        for row in jam["responses"]:
            self.assertEqual(set(row), set(SCHEMAS["DrillJamResponse"]["required"]))
            self.assertTrue(0 <= row["call_frequency"] <= 1)
            self.assertGreaterEqual(row["call_se"], 0)
        free = dict(players=2, sb=1, bb=2, buy_in=30, hero="AsKd", history=[dict(action="call")],
                    answer=dict(action="check"), stress=True, max_samples=16)
        bb = self.api("study/preflop_drill", free)["jam_check"]
        self.assertGreaterEqual(bb["difference_se"], 0)
        self.assertLessEqual(bb["difference_loo"][0] - 1e-8, bb["ev"] - bb["check_ev"])
        self.assertGreaterEqual(bb["difference_loo"][1] + 1e-8, bb["ev"] - bb["check_ev"])
        self.assertEqual(set(bb), set(SCHEMAS["DrillJamCheck"]["required"]) | {"check_ev"})
        self.assertEqual((bb["training"], bb["train_samples"], bb["train_iterations"], bb["samples"]),
                         ("full_hu_cfr_plus", 0, 1500, free["max_samples"]))
        self.assertTrue(0 <= bb["base_all_fold_frequency"] <= 1)
        self.assertGreaterEqual(bb["check_ev"], 0)

    def check_hu_jam(self, result):
        self.assertEqual(result["method"], "hu_jam_cfr_plus")
        self.assertEqual(result["counts_version"], "RRHU169A")
        self.assertEqual(result["class"], "AKo")
        self.assertEqual(result["effective_stack"], min(result["stacks"]))
        self.assertAlmostEqual(sum(result["ev_bb"]), 0)
        self.assertAlmostEqual(result["exploitability_bb"] * 2, result["nash_conv_bb"])
        stack = result["effective_stack"]
        small, big = result["sb"] + result["ante"], result["bb"] + result["ante"]
        deviation = 0.0
        for table in ("shove", "call"):
            rows = result[table]
            self.assertEqual(len(rows), 169)
            self.assertEqual(len({r["class"] for r in rows}), 169)
            self.assertEqual(sum(r["combos"] for r in rows), 1326)
            for r in rows:
                self.assertEqual(set(r), set(SCHEMAS["HuJamRow"]["required"]))
                self.assertTrue(0 <= r["frequency"] <= 1 and 0 <= r["opponent_frequency"] <= 1)
                # Reconstruct chip EV against folding from the amount at risk,
                # the contested pot, and the chance of an uncontested win.
                p = r["opponent_frequency"]
                if not p:
                    self.assertIsNone(r["showdown_equity"])
                    if table == "call":
                        self.assertIsNone(r["ev"])
                        continue
                else:
                    self.assertTrue(0 <= r["showdown_equity"] <= 1)
                expected_payout = 2 * stack * (r["showdown_equity"] or 0)
                weight = r["combos"] / 1326
                if table == "shove":
                    value = (1 - p) * (small + big) + p * (expected_payout - (stack - small))
                else:
                    value = expected_payout - (stack - big)
                    weight *= p
                self.assertAlmostEqual(value, r["ev"])
                deviation += weight * (max(0, value) - value * r["frequency"])
        self.assertAlmostEqual(deviation / result["bb"], result["nash_conv_bb"])
        # Facing probabilities incorporate card removal. The BB frequencies
        # cannot be weighted by unconditional combo counts alone.
        p = sum(r["frequency"] * r["combos"] for r in result["shove"]) / 1326
        both = sum(r["opponent_frequency"] * r["frequency"] * r["combos"]
                   for r in result["call"]) / 1326
        self.assertAlmostEqual(result["shove_frequency"], p)
        self.assertAlmostEqual(result["call_frequency"] * p, both)
        gain = sum(r["ev"] * r["frequency"] * r["combos"] for r in result["shove"]) / 1326
        self.assertAlmostEqual(result["ev_bb"][0] * result["bb"], gain - result["sb"] - result["ante"])

    def test_book_ranges(self):
        inputs = PATHS["/study/{kind}"]["post"]["requestBody"]["content"][JSON]["examples"]
        query = inputs["book_ranges"]["value"]
        path = "study/book_ranges"
        result = self.api(path, query)
        self.assertEqual(result["board"], query["board"])
        self.assertEqual(result["version"], self.api("study/book_meta", {})["version"])
        self.assertEqual(result["actors"], [0, 1, 2, 3, 4, 5, 3])
        self.assertEqual([result[k] for k in ("oop_seat", "ip_seat", "pot", "stack", "min_bet")],
                         [5, 3, 25, 188, 2])
        self.assertTrue(result["projection"]["exact"])
        self.assertEqual(result["projections"], [])
        for side, count, mass in (("oop", 593, 61.5625), ("ip", 156, 28.4306640625)):
            hands = result[side]
            self.assertEqual(len(hands), count)
            self.assertEqual(sum(h["weight"] for h in hands), mass)
            seen = set()
            for h in hands:
                self.assertEqual(set(h), {"combo", "weight"})
                self.assertTrue(0 < h["weight"] <= 1)
                self.assertRegex(h["combo"], SCHEMAS["Combo"]["pattern"])
                cards = frozenset((h["combo"][:2], h["combo"][2:]))
                self.assertEqual(len(cards), 2)
                self.assertTrue(cards.isdisjoint(query["board"]))
                self.assertNotIn(cards, seen)
                seen.add(cards)
        custom = dict(query, players=2, history=[{"action": "raise_to", "to": 6},
                                                {"action": "raise_to", "to": 18}, {"action": "call"}])
        projected = self.api(path, custom)
        self.assertEqual(projected["projections"], [
            {"step": 1, "seat": 0, "to": 6, "projected_to": 5},
            {"step": 2, "seat": 1, "to": 18, "projected_to": 19}])
        self.assertEqual([projected["pot"], projected["stack"]], [36, 182])
        for bad in (dict(query, board=["As", "As", "8h"]), dict(query, history=query["history"][:-1]),
                    dict(query, hero="AdJc"), dict(custom, buy_in=20)):
            self.api(path, bad, status=422)

    def test_replace_bots(self):
        # All stacks are posted as antes and the entire pot is raked so that
        # the eligible seats are independent of the randomly shuffled deck.
        seat = self.api("create", dict(name="Host", capacity=4, bots=3, sb=1, bb=2, ante=20,
                                        buy_in=20, min_buy_in=20, max_buy_in=400,
                                        rake_bps=10000, rake_cap=80))
        start = self.send(seat, "start")
        self.assertEqual([p["stack"] for p in start["players"]], [0] * 4)
        samples = PATHS["/command"]["post"]["requestBody"]["content"][JSON]["examples"]
        def replace(key, seq, status=200, **overrides):
            cmd = dict(samples[key]["value"], seq=seq)
            return self.api("command", dict(cmd, **overrides), seat, status)
        first = replace("replace_one", start["seq"])
        self.assertEqual(first["seq"], start["seq"] + 1)
        self.assertEqual([p["stack"] for p in first["players"]], [0, 0, 150, 0])
        self.assertEqual(first["players"][2]["kind"], "hybrid")
        self.assertIsNone(first["hand"])
        self.assertEqual(first["replay"], [])
        replace("replace_all", start["seq"], 409)
        for invalid in ({"seat": 2}, {"seat": 0}, {"buy_in": 0}, {"kind": "human"}, {"review": True}, {"to": 1}):
            replace("replace_all", first["seq"], 409, **invalid)
        self.send(seat, "replace_bots", status=409, seq=first["seq"])
        self.assertEqual(self.state(seat), first)
        both = replace("replace_all", first["seq"])
        self.assertEqual(both["seq"], first["seq"] + 1)
        self.assertEqual(both["players"], [dict(p, stack=n) for p, n in zip(first["players"], [0, 200, 150, 200])])
        replace("replace_all", both["seq"], 409, seat=None, kind=None, to=None)
        self.assertEqual(self.state(seat), both)

    def test_hybrid(self):
        cfg = dict(name="Host", capacity=9, bots=5, sb=2, bb=5, min_buy_in=100,
                   buy_in=500, max_buy_in=1500)
        seat = self.api("create", dict(cfg, bot_kind="hybrid"))
        view = self.send(seat, "add_bot", kind="hybrid")
        self.assertEqual([p["kind"] for p in view["players"][1:]], ["hybrid"] * 6)
        view = self.send(seat, "start", seq=view["seq"])
        self.assertEqual([p["kind"] for p in view["hand"]["seats"][1:]], ["hybrid"] * 6)
        seat = self.api("create", cfg)
        view = self.send(seat, "add_bot")
        self.assertEqual([p["kind"] for p in view["players"][1:]],
                         ["steady", "tight", "loose", "steady", "tight", "steady"])
        match = dict(players=6, rounds=3, sb=2, bb=5, buy_in=500, seed=78)
        for baseline in ("steady", "hybrid"):
            result = self.api("study/match", dict(match, kind="hybrid", baseline=baseline))
            self.assertEqual(result, self.api("study/match", dict(match, kind="book", baseline=baseline)))
        for n in (7, 8, 9):
            result = self.api("study/match", dict(match, players=n, kind="book", baseline="hybrid"))
            self.assertEqual(len(result["positions"]), n)
            self.assertEqual(result["hands"], n * match["rounds"])


@unittest.skipUnless(os.environ.get("POKERLAB_BIN") and not os.environ.get("POKERLAB_URL"),
                     "Needs a disposable local binary, never operates on an existing library")
class PracticeLibrary(unittest.TestCase):
    """Independent HTTP round trip. No SDK, browser state or operator paths."""
    library = "study/practice-library"

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.directory = Path(folder.name) / "library"
        self.command = [os.environ["POKERLAB_BIN"], "--bind", "127.0.0.1:0"]
        self.flags = ["--workstation", "--practice-library", str(self.directory)]
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("POKERLAB_")}
        self.http = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    @contextmanager
    def server(self, *flags, binary=None):
        command = self.command if binary is None else [binary, *self.command[1:]]
        with subprocess.Popen(command + list(flags), stdout=subprocess.PIPE, env=self.env,
                              text=True, encoding="utf-8") as proc:
            try:
                line = proc.stdout.readline().split()
                self.assertGreaterEqual(len(line), 2, "Practice server did not start")
                self.url = line[1] + "/api/"
                yield
            finally:
                proc.terminate()
                proc.wait(timeout=10)

    def api(self, path, data=None, status=200, method=None, session=None):
        body = None if data is None else json.dumps(data, allow_nan=False).encode()
        req = urllib.request.Request(self.url + path, data=body, method=method,
                                     headers={"Content-Type": JSON})
        if session is not None:
            req.add_header("X-Session", session)
        try:
            reply = self.http.open(req, timeout=40)
        except urllib.error.HTTPError as error:
            reply = error
        with reply:
            raw = reply.read()
            self.assertEqual(reply.status, status, (path, raw[:450]))
            if status >= 400:
                self.assertTrue(raw)
                return
            return json.loads(raw, object_pairs_hook=distinct)

    def wait(self, job, session=None):
        deadline = time.monotonic() + 60
        while True:
            result = self.api("jobs/" + job, session=session)
            if result["status"] == "done":
                self.assertTrue(result["checkpoint_ready"])
                return result
            self.assertNotIn(result["status"], ("error", "cancelled"), result.get("error"))
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.08)

    def example(self):
        moves = [dict(action="fold") for _ in range(9)]
        moves[4] = dict(action="raise_to", to=5)
        moves[6] = dict(action="raise_to", to=13)
        board = ["Js", "8h", "4c"]
        ranges = self.api("study/book_ranges", dict(players=9, sb=1, bb=2, buy_in=200,
                          ante=0, history=moves + [dict(action="call")], board=board))
        line = "b2-9-4-6-1-2-200-0-5-13-Js8h4c-" + ranges["version"] + "~m13...0.1!4...0.1!5...0.1"
        # A single iteration with all-in-only menus keeps transport tests small.
        # Include every weighted combination and all future boards.
        menus = [dict(street=street, bets=[], raises=[], max_raises=0, allow_all_in=True)
                 for street in ("flop", "turn", "river")]
        config = {k: ranges[k] for k in ("board", "oop", "ip", "stack", "pot", "min_bet")}
        config.update(large_tree=True, save_checkpoint=True, export_runout=[], algorithm="dcfr",
                      iterations=1, backend="cpu", threads=4, collect_curve=True,
                      bets=[50], raises=[], max_raises=0, allow_all_in=False, street_menus=menus)
        return line, config

    def compare_indexed(self, saved, config, cards, expected):
        """Both selectors must give the exact same policy as /jobs/{id}/view."""
        selected = dict(config, export_runout=cards)
        checks = []
        for selector in (dict(entry=saved["entry"], request=selected),
                         dict(entry=saved["entry"], line=saved["line"], runout=cards)):
            actual = self.api(self.library + "/view", selector)
            self.assertCountEqual(actual, SCHEMAS["PracticeViewResult"]["required"])
            self.assertEqual(actual["request"], selected)
            self.assertEqual(actual["result"], expected)
            self.assertEqual(actual["result"]["iterations"], saved["iterations"])
            io = actual["io"]
            self.assertCountEqual(io, SCHEMAS["PracticeViewIO"]["required"])
            for value in io.values():
                self.assertIs(type(value), int)
                self.assertGreater(value, 0)
            self.assertEqual(io["archive_bytes"], saved["bytes"])
            self.assertLess(io["read_bytes"], saved["bytes"])
            self.assertLessEqual(io["spans"], io["read_bytes"])
            checks.append(io)
        self.assertEqual(*checks)
        return checks[0]

    def compare_sweep(self, answer, selector, view):
        """Walk the corresponding single-card projection, including chance edges."""
        report, request = answer["result"], answer["request"]
        self.assertCountEqual(report, SCHEMAS["SweepResult"]["required"])
        self.assertEqual(report["path"], selector["path"])
        self.assertEqual(report["export_runout"], selector["runout"])
        self.assertEqual(request["export_runout"], selector["runout"])
        for key in ("iterations", "oop_ev", "ip_ev"):
            self.assertEqual(report[key], view[key])
        prefix = request["board"] + selector["runout"]
        nodes = report["nodes"]
        self.assertTrue(48 - len(prefix) <= len(nodes) <= 52 - len(prefix))
        self.assertEqual(len({n["board"][-1] for n in nodes}), len(nodes))
        self.assertEqual(len({n["source_id"] for n in nodes}), len(nodes))
        total = math.fsum(row["weight"] for row in nodes)
        self.assertAlmostEqual(total, 1 if total else 0)
        for index, row in enumerate(nodes):
            self.assertCountEqual(row, SCHEMAS["SweepNode"]["required"])
            self.assertEqual(row["id"], index)
            self.assertEqual(row["board"][:-1], prefix)
            self.assertNotIn(row["board"][-1], prefix)
            self.assertTrue(0 <= row["weight"] <= 1)
            for action in row["actions"]:
                self.assertCountEqual(action, ("label", "to"))
        actual = view["nodes"][0]
        for index in selector["path"]:
            action = actual["actions"][index]
            child = action["child"]
            if child is None:
                draw, = action["runouts"]
                child = draw["child"]
            actual = view["nodes"][child]
        found, = (row for row in nodes if row["board"] == actual["board"])
        for key in ("source_id", "actor", "pot", "combos"):
            self.assertEqual(found[key], actual[key])
        self.assertEqual(found["actions"], [dict(label=a["label"], to=a["to"]) for a in actual["actions"]])

    def test_sweep_roles_ownership_and_quota(self):
        roles = ("member", "player", "analyst")
        credentials = {role: secrets.token_hex(32) for role in roles}
        accounts = self.directory.parent / "accounts.json"
        accounts.write_text(json.dumps([dict(username=role, role=role,
                            key_hash=hashlib.sha256(key.encode()).hexdigest())
                            for role, key in credentials.items()]), encoding="utf-8")
        self.env["POKERLAB_ACCOUNTS"] = str(accounts)
        with self.server():
            member, player, analyst = (
                self.api("auth/session", dict(username=role, key=credentials[role]))["session"]
                for role in roles)
            config = dict(board=["Js", "8h", "4c", "2d"], oop=["AsAd"], ip=["KsKd"],
                          pot=10, stack=10, bets=[50], iterations=1, save_checkpoint=True,
                          export_runout=[])
            job = self.api("jobs", config, 202, session=analyst)["id"]
            self.assertTrue(self.wait(job, analyst)["indexed_view"])
            endpoint = f"jobs/{job}/sweep"
            select = dict(runout=[], path=[0, 0])
            pack = "study/practice-pack"
            row = self.api(pack, session=member)["entries"][0]
            saved = dict(select, entry=row["entry"], line=row["line"])
            for target, data in ((endpoint, select), (pack + "/sweep", saved),
                                 (self.library + "/sweep", saved)):
                self.api(target, data, 401)
                self.api(target, data, 403, session=player)
            self.api(endpoint, select, 404, session=member)
            self.api(self.library + "/sweep", saved, 403, session=member)
            answer = self.api(endpoint, select, session=analyst)
            self.assertCountEqual(answer, ("request", "result"))
            view = self.api(f"jobs/{job}/view", dict(runout=["7s"]), session=analyst)
            self.compare_sweep(answer, select, view["result"])
            # Single possible deal. The four hole cards have no source decision.
            rows = answer["result"]["nodes"]
            self.assertEqual(len(rows), 44)
            for node in rows:
                self.assertNotIn(node["board"][-1], ("As", "Ad", "Ks", "Kd"))
                self.assertAlmostEqual(node["weight"], 1 / 44)
            self.api(endpoint, dict(select, runout=["7s"]), 422, session=analyst)
            self.api(endpoint, dict(select, path=[0] * 8192), 413, session=analyst)
            # The job and disabled-library attempts above also consumed
            # member's shared 30/minute heavy-operation allowance.
            for _ in range(28):
                self.api(pack + "/sweep", saved, 404, session=member)
            self.api(pack + "/sweep", saved, 429, session=member)
            self.api(endpoint, select, session=analyst)
            self.api("auth/session", method="DELETE", session=analyst)
            self.api(endpoint, select, 401, session=analyst)

    def test_sweep_invalid_prefix_and_unindexed_job(self):
        with self.server():
            config = dict(board=["Js", "8h", "4c"], oop=["AsAd"], ip=["KsKd"],
                          pot=10, stack=10, bets=[50], iterations=1, save_checkpoint=True,
                          export_runout=[])
            job = self.api("jobs", config, 202)["id"]
            before = self.wait(job)
            endpoint = f"jobs/{job}/sweep"
            select = dict(runout=[], path=[0, 0])
            for path in ([], [0], [0, -1], [0, 1.5], [0, 10], [1, 0], [0, 0, 0, 0], [0] * 33):
                self.api(endpoint, dict(select, path=path), 422)
            for cards in (["As"], ["Js"], ["xx"], ["2s", "2d"]):
                self.api(endpoint, dict(runout=cards, path=[0] * 4), 422)
            for bad in (dict(select, request=config), dict(path=[0, 0]), dict(runout=[])):
                self.api(endpoint, bad, 422)
            self.assertEqual(self.api("jobs/" + job)["result"], before["result"])
            config["board"] += ["2d", "7s"]
            job = self.api("jobs", config, 202)["id"]
            self.assertFalse(self.wait(job)["indexed_view"])
            self.api(f"jobs/{job}/sweep", select, 410)
            self.api(f"jobs/{job}/view", dict(runout=[]))

    @unittest.skipUnless(os.environ.get("POKERLAB_STREET_PACK"), "Needs a read-only indexed street pack")
    def test_read_only_pack_sweep(self):
        with self.server("--street-pack", os.environ["POKERLAB_STREET_PACK"]):
            pack = "study/practice-pack"
            row = next(r for r in self.api(pack)["entries"] if r.get("street_bytes"))
            pair = dict(entry=row["entry"], line=row["line"])
            deck = [rank + suit for rank in "23456789TJQKA" for suit in "shdc"
                    if rank + suit not in row["board"]]
            for count in (0, 1):
                selector = dict(pair, runout=deck[:count], path=[0] * (3 + 2 * count))
                answer = self.api(pack + "/sweep", selector)
                self.assertCountEqual(answer, SCHEMAS["PracticePackSweepResult"]["required"])
                self.assertFalse(answer["request"]["save_checkpoint"])
                self.assertEqual(answer["io"]["archive_bytes"], row["street_bytes"])
                self.assertTrue(0 < answer["io"]["read_bytes"] <= row["street_bytes"])
                view = self.api(pack + "/view", dict(pair, runout=deck[:count + 1]))
                self.compare_sweep(answer, selector, view["result"])
            self.api(pack + "/sweep", dict(selector, path=[0, 0]), 422)
            self.api(pack + "/sweep", dict(selector, line="different"), 409)
            self.api(pack + "/sweep", dict(selector, request={}), 422)
            self.api(pack + "/sweep", dict(selector, entry="f" * 32), 404)

    def test_indexed_turn_river_and_early_stop(self):
        # The high gap target deliberately stops at the first check. The
        # stored request must retain its original limit rather than 25.
        with self.server(*self.flags):
            line, config = self.example()
            config.update(iterations=26, target_gap=10000.0)
            job = self.api("jobs", config, 202)["id"]
            state = self.wait(job)
            self.assertTrue(state["indexed_view"])
            self.assertEqual(state["result"]["iterations"], 25)
            saved = self.api(f"jobs/{job}/practice", dict(line=line))
            entry = saved["entry"]
            index = self.directory / (entry + ".seek")
            self.assertGreater(index.stat().st_size, 0)
            views = [(["2s"], "turn"), (["2s", "Th"], "river"), (["Ac", "Ah"], "other")]
            expected = {label: self.api(f"jobs/{job}/view", dict(runout=cards))["result"]
                        for cards, label in views}
            reports = []
            for cards, steps, label in (([], 3, "turn"), (["2s"], 4, "river")):
                selector = dict(runout=cards, path=[0] * steps)
                answer = self.api(f"jobs/{job}/sweep", selector)
                self.compare_sweep(answer, selector, expected[label])
                reports.append((selector, answer["result"]))
            self.api(f"jobs/{job}/practice-index", dict(entry=entry, line=line), 422)

        with self.server(*self.flags):
            sweep = self.library + "/sweep"
            for selector, result in reports:
                body = dict(selector, entry=entry, line=line)
                answer = self.api(sweep, body)
                self.assertCountEqual(answer, SCHEMAS["PracticeSweepResult"]["required"])
                self.assertEqual(answer["result"], result)
                self.assertEqual(answer["request"], dict(config, export_runout=selector["runout"]))
                self.assertEqual(answer["io"]["archive_bytes"], saved["bytes"])
                self.assertTrue(0 < answer["io"]["read_bytes"] <= saved["bytes"])
            self.api(sweep, dict(body, entry="b" * 32), 404)
            self.api(sweep, dict(body, line=line.split("~")[0]), 409)
            self.api(sweep, dict(body, path=[0, 0]), 422)
            self.api(sweep, dict(body, runout=["Js"]), 422)
            self.api(sweep, dict(body, request={}), 422)
            path = self.library + "/view"
            for cards, label in views:
                self.compare_indexed(saved, config, cards, expected[label])
            for cards in ([], ["Js"], ["2s", "2s"], ["2s", "3s", "4s"], ["xx"]):
                self.api(path, dict(entry=entry, request=dict(config, export_runout=cards)), 422)
                self.api(path, dict(entry=entry, line=line, runout=cards), 422)
            self.api(path, dict(entry=entry, line=line), 422)
            self.api(path, dict(entry=entry, request=config, line=line, runout=["2s"]), 422)
            self.api(path, dict(entry=entry, line=line.split("~")[0], runout=["2s"]), 409)
            self.api(path, dict(entry=entry, request=dict(config, iterations=25, export_runout=["2s"])), 409)
            self.api(path, dict(entry="b" * 32, line=line, runout=["2s"]), 404)
            self.assertEqual(self.api(self.library + "/" + entry, method="DELETE"), {"deleted": True})
            self.assertFalse(index.exists())
            self.api(path, dict(entry=entry, line=line, runout=["2s"]), 404)
            self.api(sweep, body, 404)

    @staticmethod
    def flip_byte(path, offset):
        # Controlled faults in this test's disposable library only.
        with path.open("r+b") as f:
            f.seek(offset)
            byte, = f.read(1)
            f.seek(offset)
            f.write(bytes([byte ^ 1]))

    def test_index_and_selected_branch_integrity(self):
        with self.server(*self.flags):
            line, config = self.example()
            job = self.api("jobs", config, 202)["id"]
            self.wait(job)
            saved = self.api(f"jobs/{job}/practice", dict(line=line))
            entry = saved["entry"]
            path = self.library + "/view"
            first = dict(entry=entry, line=line, runout=["2s", "Th"])
            other = dict(entry=entry, line=line, runout=["Ac", "Ah"])
            initial = self.api(path, first)
            unrelated = self.api(path, other)
            index = self.directory / (entry + ".seek")
            self.flip_byte(index, index.stat().st_size // 2)
            sweep = self.library + "/sweep"
            selector = dict(entry=entry, line=line, runout=["2s"], path=[0] * 4)
            self.api(sweep, selector, 500)
            self.api(path, first, 422)
            self.api(path, other, 422)
            self.flip_byte(index, index.stat().st_size // 2)
            self.assertEqual(self.api(path, first), initial)
            # In this all-in-only tree, check/check leads to the only
            # chance node. DFS puts the 2s turn first, after the two small
            # opening decisions. Choose a byte well inside this branch.
            archive = self.directory / (entry + ".rrcp")
            first_turn = next(n for n in initial["result"]["nodes"] if len(n["board"]) == 4)
            self.assertEqual(first_turn["source_id"], 2)
            with archive.open("rb") as f:
                f.seek(8)
                meta_end = 12 + int.from_bytes(f.read(4), "little")
            offset = meta_end + initial["io"]["read_bytes"] // 2
            self.flip_byte(archive, offset)
            self.api(sweep, selector, 500)
            self.api(sweep, dict(selector, runout=[], path=[0, 0]), 500)
            self.api(sweep, dict(selector, runout=["Ac"]))
            self.api(path, first, 422)
            self.assertEqual(self.api(path, other), unrelated)
            self.api(self.library + "/open", other, 422)
            self.flip_byte(archive, offset)
            self.assertEqual(self.api(path, first), initial)

    @unittest.skipUnless(os.environ.get("POKERLAB_LEGACY_BIN"), "Set POKERLAB_LEGACY_BIN to a 0.36.0 release")
    def test_legacy_practice_index_migration(self):
        with self.server(*self.flags, binary=os.environ["POKERLAB_LEGACY_BIN"]):
            self.assertEqual(self.api("openapi.json")["info"]["version"], "0.36.0")
            line, config = self.example()
            job = self.api("jobs", config, 202)["id"]
            self.wait(job)
            saved = self.api(f"jobs/{job}/practice", dict(line=line))
            entry = saved["entry"]
            cards = ["2s", "Th"]
            expected = self.api(f"jobs/{job}/view", dict(runout=cards))["result"]
            archive = self.directory / (entry + ".rrcp")
            copy = self.directory / (entry + ".flop")
            index = self.directory / (entry + ".seek")
            original = archive.read_bytes(), copy.read_bytes()
            self.assertFalse(index.exists())
        with self.server(*self.flags):
            view = self.library + "/view"
            selector = dict(entry=entry, line=line, runout=cards)
            self.api(self.library + "/sweep", dict(selector, runout=[], path=[0, 0]), 410)
            self.api(view, selector, 410)
            self.api(view, dict(entry=entry, request=dict(config, export_runout=cards)), 410)
            self.assertEqual(self.api(self.library + "/flop", dict(selector, runout=[]))["request"], config)
            opened = self.api(self.library + "/open", dict(selector, runout=[]), 202)
            self.wait(opened["id"])
            # The 0.36 writer predates river diagnostics. Require equality
            # for every field it produced. Derive the extra rows from a
            # full read before there is an index, then compare both indexed
            # reads to the entire upgraded projection, including those rows.
            full = self.api(f'jobs/{opened["id"]}/view', dict(runout=cards))["result"]
            self.assertNotIn("river_quality", expected)
            self.assertNotIn("turn_quality", expected)
            self.assertNotIn("flop_quality", expected)
            self.assertEqual({k: v for k, v in full.items() if k not in ("flop_quality", "turn_quality", "river_quality")}, expected)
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
            self.assertFalse(index.exists(), "opening alone must not change the stored drill")
            endpoint = f'jobs/{opened["id"]}/practice-index'
            body = dict(entry=entry, line=line)
            self.api(endpoint, dict(body, runout=[]), 422)
            self.api(endpoint, dict(entry=entry), 422)
            self.api(endpoint, dict(body, entry="c" * 32), 404)
            self.api(endpoint, dict(body, line=line.split("~")[0]), 422)
            # After opening, a same-size disk edit must not let the copy
            # already held by the job authorize indexing different data.
            for file in (archive, copy):
                offset = file.stat().st_size // 2
                self.flip_byte(file, offset)
                self.api(endpoint, body, 422)
                self.assertFalse(index.exists())
                self.flip_byte(file, offset)
            self.assertFalse(index.exists())
            added = self.api(endpoint, body)
            self.assertCountEqual(added, SCHEMAS["PracticeIndexed"]["required"])
            self.assertIs(added["indexed"], True)
            self.assertEqual(added["bytes"], index.stat().st_size)
            self.assertGreater(added["bytes"], 0)
            self.api(endpoint, body, 422)
            self.assertEqual(self.api(self.library)["entries"], [saved])
            self.assertEqual((archive.read_bytes(), copy.read_bytes()), original)
            self.compare_indexed(saved, config, cards, expected)
        with self.server(*self.flags):
            self.assertEqual(self.api(self.library)["entries"], [saved])
            self.compare_indexed(saved, config, cards, expected)

    def test_disabled_and_incompatible_modes(self):
        entry = "a" * 32
        with self.server():
            self.assertEqual(self.api(self.library), dict(enabled=False, entries=[]))
            line, config = self.example()
            self.api(f"jobs/{entry}/practice", dict(line=line), 403)
            self.api(f"jobs/{entry}/practice-index", dict(entry=entry, line=line), 403)
            self.api(self.library + "/open", dict(entry=entry, request=config), 403)
            self.api(self.library + "/flop", dict(entry=entry, line=line, runout=[]), 403)
            self.api(self.library + "/view", dict(entry=entry, line=line, runout=["2s"]), 403)
            self.api(self.library + "/" + entry, status=403, method="DELETE")
        account = Path(self.directory.parent) / "accounts.json"
        account.write_text(json.dumps([dict(username="test", role="member", key_hash="a" * 64)]))
        for flags, env in ((self.flags[1:], self.env), (self.flags, dict(self.env, POKERLAB_ACCOUNTS=str(account)))):
            start = subprocess.run(self.command + flags, env=env, capture_output=True, timeout=10)
            self.assertNotEqual(start.returncode, 0)
            self.assertIn(b"--practice-library", start.stderr)

    def test_restart_and_reopen(self):
        with self.server(*self.flags):
            self.assertEqual(self.api(self.library), dict(enabled=True, entries=[]))
            line, config = self.example()
            self.assertGreater(len(json.dumps(config)), 8192)
            job = self.api("jobs", config, 202)["id"]
            original = self.wait(job)
            save = f"jobs/{job}/practice"
            for bad in (line.replace("b2-", "b1-"), line.replace("Js", "Jd"),
                        line.replace("~m1", "-expired~m1"), line.split("~")[0]):
                self.api(save, dict(line=bad), 422)
            self.assertEqual(self.api(self.library)["entries"], [])
            first = self.api(save, dict(line=line))
            saved = self.api(save, dict(line=line))
            self.assertCountEqual(saved, SCHEMAS["PracticeEntry"]["required"])
            self.assertRegex(saved["entry"], SCHEMAS["PracticeId"]["pattern"])
            self.assertNotEqual(first["entry"], saved["entry"])
            self.assertEqual(saved["line"], line)
            self.assertEqual(saved["bytes"], original["checkpoint_bytes"])
            self.assertEqual(saved["iterations"], original["result"]["iterations"])
            self.assertAlmostEqual(saved["mean_gap_pct"], 50 * original["result"]["gap"] / config["pot"])
            for key in ("board", "pot", "stack"):
                self.assertEqual(saved[key], config[key])
            for side in ("oop", "ip"):
                self.assertEqual(saved[side], len(config[side]))
            self.assertEqual(self.api(self.library)["entries"], [saved])

        with self.server(*self.flags):
            self.assertEqual(self.api(self.library)["entries"], [saved])
            op, flop = self.library + "/open", self.library + "/flop"
            entry = saved["entry"]
            self.api(self.library + "/" + first["entry"], status=404, method="DELETE")
            for path in (op, flop):
                self.api(path, dict(entry=first["entry"], request=config), 404)
                self.api(path, dict(entry=entry, line=line.split("~")[0], runout=[]), 409)
                for body in (dict(entry=entry, line=line), dict(entry=entry, runout=[]),
                             dict(entry=entry, line=line, runout=[], request=config),
                             dict(entry=entry, request=config, runout=[])):
                    self.api(path, body, 422)
                for cards in (["Js"], ["2s", "2s"], ["2s", "3s", "4s"], ["xx"]):
                    self.api(path, dict(entry=entry, request=dict(config, export_runout=cards)), 422)
                for change in (dict(iterations=2), dict(stack=config["stack"] - 1),
                               dict(oop=config["oop"][:-1]), dict(backend="auto")):
                    self.api(path, dict(entry=entry, request=dict(config, **change)), 409)
            self.api(flop, dict(entry=entry, request=dict(config, export_runout=["2s"])), 422)
            self.api(flop, dict(entry=entry, line=line, runout=["2s"]), 422)
            for selector in (dict(entry=entry, request=config), dict(entry=entry, line=line, runout=[])):
                fast = self.api(flop, selector)
                self.assertCountEqual(fast, SCHEMAS["PracticeFlopResult"]["required"])
                self.assertEqual(fast["request"], config)
                self.assertEqual(fast["result"], original["result"])
            self.assertEqual(self.api(self.library)["entries"], [saved])
            opened = self.api(op, dict(entry=entry, request=dict(config, export_runout=["2s"])), 202)
            self.assertCountEqual(opened, SCHEMAS["PracticeOpened"]["required"])
            self.assertEqual(opened["request"], dict(config, export_runout=["2s"]))
            self.assertEqual(opened["opened_at"], saved["iterations"])
            restored = self.wait(opened["id"])
            self.api(f'jobs/{opened["id"]}/practice', dict(line=line), 422)
            self.assertEqual(restored["opened_at"], saved["iterations"])
            self.assertEqual(restored["result"]["iterations"], saved["iterations"])
            self.assertTrue(any(n["board"] == config["board"] + ["2s"] for n in restored["result"]["nodes"]))
            view = self.api("jobs/" + opened["id"] + "/view", dict(runout=[]))
            self.assertEqual(view["result"]["nodes"][0]["combos"], original["result"]["nodes"][0]["combos"])
            saved_open = self.api(op, dict(entry=entry, line=line, runout=["2s"]), 202)
            self.assertEqual(saved_open["request"], opened["request"])
            self.assertEqual(self.wait(saved_open["id"])["result"]["nodes"], restored["result"]["nodes"])
            path = self.library + "/" + entry
            self.assertEqual(self.api(path, method="DELETE"), {"deleted": True})
            self.api(path, status=404, method="DELETE")
            self.api(op, dict(entry=entry, request=config), 404)
            self.api(flop, dict(entry=entry, line=line, runout=[]), 404)
            self.assertEqual(self.api(self.library)["entries"], [])

    def test_edited_ranges_and_damaged_archive(self):
        with self.server(*self.flags):
            line, config = self.example()
            # Keep every combination but change just one weight. Equality of
            # range sizes or the board alone is insufficient to authorize reuse.
            altered = [dict(r) for r in config["ip"]]
            altered[0]["weight"] /= 2
            job = self.api("jobs", dict(config, ip=altered), 202)["id"]
            self.wait(job)
            self.api(f"jobs/{job}/practice", dict(line=line), 422)
            self.assertEqual(self.api(self.library)["entries"], [])
            job = self.api("jobs", config, 202)["id"]
            self.wait(job)
            saved = self.api(f"jobs/{job}/practice", dict(line=line))
            self.assertRegex(saved["entry"], SCHEMAS["PracticeId"]["pattern"])
            # The small flop copy has a separate integrity check. Keep each
            # file length unchanged so that the digest must detect corruption.
            def flip(suffix):
                file = self.directory / (saved["entry"] + suffix)
                self.flip_byte(file, file.stat().st_size - 1)
            select = dict(entry=saved["entry"], request=config)
            flip(".flop")
            self.api(self.library + "/flop", select, 422)
            flip(".flop")
            flip(".rrcp")
            self.api(self.library + "/open", select, 422)
            # A same-size change to the main archive is intentionally not
            # checked by the fast projection, but a truncated file must fail.
            self.api(self.library + "/flop", select)
            with (self.directory / (saved["entry"] + ".rrcp")).open("r+b") as f:
                f.truncate(1)
            self.api(self.library + "/flop", select, 422)


if __name__ == "__main__":
    unittest.main(verbosity=2)
