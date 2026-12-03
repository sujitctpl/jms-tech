"""Department counters count unique visitors: re-entering a department never adds a second visitor."""
from local_detector import ZoneManager

SALES_BOX = [100, 100, 400, 400]
INSIDE = (200.0, 150.0, 260.0, 350.0)   # person box fully inside SALES_BOX
OUTSIDE = (700.0, 150.0, 760.0, 350.0)  # person box well outside


def _zone_manager(tmp_path):
    return ZoneManager(
        config_path=str(tmp_path / "camera_config.json"),
        sections_cfg=[{"id": "sales", "name": "Sales", "box": SALES_BOX}],
    )


def _dwell(zm, obj_id, box, frames=12):
    for _ in range(frames):
        zm.process({obj_id: box})


def test_same_track_leaves_and_reenters_counts_once(tmp_path):
    zm = _zone_manager(tmp_path)
    _dwell(zm, 1, INSIDE)
    _dwell(zm, 1, OUTSIDE)
    _dwell(zm, 1, INSIDE)
    assert zm.section_totals["sales"] == 1


def test_new_track_with_known_identity_counts_once(tmp_path):
    zm = _zone_manager(tmp_path)
    zm.set_identity(1, "VIS-2026-0001")
    _dwell(zm, 1, INSIDE)
    _dwell(zm, 1, OUTSIDE)
    # Tracker ID switch; identity is known before the dwell threshold.
    zm.set_identity(2, "VIS-2026-0001")
    _dwell(zm, 2, INSIDE)
    assert zm.section_totals["sales"] == 1


def test_late_identification_removes_duplicate(tmp_path):
    zm = _zone_manager(tmp_path)
    zm.set_identity(1, "VIS-2026-0001")
    _dwell(zm, 1, INSIDE)
    _dwell(zm, 1, OUTSIDE)
    # New tracker ID re-enters anonymously (back to camera), so it is counted at first...
    _dwell(zm, 2, INSIDE)
    assert zm.section_totals["sales"] == 2
    # ...then face re-ID links it to the same visitor and the duplicate is taken back.
    zm.set_identity(2, "VIS-2026-0001")
    assert zm.section_totals["sales"] == 1
    # Repeated identity updates must not decrement again.
    zm.set_identity(2, "VIS-2026-0001")
    _dwell(zm, 2, INSIDE)
    assert zm.section_totals["sales"] == 1


def test_anonymous_first_then_identified_keeps_count(tmp_path):
    zm = _zone_manager(tmp_path)
    _dwell(zm, 1, INSIDE)
    zm.set_identity(1, "VIS-2026-0001")  # claims ownership, no decrement
    zm.set_identity(1, "VIS-2026-0001")
    assert zm.section_totals["sales"] == 1


def test_different_visitors_each_count(tmp_path):
    zm = _zone_manager(tmp_path)
    zm.set_identity(1, "VIS-2026-0001")
    zm.set_identity(2, "VIS-2026-0002")
    _dwell(zm, 1, INSIDE)
    _dwell(zm, 2, INSIDE)
    assert zm.section_totals["sales"] == 2
