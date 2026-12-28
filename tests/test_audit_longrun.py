"""Unit tests only. No test fixtures are written as acceptance evidence."""
import unittest

from audit_longrun import audit


class Checks(unittest.TestCase):
    @staticmethod
    def example():
        # Minimal first sample for progress-mode validation only.
        return dict(status="running", sha256="tag", server_pid=2, harness_pid=1,
                    seconds=86460, interval=6, max_tick_s=.2,
                    start="2026-01-01T00:00:00+00:00", elapsed_s=.2,
                    updated="2026-01-01T00:00:00+00:00",
                    samples=[dict(t=.2, moves=0, bytes=90)],
                    moves=0, frames=1, hands=0, fallbacks=0, required_expiries=2,
                    auth_expiries=0, auth_events=[], idle_file_removed=False)

    def test_running_rejected_by_default(self):
        data = self.example()
        self.assertFalse(audit(data, "tag", progress=True)["record_complete"])
        with self.assertRaisesRegex(ValueError, "incomplete"):
            audit(data, "tag")

    def test_executable_binding(self):
        with self.assertRaisesRegex(ValueError, "mismatch"):
            audit(self.example(), "wrong", progress=True)

    def test_no_shortcuts(self):
        for field, value in (("status", "failed"), ("seconds", 60),
                             ("max_tick_s", 55), ("auth_expiries", 2),
                             ("required_expiries", 1), ("moves", 1),
                             ("frames", 0), ("updated", "2026-01-02T00:00:00+00:00")):
            with self.subTest(field=field), self.assertRaises(ValueError):
                audit(dict(self.example(), **{field: value}), "tag", progress=True)

    def test_incomplete_record_with_success_label(self):
        data = dict(self.example(), status="passed", continuous_s=.2,
                    final_restart_verified=True)
        with self.assertRaisesRegex(ValueError, "duration"):
            audit(data, "tag")

    def test_missing_heartbeat(self):
        data = self.example()
        data["samples"].append(dict(t=370, moves=3, bytes=90))
        data.update(elapsed_s=370, updated="2026-01-01T00:06:10+00:00", moves=3)
        with self.assertRaisesRegex(ValueError, "sampling interrupted"):
            audit(data, "tag", progress=True)


if __name__ == "__main__":
    unittest.main()
