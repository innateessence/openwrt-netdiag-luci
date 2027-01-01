"""Check the native retention policy against real history files."""

from datetime import datetime, timezone
import errno
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from netdiag import retention, worker


def utc(iso):
    return int(datetime.fromisoformat(iso).replace(tzinfo=timezone.utc).timestamp())


def row(iso, **extra):
    return json.dumps({"wan_interface": "eth0", "ts": utc(iso), **extra}).encode() + b"\n"


class RetentionTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.history = self.root / "history"
        self.history.mkdir(mode=0o700)

    def write(self, day, *data):
        path = self.history / (day + ".jsonl")
        path.write_bytes(b"".join(data))
        return path

    def enforce(self, now="2027-01-01T12:34:56", count=None, unit="days", size=None):
        profile = dict(retention_count=count, retention_unit=unit, retention_bytes=size)
        return retention.enforce(self.history, profile, utc(now))

    def test_no_limits_no_directory_access(self):
        with patch.object(Path, "iterdir", side_effect=AssertionError):
            self.assertFalse(self.enforce())

    def test_exact_size_and_next_whole_record(self):
        a, b, c = (row(f"2026-12-31T0{hour}:00:00") for hour in (1, 2, 3))
        self.write("2026-12-29", row("2026-12-29"))
        older = self.write("2026-12-31", a, b, c)
        latest = self.write("2027-01-01", row("2027-01-01"))
        size = latest.stat().st_size + len(b + c)
        self.assertTrue(self.enforce(size=size))
        self.assertEqual(older.read_bytes(), b + c)
        self.assertEqual(len(list(self.history.iterdir())), 2)
        self.assertEqual(older.stat().st_mode & 0o777, 0o600)
        self.assertFalse(self.enforce(size=size))
        self.assertTrue(self.enforce(size=size - 1))
        self.assertEqual(older.read_bytes(), c)
        self.assertTrue(self.enforce(size=1))
        self.assertEqual(list(self.history.iterdir()), [])

    def test_rolling_utc_days_and_malformed_rows(self):
        old = self.write("2026-12-30", b"corrupt")
        previous = row("2026-12-31T12:34:55")
        exact = row("2026-12-31T12:34:56")
        live = row("2026-12-31T18:59:50")
        damaged = b"\xff\n"
        path = self.write("2026-12-31", previous, damaged, exact, live, previous)
        newest = self.write("2027-01-01", row("2027-01-01T12:34:00"))
        self.assertTrue(self.enforce(count=1))
        self.assertFalse(old.exists())
        self.assertEqual(path.read_bytes(), damaged + exact + live)
        self.assertFalse(self.enforce(count=1))
        self.assertTrue(newest.exists())

    def test_oversized_record_never_consumes_an_older_records_budget(self):
        # An existing record can exceed a newly reduced cap, even with the
        # collector's guard against writing new oversized samples.
        a = row("2026-12-31T12:35")
        b = row("2027-01-01T08:30")
        too_big = row("2027-01-01T08:31", note="x" * 500)
        earlier = self.write("2026-12-31", a)
        today = self.write("2027-01-01", b, too_big)
        self.assertTrue(self.enforce(size=len(a + b), count=1))
        self.assertEqual(earlier.read_bytes(), a)
        self.assertEqual(today.read_bytes(), b)
        self.assertFalse(self.enforce(size=len(a + b), count=1))

    def test_oversized_day_does_not_drop_eligible_records_on_other_dates(self):
        a = row("2026-12-30")
        b = row("2027-01-01")
        old = self.write("2026-12-30", a)
        oversized = self.write("2026-12-31", row("2026-12-31", note="x" * 500))
        new = self.write("2027-01-01", b)
        self.enforce(size=len(a + b))
        self.assertFalse(oversized.exists())
        self.assertEqual(old.read_bytes() + new.read_bytes(), a + b)

    def test_size_prefers_timestamps_after_clock_rollback(self):
        newer = row("2026-12-31T18:00")
        older = row("2026-12-31T14:00")
        middle = row("2026-12-31T16:00")
        path = self.write("2026-12-31", newer, older, middle)
        self.enforce(size=len(newer + middle), count=1)
        self.assertEqual(path.read_bytes(), newer + middle)
        self.enforce(size=len(newer))
        self.assertEqual(path.read_bytes(), newer)

    def test_timestamp_tie_prefers_last_append(self):
        first = row("2027-01-01T08:31", label="a")
        second = row("2027-01-01T08:31", label="b")
        path = self.write("2027-01-01", first, second)
        self.enforce(size=len(second))
        self.assertEqual(path.read_bytes(), second)

    def test_free_whole_days_before_staging_a_partial_day(self):
        for by_age in (True, False):
            with self.subTest(by_age=by_age):
                expired = self.write("2026-12-30", row("2026-12-30", note="x" * 4096))
                keep = row("2026-12-31T18:00")
                path = self.write("2026-12-31", row("2026-12-31T01:00"), keep)
                original = retention._copy

                def tight_volume(*args):
                    if expired.exists():
                        raise OSError(errno.ENOSPC, "No room to compact history")
                    original(*args)

                policy = {"count": 1} if by_age else {"size": len(keep)}
                with patch.object(retention, "_copy", side_effect=tight_volume):
                    self.assertTrue(self.enforce(**policy))
                self.assertFalse(expired.exists())
                self.assertEqual(path.read_bytes(), keep)

    def test_subtract_calendar_periods_clipping_month_end(self):
        cases = (
            ("2024-03-31T12:00", 1, "months", "2024-02-29"),
            ("2025-05-31T12:00", 3, "months", "2025-02-28"),
            ("2024-02-29T12:00", 1, "years", "2023-02-28"),
            ("2027-02-01T12:00", 3, "months", "2026-11-01"),
        )
        for now, count, unit, day in cases:
            with self.subTest(now=now):
                exact = row(day + "T12:00")
                path = self.write(day, row(day + "T11:59:59"), exact)
                self.assertTrue(self.enforce(now, count, unit))
                self.assertEqual(path.read_bytes(), exact)
                path.unlink()
        self.write("1970-01-02", row("1970-01-02"))
        self.assertFalse(self.enforce(count=365000, unit="years"))

    def test_time_and_size_in_one_boundary_date(self):
        expired = row("2026-12-31T00:00")
        first = row("2026-12-31T16:00")
        second = row("2026-12-31T21:30")
        newest = row("2027-01-01T08:31")
        path = self.write("2026-12-31", expired, first, expired, second)
        self.write("2027-01-01", newest)
        self.enforce(count=1, size=len(first + second + newest))
        self.assertEqual(path.read_bytes(), first + second)
        self.enforce(count=1, size=len(second + newest))
        self.assertEqual(path.read_bytes(), second)
        self.enforce(now="2027-01-01T23:30", count=1, size=10**9)
        self.assertFalse(path.exists())

    def test_archives_outside_boundary_are_not_read(self):
        # Sparse files stand in for a large deployment.
        old = self.write("2026-01-01")
        recent = self.write("2026-12-31")
        limit = 10_000_000_000
        os.truncate(old, limit)
        os.truncate(recent, limit)
        with patch.object(Path, "open", side_effect=AssertionError):
            self.assertTrue(self.enforce(size=limit))
        self.assertFalse(old.exists())
        self.assertEqual(recent.stat().st_size, limit)

    def test_large_or_torn_line_does_not_split_next_record(self):
        valid = row("2027-01-01T12:00", note="OK")
        broken = b"?" * (3 * retention.BLOCK) + b"\n"
        path = self.write("2027-01-01", broken, valid)
        self.enforce(size=len(valid) + 2 * retention.BLOCK)
        self.assertEqual(path.read_bytes(), valid)

    def test_ignore_unowned_paths_and_clean_interrupted_trims(self):
        other = self.root / "private"
        other.write_bytes(b"keep")
        symlink = self.history / "2024-01-01.jsonl"
        symlink.symlink_to(other)
        hardlink = self.history / "2024-01-02.jsonl"
        os.link(other, hardlink)
        invalid = self.write("2024-02-31", b"keep")
        directory = self.history / "2024-03-01.jsonl"
        directory.mkdir()
        junk = self.history / "notes.txt"
        junk.write_text("keep")
        temp = self.history / "2024-01-03.jsonl.trim"
        temp.write_bytes(b"abandoned")
        self.enforce(count=1, size=1)
        self.assertFalse(temp.exists())
        self.assertTrue(symlink.is_symlink() and hardlink.exists() and directory.is_dir())
        self.assertEqual(other.read_bytes(), b"keep")
        self.assertTrue(invalid.exists() and junk.exists())

    def test_fallback_streams_whole_records_without_kernel_copy(self):
        live = row("2026-12-31T18:59:50", note="x" * (2 * retention.BLOCK))
        path = self.write("2026-12-31", row("2026-12-31T01:00"), live)
        unsupported = OSError(errno.EOPNOTSUPP, "unsupported")
        with patch.object(os, "copy_file_range", side_effect=unsupported, create=True):
            self.enforce(count=1)
        self.assertEqual(path.read_bytes(), live)

    def test_failed_replacement_leaves_original_intact(self):
        data = row("2026-12-31T07:00") + row("2026-12-31T17:00")
        path = self.write("2026-12-31", data)
        with patch.object(os, "replace", side_effect=OSError("storage unavailable")):
            with self.assertRaises(OSError):
                self.enforce(count=1)
        self.assertEqual(path.read_bytes(), data)
        self.assertEqual(list(self.history.iterdir()), [path])

    def test_worker_preserves_existing_files_when_collector_skips_a_sample(self):
        ts = "2027-01-01T08:31"
        existing = row("2027-01-01T08:30")
        path = self.write("2027-01-01", existing)
        report = {"ts": utc(ts), "history": {"status": "sample_too_large"}}
        policy = {"retention_bytes": 1, "retention_count": None, "retention_unit": "days"}
        worker.apply_retention(self.history, policy, report)
        self.assertEqual(path.read_bytes(), existing)
        self.assertEqual(report["history"]["status"], "sample_too_large")

    def test_clock_rollback_across_midnight_does_not_report_oversized_sample(self):
        new = row("2027-01-02T00:01")
        path = self.write("2027-01-02", new)
        ts = "2027-01-01T23:58"
        old = self.write("2027-01-01", row(ts))
        report = {"ts": utc(ts), "history": {"status": "recording"}}
        policy = {"retention_bytes": len(new), "retention_count": None, "retention_unit": "days"}
        worker.apply_retention(self.history, policy, report)
        self.assertFalse(old.exists())
        self.assertEqual(path.read_bytes(), new)
        self.assertEqual(report["history"]["status"], "recording")

    def test_worker_can_evict_during_a_storage_pause(self):
        path = self.write("2026-12-01", row("2026-12-01"))
        report = {"ts": utc("2027-01-01"), "history": {"status": "storage_full"}}
        policy = {"retention_bytes": None, "retention_count": 7, "retention_unit": "days"}
        worker.apply_retention(self.history, policy, report)
        self.assertFalse(path.exists())
        self.assertEqual(report["history"]["status"], "storage_full")

    def test_worker_surfaces_retention_failure_but_keeps_readings(self):
        ts = "2027-01-01T08:31"
        sample = row(ts)
        report = {"ts": utc(ts), "history": {"status": "recording"}, "sample": json.loads(sample)}
        path = self.write("2027-01-01", row("2027-01-01"), sample)
        policy = {"retention_bytes": len(sample), "retention_count": None, "retention_unit": "days"}
        with patch.object(os, "replace", side_effect=OSError("storage unavailable")), \
                patch("sys.stderr"):
            worker.apply_retention(self.history, policy, report)
        self.assertEqual(report["history"]["status"], "retention_error")
        self.assertEqual(report["sample"], json.loads(sample))
        self.assertTrue(path.read_bytes().endswith(sample))
