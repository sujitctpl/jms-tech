"""Only one camera may be the entrance: it alone counts walk-ins and handles visitor exits.

Marking a second camera moves the entrance to it (the previous one becomes a floor camera); with no
new mark, the existing entrance is kept, preferring channel 101.
"""
from app.api.v1.cameras import enforce_single_entrance


def _flags(cams):
    return {ch: c.get("is_entrance") for ch, c in cams.items()}


def test_newly_marked_camera_takes_over_the_entrance():
    old = {"101": {"is_entrance": True}, "201": {"is_entrance": False}}
    new = {"101": {"is_entrance": True}, "201": {"is_entrance": True}}
    change = enforce_single_entrance(new, old)
    assert _flags(new) == {"101": False, "201": True}
    assert change == {"entrance": "201", "unmarked": ["101"]}


def test_existing_two_entrances_keep_101():
    old = {"101": {"is_entrance": True}, "C6": {"is_entrance": True}, "201": {}}
    new = {"101": {"is_entrance": True}, "C6": {"is_entrance": True}, "201": {}}
    change = enforce_single_entrance(new, old)
    assert _flags(new) == {"101": True, "C6": False, "201": False}
    assert change == {"entrance": "101", "unmarked": ["C6"]}


def test_101_without_flag_counts_as_the_entrance():
    old = {"101": {}, "C6": {"is_entrance": False}}
    new = {"101": {}, "C6": {"is_entrance": True}}  # C6 newly marked
    enforce_single_entrance(new, old)
    assert _flags(new) == {"101": False, "C6": True}


def test_newly_added_entrance_camera_wins():
    old = {"101": {"is_entrance": True}}
    new = {"101": {"is_entrance": True}, "501": {"is_entrance": True}}
    enforce_single_entrance(new, old)
    assert _flags(new) == {"101": False, "501": True}


def test_single_entrance_is_left_alone_and_none_is_allowed():
    cams = {"101": {"is_entrance": True}, "201": {"is_entrance": False}}
    assert enforce_single_entrance(cams, dict(cams)) is None
    assert _flags(cams) == {"101": True, "201": False}
    none = {"101": {"is_entrance": False}, "201": {"is_entrance": False}}
    assert enforce_single_entrance(none, dict(none)) is None
