import os
import tempfile
import time
import pytest
from app.vision.cross_camera_tracker import CrossCameraTracker


def test_staff_cross_camera_maintains_id_and_timer():
    with tempfile.TemporaryDirectory() as tmpdir:
        state_file = os.path.join(tmpdir, "test_cross_cam.json")
        cam1 = CrossCameraTracker(state_file=state_file, session_timeout=900.0, sync_interval=0.0)
        cam2 = CrossCameraTracker(state_file=state_file, session_timeout=900.0, sync_interval=0.0)

        t0 = time.time() - 264.0  # 4 minutes and 24 seconds ago (04:24)

        # 1. Camera 101 sees Kunal as track #7 at t0
        id_1, start_1 = cam1.get_or_register_staff(
            emp_id="EMP-101",
            emp_name="Kunal",
            local_track_id=7,
            local_start_ts=t0,
            camera_channel="101",
            now_ts=time.time(),
        )
        assert id_1 == 7
        assert abs(start_1 - t0) < 0.01

        # 2. Kunal walks to Camera 201 (assigned local track #46 by ByteTrack)
        t_cam2 = time.time()
        id_2, start_2 = cam2.get_or_register_staff(
            emp_id="EMP-101",
            emp_name="Kunal",
            local_track_id=46,
            local_start_ts=t_cam2,
            camera_channel="201",
            now_ts=t_cam2,
        )

        # Verified: Camera 2 maintains track ID #7 and continuous start time t0!
        assert id_2 == 7  # Maintained from Camera 1!
        assert abs(start_2 - t0) < 0.01  # Timer continues without resetting to 0!


def test_visitor_cross_camera_maintains_id_and_timer():
    with tempfile.TemporaryDirectory() as tmpdir:
        state_file = os.path.join(tmpdir, "test_cross_cam.json")
        cam1 = CrossCameraTracker(state_file=state_file, session_timeout=900.0, sync_interval=0.0)
        cam2 = CrossCameraTracker(state_file=state_file, session_timeout=900.0, sync_interval=0.0)

        t0 = time.time() - 120.0  # 2 minutes ago

        # 1. Camera 101 sees visitor VIS-2026-1041 as track #12
        id_1, start_1 = cam1.get_or_register_visitor(
            person_id="VIS-2026-1041",
            local_track_id=12,
            local_start_ts=t0,
            camera_channel="101",
            now_ts=time.time(),
        )
        assert id_1 == 12
        assert abs(start_1 - t0) < 0.01

        # 2. Visitor walks to Camera 201 (local ByteTrack gives #88)
        t_cam2 = time.time()
        id_2, start_2 = cam2.get_or_register_visitor(
            person_id="VIS-2026-1041",
            local_track_id=88,
            local_start_ts=t_cam2,
            camera_channel="201",
            now_ts=t_cam2,
        )

        # Verified: Camera 2 maintains track ID #12 and continuous start time t0!
        assert id_2 == 12
        assert abs(start_2 - t0) < 0.01


def _disk(state_file):
    import json
    with open(state_file, encoding="utf-8") as f:
        return json.load(f)


def test_a_stale_camera_does_not_erase_another_cameras_entry():
    # Each camera process keeps its own copy and only re-reads the file every sync_interval. Saving that
    # whole stale copy used to erase entries other cameras had written in between.
    with tempfile.TemporaryDirectory() as tmpdir:
        state_file = os.path.join(tmpdir, "s.json")
        cam1 = CrossCameraTracker(state_file=state_file, sync_interval=3600.0)
        cam2 = CrossCameraTracker(state_file=state_file, sync_interval=3600.0)  # never re-reads
        now = time.time()
        cam1.get_or_register_visitor("VIS-2026-1", 3, now, "101", now)
        cam2.get_or_register_visitor("VIS-2026-2", 9, now, "C6", now)
        assert set(_disk(state_file)) == {"visitor:VIS-2026-1", "visitor:VIS-2026-2"}


def test_an_older_copy_of_the_same_person_never_replaces_a_newer_one():
    with tempfile.TemporaryDirectory() as tmpdir:
        state_file = os.path.join(tmpdir, "s.json")
        cam1 = CrossCameraTracker(state_file=state_file, sync_interval=0.0)
        cam2 = CrossCameraTracker(state_file=state_file, sync_interval=0.0)
        t = time.time()
        cam1.get_or_register_visitor("VIS-2026-1", 3, t - 60, "101", t - 60)
        cam2.get_or_register_visitor("VIS-2026-1", 9, t - 60, "201", t - 30)  # same visit, seen later
        cam2.update_visitor_waiting("VIS-2026-1", 120.0, True, t)
        # cam1 still holds its older copy in memory; writing it back must not undo cam2's update.
        cam1._mark("visitor:VIS-2026-1")
        assert cam1.flush()
        entry = _disk(state_file)["visitor:VIS-2026-1"]
        assert entry["last_camera"] == "201"
        assert entry["waiting_breach"] is True
        assert entry["last_seen_ts"] == t


def test_a_busy_lock_delays_the_save_instead_of_losing_it():
    with tempfile.TemporaryDirectory() as tmpdir:
        state_file = os.path.join(tmpdir, "s.json")
        cam = CrossCameraTracker(state_file=state_file, sync_interval=0.0)
        lock = state_file + ".lock"
        with open(lock, "w") as f:
            f.write("other camera")
        now = time.time()
        cam.get_or_register_visitor("VIS-2026-7", 4, now, "101", now)
        assert not os.path.exists(state_file)  # skipped quickly, not written unlocked
        assert cam._dirty
        os.remove(lock)
        assert cam.flush()
        assert not cam._dirty
        assert "visitor:VIS-2026-7" in _disk(state_file)


def test_save_while_locked_does_not_stall_the_caller():
    with tempfile.TemporaryDirectory() as tmpdir:
        state_file = os.path.join(tmpdir, "s.json")
        cam = CrossCameraTracker(state_file=state_file, sync_interval=0.0)
        with open(state_file + ".lock", "w") as f:
            f.write("other camera")
        started = time.perf_counter()
        now = time.time()
        cam.get_or_register_staff("EMP-1", "A", 1, now, "101", now)
        assert time.perf_counter() - started < 0.5


def test_a_corrupt_file_is_replaced_not_left_blocking_saves():
    with tempfile.TemporaryDirectory() as tmpdir:
        state_file = os.path.join(tmpdir, "s.json")
        with open(state_file, "w") as f:
            f.write('{"visitor:VIS-2026-1": {"last_seen')
        cam = CrossCameraTracker(state_file=state_file, sync_interval=0.0)
        now = time.time()
        cam.get_or_register_visitor("VIS-2026-2", 4, now, "101", now)
        assert "visitor:VIS-2026-2" in _disk(state_file)
