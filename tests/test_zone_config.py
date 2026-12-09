"""Drawn entry line / department boxes / exit zone: stored as frame fractions, reloaded reliably,
and written to camera_config.json under a lock so writers never drop each other's changes."""
import json
import os
import threading

import cv2

from app.core.config_file import locked_json
from app.core.zone_coords import box_to_normalized, box_to_pixels, is_normalized, line_to_pixels
from app.schemas.camera import EntryLineConfig
from app.schemas.department import DepartmentUpdate
from app.vision.entry_counter import EntryLineCounter
from app.vision.tracker import TrackedPerson
from local_detector import ZoneManager

W, H = 1280, 720


def _write(path, data, mtime=None):
    path.write_text(json.dumps(data), encoding="utf-8")
    if mtime is not None:
        os.utime(path, (mtime, mtime))


def _cam(**cam):
    return {"cameras": {"101": cam}}


def _zm(path, width=W, height=H, **kw):
    cam = json.loads(path.read_text(encoding="utf-8"))["cameras"]["101"] if path.exists() else {}
    return ZoneManager(
        config_path=str(path),
        camera_channel="101",
        entry_line_cfg=cam.get("entry_line"),
        sections_cfg=cam.get("sections"),
        exit_zone_cfg=cam.get("exit_zone"),
        frame_width=width,
        frame_height=height,
        **kw,
    )


# --- coordinate helpers -------------------------------------------------------------------------

def test_fractions_and_legacy_pixels_both_load():
    assert is_normalized([0.1, 0.2, 0.9, 1.0])
    assert is_normalized([0, 0, 0, 0])
    assert not is_normalized([17, 283, 398, 609])
    assert box_to_pixels([0.25, 0.5, 0.75, 1.0], W, H) == [320, 360, 960, 720]
    assert box_to_pixels([17, 283, 398, 609], W, H) == [17, 283, 398, 609]  # legacy pixels untouched
    assert box_to_pixels(None, W, H) == [0, 0, 0, 0]
    assert box_to_pixels([1, 2, 3], W, H) == [0, 0, 0, 0]
    # A line is converted as a unit: one point at 0..1 never turns a pixel line into fractions
    assert line_to_pixels([0, 0], [500, 300], W, H) == [[0, 0], [500, 300]]
    assert box_to_normalized([0, 0, 0, 0], W, H) == [0, 0, 0, 0]


def test_round_trip_is_within_a_pixel():
    box = [17, 283, 398, 609]
    assert box_to_pixels(box_to_normalized(box, 1920, 1080), 1920, 1080) == box


# --- ZoneManager load / save --------------------------------------------------------------------

def test_fraction_config_is_placed_on_actual_frame_size(tmp_path):
    cfg = tmp_path / "camera_config.json"
    _write(cfg, _cam(
        entry_line={"enabled": True, "p1": [0.5, 0.25], "p2": [0.5, 0.75], "direction": "forward"},
        sections=[{"id": "sales", "name": "Sales", "color": [0, 200, 255], "box": [0.1, 0.1, 0.5, 0.5]}],
        exit_zone=[0.8, 0.8, 1.0, 1.0],
    ))
    zm = _zm(cfg, 1920, 1080)
    assert zm.entry_line["p1"] == [960, 270] and zm.entry_line["p2"] == [960, 810]
    assert zm.sections[0]["box"] == [192, 108, 960, 540]
    assert zm.exit_zone == [1536, 864, 1920, 1080]


def test_legacy_pixel_config_still_works(tmp_path):
    cfg = tmp_path / "camera_config.json"
    _write(cfg, _cam(
        entry_line={"enabled": True, "p1": [684, 475], "p2": [591, 788], "direction": "forward"},
        sections=[{"id": "sales", "name": "Sales", "box": [17, 283, 398, 609]}],
    ))
    zm = _zm(cfg, 1920, 1080)
    assert zm.entry_line["p1"] == [684, 475] and zm.entry_line["p2"] == [591, 788]
    assert zm.sections[0]["box"] == [17, 283, 398, 609]


def test_save_writes_fractions_that_survive_a_resolution_change(tmp_path):
    cfg = tmp_path / "camera_config.json"
    _write(cfg, _cam(name="Entrance", sections=[{"id": "sales", "name": "Sales", "box": [0, 0, 0, 0]}]))
    zm = _zm(cfg, 1920, 1080)
    zm.entry_line = {"enabled": True, "p1": [960, 270], "p2": [960, 810], "direction": "backward"}
    zm.sections[0]["box"] = [192, 108, 960, 540]
    zm.exit_zone = [1536, 864, 1920, 1080]
    assert zm.save_to_config()

    saved = json.loads(cfg.read_text(encoding="utf-8"))["cameras"]["101"]
    assert saved["name"] == "Entrance"  # other keys kept
    assert saved["entry_line"]["p1"] == [0.5, 0.25] and saved["entry_line"]["p2"] == [0.5, 0.75]
    assert saved["entry_line"]["direction"] == "backward"
    assert saved["sections"][0]["box"] == [0.1, 0.1, 0.5, 0.5]
    assert saved["exit_zone"] == [0.8, 0.8, 1.0, 1.0]
    assert sorted(os.listdir(tmp_path)) == ["camera_config.json"]  # no lock or temp file left behind

    # Same camera, now on a 720p substream: shapes land in the same place on the floor
    zm720 = _zm(cfg, W, H)
    assert zm720.entry_line["p1"] == [640, 180] and zm720.entry_line["p2"] == [640, 540]
    assert zm720.sections[0]["box"] == [128, 72, 640, 360]


def test_drawing_a_department_box_saves_and_syncs_fractions(tmp_path, monkeypatch):
    cfg = tmp_path / "camera_config.json"
    _write(cfg, _cam(sections=[{"id": "sales", "name": "Sales", "box": [0, 0, 0, 0]}]))
    zm = _zm(cfg)
    synced = []
    monkeypatch.setattr(threading, "Thread", lambda target, daemon=True: type("T", (), {"start": lambda self: target()})())
    monkeypatch.setattr("urllib.request.urlopen", lambda req, timeout=0: synced.append(json.loads(req.data)))

    zm.active_tool = "sales"
    zm.handle_mouse(cv2.EVENT_LBUTTONDOWN, 320, 180, 0, None)
    zm.handle_mouse(cv2.EVENT_LBUTTONUP, 640, 360, 0, None)

    assert zm.sections[0]["box"] == [320, 180, 640, 360]
    saved = json.loads(cfg.read_text(encoding="utf-8"))["cameras"]["101"]["sections"][0]
    assert saved["box"] == [0.25, 0.25, 0.5, 0.5]
    assert synced == [{"box": [0.25, 0.25, 0.5, 0.5]}]


def test_save_keeps_departments_added_elsewhere(tmp_path):
    cfg = tmp_path / "camera_config.json"
    _write(cfg, _cam(sections=[{"id": "sales", "name": "Sales", "box": [0, 0, 0, 0]}]))
    zm = _zm(cfg)
    # Dashboard adds a department after the detector loaded the file
    data = json.loads(cfg.read_text(encoding="utf-8"))
    data["cameras"]["101"]["sections"].append({"id": "service", "name": "Service", "box": [0.5, 0.5, 0.9, 0.9]})
    _write(cfg, data)

    zm.sections[0]["box"] = [0, 0, 640, 360]
    zm.save_to_config()
    saved = json.loads(cfg.read_text(encoding="utf-8"))["cameras"]["101"]["sections"]
    assert [s["id"] for s in saved] == ["sales", "service"]
    assert saved[1]["box"] == [0.5, 0.5, 0.9, 0.9]
    service = next(s for s in zm.sections if s["id"] == "service")
    assert service["box"] == [640, 360, 1152, 648]  # held in pixels in memory


# --- hot reload -----------------------------------------------------------------------------------

def test_reload_applies_line_and_departments_from_one_save(tmp_path):
    cfg = tmp_path / "camera_config.json"
    _write(cfg, _cam(
        entry_line={"enabled": True, "p1": [0.1, 0.5], "p2": [0.9, 0.5], "direction": "forward"},
        sections=[{"id": "sales", "name": "Sales", "box": [0, 0, 0, 0]}],
    ), mtime=1_000_000)
    zm = _zm(cfg)

    _write(cfg, _cam(
        entry_line={"enabled": True, "p1": [0.2, 0.6], "p2": [0.8, 0.6], "direction": "backward"},
        sections=[{"id": "sales", "name": "Sales", "box": [0.1, 0.1, 0.4, 0.4]}],
    ), mtime=1_000_100)
    assert zm.check_and_reload_config()
    assert zm.sections[0]["box"] == [128, 72, 512, 288]
    assert zm.entry_line["p1"] == [256, 432] and zm.entry_line["direction"] == "backward"


def test_reload_applies_rename_and_recolour(tmp_path):
    cfg = tmp_path / "camera_config.json"
    sec = {"id": "sales", "name": "Sales", "color": [0, 200, 255], "box": [0.1, 0.1, 0.4, 0.4]}
    _write(cfg, _cam(sections=[sec]), mtime=1_000_000)
    zm = _zm(cfg)

    _write(cfg, _cam(sections=[{**sec, "name": "Sales Desk", "color": [10, 20, 30]}]), mtime=1_000_100)
    assert zm.check_and_reload_config()
    assert zm.sections[0]["name"] == "Sales Desk"
    assert zm.sections[0]["color"] == (10, 20, 30)


def test_reload_removes_a_line_deleted_in_settings(tmp_path):
    cfg = tmp_path / "camera_config.json"
    _write(cfg, _cam(entry_line={"enabled": True, "p1": [0.1, 0.5], "p2": [0.9, 0.5]}), mtime=1_000_000)
    zm = _zm(cfg)
    assert zm.entry_line is not None

    _write(cfg, _cam(entry_line=None), mtime=1_000_100)
    assert zm.check_and_reload_config()
    assert zm.entry_line is None


def test_reload_keeps_default_line_on_entrance_camera(tmp_path):
    cfg = tmp_path / "camera_config.json"
    _write(cfg, _cam(entry_line=None), mtime=1_000_000)
    zm = _zm(cfg, is_entrance=True)
    assert zm.entry_line and zm.entry_line.get("is_default")

    _write(cfg, _cam(entry_line=None, name="renamed"), mtime=1_000_100)
    zm.check_and_reload_config()
    assert zm.entry_line and zm.entry_line.get("is_default")


def test_half_written_config_is_retried_not_skipped(tmp_path):
    cfg = tmp_path / "camera_config.json"
    _write(cfg, _cam(sections=[{"id": "sales", "name": "Sales", "box": [0, 0, 0, 0]}]), mtime=1_000_000)
    zm = _zm(cfg)

    cfg.write_text('{"cameras": {"101": {"sect', encoding="utf-8")  # caught mid-write
    os.utime(cfg, (1_000_100, 1_000_100))
    assert not zm.check_and_reload_config()

    # Writer finishes within the same mtime tick: the change must still be picked up
    _write(cfg, _cam(sections=[{"id": "sales", "name": "Sales", "box": [0.1, 0.1, 0.4, 0.4]}]), mtime=1_000_100)
    assert zm.check_and_reload_config()
    assert zm.sections[0]["box"] == [128, 72, 512, 288]


# --- locked writes --------------------------------------------------------------------------------

def test_concurrent_writers_do_not_lose_updates(tmp_path):
    cfg = tmp_path / "camera_config.json"
    _write(cfg, {"count": 0})

    def bump():
        for _ in range(15):
            with locked_json(str(cfg)) as data:
                data["count"] = data.get("count", 0) + 1

    threads = [threading.Thread(target=bump) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert json.loads(cfg.read_text(encoding="utf-8"))["count"] == 60
    assert sorted(os.listdir(tmp_path)) == ["camera_config.json"]


def test_corrupt_config_is_not_overwritten(tmp_path):
    cfg = tmp_path / "camera_config.json"
    cfg.write_text("{not json", encoding="utf-8")
    try:
        with locked_json(str(cfg)) as data:
            data["x"] = 1
    except ValueError:
        pass
    assert cfg.read_text(encoding="utf-8") == "{not json"
    assert not (tmp_path / "camera_config.json.lock").exists()


# --- backend / server-side worker -----------------------------------------------------------------

def test_backend_accepts_fraction_boxes_and_detector_directions():
    assert DepartmentUpdate(box=[0.1, 0.2, 0.3, 0.4]).box == [0.1, 0.2, 0.3, 0.4]
    for d in ("forward", "backward", "both"):
        EntryLineConfig(line=[[0.1, 0.5], [0.9, 0.5]], direction=d)


def _person(tid, x, y):
    return TrackedPerson(tracker_id=tid, box=(x - 20, y - 100, x + 20, y), confidence=0.9, class_id=0)


def test_entry_counter_places_fraction_line_once_frame_size_known():
    counter = EntryLineCounter({"line": [[0.1, 0.5], [0.9, 0.5]], "direction": "top_to_bottom"})
    assert not counter.is_configured
    counter.set_frame_size(W, H)
    assert counter.p1 == (128.0, 360.0) and counter.p2 == (1152.0, 360.0)

    counter.process_frame([_person(1, 640, 340)])
    entries = counter.process_frame([_person(1, 640, 380)])
    assert [p.tracker_id for p in entries] == [1]


def test_entry_counter_pixel_line_unchanged():
    counter = EntryLineCounter({"line": [[100.0, 300.0], [500.0, 300.0]], "direction": "top_to_bottom"})
    assert counter.p1 == (100.0, 300.0)
    counter.set_frame_size(W, H)
    assert counter.p1 == (100.0, 300.0)
