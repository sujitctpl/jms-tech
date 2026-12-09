"""Frame-rate limits come from the camera's role unless the camera or the command line overrides them."""
from local_detector import resolve_fps_budget

CONFIG = {"fps_budget": {"entrance": {"max_fps": 15, "idle_fps": 5},
                         "interior": {"max_fps": 4, "idle_fps": 1}}}


def test_role_defaults():
    assert resolve_fps_budget(None, "max_fps", {}, CONFIG, "entrance") == (15.0, "entrance default")
    assert resolve_fps_budget(None, "idle_fps", {}, CONFIG, "entrance") == (5.0, "entrance default")
    assert resolve_fps_budget(None, "max_fps", {}, CONFIG, "interior") == (4.0, "interior default")
    assert resolve_fps_budget(None, "idle_fps", {}, CONFIG, "interior") == (1.0, "interior default")


def test_camera_value_beats_role_and_flag_beats_camera():
    cam = {"max_fps": 8}
    assert resolve_fps_budget(None, "max_fps", cam, CONFIG, "interior") == (8.0, "camera")
    assert resolve_fps_budget(0.0, "max_fps", cam, CONFIG, "interior") == (0.0, "command line")


def test_old_global_key_and_no_limit_fallbacks():
    assert resolve_fps_budget(None, "max_fps", {}, {"max_fps": 10}, "interior") == (10.0, "global")
    assert resolve_fps_budget(None, "max_fps", None, {}, "entrance") == (0.0, "none")
