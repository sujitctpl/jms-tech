"""Staff correction: a visitor record that was really an employee (face not recognised at the entry line)."""
import json
import os
from datetime import datetime, timezone

from app.db.models.employee import Employee
from app.db.models.person_identity import PersonIdentity
from app.services.visitor_service import VisitorService


def _setup(db, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)  # photos and the audit log go under a temp dir, not the real static/ and logs/
    os.makedirs("static/uploads/visitors")
    photo = "static/uploads/visitors/VIS-TEST-MK1_1.jpg"
    with open(photo, "wb") as f:
        f.write(b"jpg")
    db.add(Employee(employee_id="EMP-T1", name="Test Staff", department="Sales", designation="Exec"))
    t = datetime(2026, 12, 8, 5, 32, tzinfo=timezone.utc)
    db.add(PersonIdentity(person_id="VIS-TEST-MK1", created_at=t, last_seen_at=t,
                          avatar_url="/" + photo, notes="Appearance: Gray Attire | Tracker #15"))
    db.add(PersonIdentity(person_id="VIS-TEST-MK2", created_at=t, last_seen_at=t))
    db.commit()
    return photo


def test_mark_as_employee_removes_visitor_and_keeps_audit(client, db_session, tmp_path, monkeypatch):
    photo = _setup(db_session, tmp_path, monkeypatch)

    r = client.post("/api/v1/visitors/VIS-TEST-MK1/mark-employee", json={"employee_id": "EMP-T1"})

    assert r.status_code == 200
    assert r.json()["employee_name"] == "Test Staff"
    svc = VisitorService(db_session)
    assert svc.repo.get_by_person_id("VIS-TEST-MK1") is None
    assert svc.repo.get_by_person_id("VIS-TEST-MK2") is not None  # other visitors untouched
    assert not os.path.exists(photo)
    assert os.path.exists("static/uploads/reclassified_staff/EMP-T1_VIS-TEST-MK1_1.jpg")
    with open("logs/visitor_reclassified.jsonl", encoding="utf-8") as f:
        audit = json.loads(f.readline())
    assert audit["person_id"] == "VIS-TEST-MK1" and audit["employee_id"] == "EMP-T1"
    assert audit["entry_photo"] == "/static/uploads/reclassified_staff/EMP-T1_VIS-TEST-MK1_1.jpg"
    assert "Tracker #15" in audit["notes"]


def test_mark_as_employee_unknown_ids(client, db_session, tmp_path, monkeypatch):
    _setup(db_session, tmp_path, monkeypatch)
    assert client.post("/api/v1/visitors/VIS-NOPE/mark-employee", json={"employee_id": "EMP-T1"}).status_code == 404
    assert client.post("/api/v1/visitors/VIS-TEST-MK1/mark-employee", json={"employee_id": "EMP-NOPE"}).status_code == 404
    assert VisitorService(db_session).repo.get_by_person_id("VIS-TEST-MK1") is not None
