"""Drawn department areas in camera_config.json must survive department syncs and dashboard saves.

Departments shared by all cameras have one DB box, but each camera draws its own area. The sync
used to copy the DB box over every camera, which erased drawings ("departments randomly deleted").
"""
import json
import uuid

from app.api.v1.cameras import _save_camera_config_locked
from app.repositories.department_repo import DepartmentRepository
from app.schemas.department import DepartmentCreate, DepartmentUpdate

ZERO = [0, 0, 0, 0]
SALES_101 = [0.1, 0.2, 0.4, 0.6]
SALES_201 = [0.5, 0.5, 0.9, 0.9]
POLY_101 = [[0.1, 0.2], [0.4, 0.2], [0.4, 0.6], [0.1, 0.6]]


def _write(path, data):
    path.write_text(json.dumps(data), encoding="utf-8")


def _read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def _sections(cfg, ch):
    return {s["id"]: s for s in cfg["cameras"][ch]["sections"]}


def _setup(db_session, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)  # the repo syncs to the relative "camera_config.json"
    cfg_path = tmp_path / "camera_config.json"
    _write(cfg_path, {"cameras": {"101": {"camera_id": str(uuid.uuid4())}, "201": {"camera_id": str(uuid.uuid4())}}})
    repo = DepartmentRepository(db_session)
    repo.create_department(DepartmentCreate(id="sales", name="Sales", box=ZERO))
    repo.create_department(DepartmentCreate(id="service", name="Service", box=ZERO))
    return repo, cfg_path


def _draw(cfg_path, ch, sec_id, box, poly=None):
    """What the detector's save_to_config does before it PATCHes the box."""
    cfg = _read(cfg_path)
    for s in cfg["cameras"][ch]["sections"]:
        if s["id"] == sec_id:
            s["box"] = box
            if poly:
                s["poly"] = poly
    _write(cfg_path, cfg)


def test_drawing_on_one_camera_keeps_other_cameras_drawings(db_session, tmp_path, monkeypatch):
    repo, cfg_path = _setup(db_session, tmp_path, monkeypatch)
    _draw(cfg_path, "101", "sales", SALES_101, POLY_101)
    repo.update_department("sales", DepartmentUpdate(box=SALES_101))
    _draw(cfg_path, "201", "sales", SALES_201)
    repo.update_department("sales", DepartmentUpdate(box=SALES_201))

    cfg = _read(cfg_path)
    assert _sections(cfg, "101")["sales"]["box"] == SALES_101
    assert _sections(cfg, "101")["sales"]["poly"] == POLY_101
    assert _sections(cfg, "201")["sales"]["box"] == SALES_201


def test_lost_patch_does_not_wipe_drawing(db_session, tmp_path, monkeypatch):
    repo, cfg_path = _setup(db_session, tmp_path, monkeypatch)
    # Drawn on the detector, but its PATCH never reached the backend (DB box stays zero).
    _draw(cfg_path, "101", "sales", SALES_101)
    # Any later department change runs the sync.
    repo.update_department("service", DepartmentUpdate(name="Service desk"))

    cfg = _read(cfg_path)
    assert _sections(cfg, "101")["sales"]["box"] == SALES_101
    assert _sections(cfg, "101")["service"]["name"] == "Service desk"


def test_clearing_on_one_camera_only_clears_that_camera(db_session, tmp_path, monkeypatch):
    repo, cfg_path = _setup(db_session, tmp_path, monkeypatch)
    _draw(cfg_path, "101", "sales", SALES_101)
    _draw(cfg_path, "201", "sales", SALES_201)
    _draw(cfg_path, "201", "sales", ZERO)
    repo.update_department("sales", DepartmentUpdate(box=ZERO))

    cfg = _read(cfg_path)
    assert _sections(cfg, "101")["sales"]["box"] == SALES_101
    assert _sections(cfg, "201")["sales"]["box"] == ZERO


def test_turning_department_off_and_on_restores_drawing(db_session, tmp_path, monkeypatch):
    repo, cfg_path = _setup(db_session, tmp_path, monkeypatch)
    _draw(cfg_path, "101", "sales", SALES_101, POLY_101)
    repo.update_department("sales", DepartmentUpdate(is_active=False))
    assert "sales" not in _sections(_read(cfg_path), "101")

    repo.update_department("sales", DepartmentUpdate(is_active=True))
    sales = _sections(_read(cfg_path), "101")["sales"]
    assert sales["box"] == SALES_101
    assert sales["poly"] == POLY_101

    repo.delete_department("sales")
    assert "hidden_sections" not in _read(cfg_path)["cameras"]["101"]


def test_dashboard_camera_save_keeps_newer_drawings(db_session, tmp_path, monkeypatch):
    repo, cfg_path = _setup(db_session, tmp_path, monkeypatch)
    stale_page_copy = _read(cfg_path)  # dashboard loaded Settings before the area was drawn
    _draw(cfg_path, "101", "sales", SALES_101)

    stale_page_copy["cameras"]["101"]["name"] = "Front door"
    _save_camera_config_locked(stale_page_copy, db_session, str(cfg_path))

    cfg = _read(cfg_path)
    assert cfg["cameras"]["101"]["name"] == "Front door"
    assert _sections(cfg, "101")["sales"]["box"] == SALES_101
