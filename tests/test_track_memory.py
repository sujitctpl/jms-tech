"""Track memory must last the same time in seconds whatever the camera's frame rate.

Frame-counted buffers (ByteTrack track_buffer, body/face persistence, visual coast) were validated on
entrance camera 101 at ~19 fps. A faster camera forgot people sooner: new tracker IDs at the door, and
exits matched by clothing instead of by track.
"""
from types import SimpleNamespace

from local_detector import TRACK_MEMORY_REFERENCE_FPS, TrackMemoryScaler


def _scaler(**kw):
    return TrackMemoryScaler(face_persistence=8, body_persistence=26, max_visual_coast=20, **kw)


def _feed(scaler, fps, n=400):
    for _ in range(n):
        scaler.observe_frame_interval(1.0 / fps)


def _smoother():
    return SimpleNamespace(face_persistence=8, body_persistence=26, max_visual_coast=20)


def test_reference_rate_keeps_configured_frames():
    s = _scaler()
    _feed(s, TRACK_MEMORY_REFERENCE_FPS)
    assert not s.maybe_rescale(now=100.0)
    assert s.scale == 1.0
    assert (s.frames("face"), s.frames("body"), s.frames("coast"), s.frames("primary", 150)) == (8, 26, 20, 150)


def test_no_measurement_means_no_change():
    s = _scaler()
    assert not s.maybe_rescale(now=100.0)
    assert s.frames("primary", 150) == 150


def test_faster_camera_gets_more_frames_for_the_same_seconds():
    s = _scaler()
    _feed(s, 30.0)
    assert s.maybe_rescale(now=100.0)
    assert abs(s.scale - 30.0 / 19.0) < 0.01
    # Same seconds as at 19 fps: 150 frames -> 7.9 s -> ~237 frames at 30 fps
    assert s.frames("primary", 150) == round(150 * 30.0 / 19.0)
    assert abs(s.frames("primary", 150) / 30.0 - 150 / 19.0) < 0.05
    assert s.frames("body") == round(26 * 30.0 / 19.0)


def test_slower_camera_gets_fewer_frames_with_minimums():
    s = _scaler()
    _feed(s, 4.0)
    assert s.maybe_rescale(now=100.0)
    assert s.frames("face") == 2  # 8 * 4/19 = 1.7 -> minimum 2
    assert s.frames("coast") == max(2, round(20 * 4 / 19))
    assert s.frames("body") == 5  # 26 * 4/19 = 5.5 -> 5
    assert s.frames("primary", 30) == 10  # minimum


def test_small_drift_is_not_applied_and_checks_are_spaced():
    s = _scaler()
    _feed(s, 20.0)  # +5 %
    assert not s.maybe_rescale(now=100.0)
    _feed(s, 30.0)
    assert not s.maybe_rescale(now=102.0)  # within apply interval
    assert s.maybe_rescale(now=106.0)


def test_stalls_and_idle_gaps_are_ignored():
    s = _scaler()
    _feed(s, 19.0)
    for _ in range(50):
        s.observe_frame_interval(3.0)  # camera 401-style stall / idle throttle gap
    assert abs(s.measured_fps() - 19.0) < 0.1


def test_absurd_rates_are_clamped():
    s = _scaler()
    _feed(s, 1000.0)  # below the accepted interval: ignored
    assert s.measured_fps() is None
    _feed(s, 90.0)
    assert s.measured_fps() <= 60.0


def test_apply_sets_local_tracker_smoother_and_primary_trackers():
    s = _scaler()
    _feed(s, 30.0)
    assert s.maybe_rescale(now=100.0)
    local = SimpleNamespace(max_disappeared=26)
    smoother = _smoother()
    s.apply_local(local, smoother)
    assert local.max_disappeared == smoother.body_persistence == s.frames("body")
    assert smoother.face_persistence == s.frames("face")
    assert smoother.max_visual_coast == s.frames("coast")

    byte = SimpleNamespace(args=SimpleNamespace(track_buffer=150), max_frames_lost=150)
    s.apply_primary([byte])
    assert byte.max_frames_lost == s.frames("primary", 150)
    # Re-applying at the same scale never compounds; it always derives from track_buffer.
    s.apply_primary([byte])
    _feed(s, 19.0, n=2000)
    assert s.maybe_rescale(now=200.0)
    s.apply_primary([byte])
    assert byte.max_frames_lost == 150


def test_seconds_reflect_reference_rate():
    s = _scaler()
    assert abs(s.seconds("primary", 150) - 7.89) < 0.01
    assert abs(s.seconds("body") - 1.37) < 0.01
    assert "track buffer 150f/7.9s" in s.describe(150)
