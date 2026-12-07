"""Staff notes live in their own column: tagging must never overwrite the system notes, whose
"Tracker #N" tokens and "Exit Match: XX%" scores drive exit attribution."""
import base64
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np

from app.db.models.person_identity import PersonIdentity
from app.schemas.visitor import VisitorTagRequest, VisitorZoneUpdateRequest
from app.services.visitor_service import VisitorService

SYSTEM_NOTES = "Appearance: Blue Top | Tracker #12 | Exit Match: 82.0% (Re-ID: 75%)"


def _visitor(db, person_id="VIS-2026-6001", notes=SYSTEM_NOTES, **fields):
    ts = datetime.now(timezone.utc) - timedelta(minutes=10)
    db.add(PersonIdentity(person_id=person_id, notes=notes, created_at=ts, last_seen_at=ts, **fields))
    db.commit()


def _get(db, person_id="VIS-2026-6001"):
    db.expire_all()
    return db.query(PersonIdentity).filter_by(person_id=person_id).one()


def test_tag_notes_go_to_staff_notes_and_keep_system_notes(client, db_session):
    _visitor(db_session)
    r = client.patch(
        "/api/v1/visitors/VIS-2026-6001/tag",
        json={"visit_purpose": "Test Ride", "notes": "Wants the red scooter, call Friday"},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["staffNotes"] == "Wants the red scooter, call Friday"
    assert body["notes"] == SYSTEM_NOTES
    assert body["exitMatchConfidence"] is None or body["exitMatchConfidence"] == 0.82
    rec = _get(db_session)
    assert rec.notes == SYSTEM_NOTES


def test_tag_without_notes_keeps_staff_notes_and_empty_clears(client, db_session):
    _visitor(db_session, staff_notes="Follow up on finance")
    url = "/api/v1/visitors/VIS-2026-6001/tag"
    assert client.patch(url, json={"visit_purpose": "Booking"}).json()["staffNotes"] == "Follow up on finance"
    assert client.patch(url, json={"visit_purpose": "Booking", "notes": ""}).json()["staffNotes"] is None
    assert _get(db_session).notes == SYSTEM_NOTES


def test_tag_rejects_staff_notes_longer_than_column(client, db_session):
    _visitor(db_session)
    r = client.patch("/api/v1/visitors/VIS-2026-6001/tag", json={"visit_purpose": "Test Ride", "notes": "x" * 501})
    assert r.status_code == 422


def test_walk_in_staff_notes_stay_out_of_system_notes(client):
    r = client.post("/api/v1/visitors/walk-in", json={"notes": "Asked about EMI"})
    assert r.status_code == 201
    assert r.json()["staffNotes"] == "Asked about EMI"
    assert r.json()["notes"] == "Manual walk-in registered at reception"


def test_exit_still_resolves_by_tracker_token_after_tagging(db_session, monkeypatch):
    """The original bug: tagging replaced the notes, the Tracker #12 token vanished, and the exit of the
    still-inside visitor could no longer be attributed through its tracker."""
    _visitor(db_session, notes="AI Face Detection walk-in (Tracker #12)")
    svc = VisitorService(db_session)
    svc.tag_visitor("VIS-2026-6001", VisitorTagRequest(visit_purpose="Test Ride", notes="Liked the blue model"))
    assert "Tracker #12" in _get(db_session).notes

    monkeypatch.setattr(svc.embedder, "detect_and_crop_face", lambda img: (None, None, None))
    monkeypatch.setattr(svc.body_embedder, "extract_embedding", lambda img: np.ones(512, dtype=np.float32))
    monkeypatch.setattr(
        svc.body_embedder, "verify_appearance",
        lambda crop1=None, crop2=None, emb1=None, emb2=None, extra_crops1=None: (0.6, 0.5, 0.45, False),
    )
    ok, buf = cv2.imencode(".jpg", np.full((96, 48, 3), 128, dtype=np.uint8))
    assert ok
    res = svc.update_visitor_zone(
        VisitorZoneUpdateRequest(
            tracker_id="12", exit_time="04:45 PM", exit_image_base64=base64.b64encode(buf).decode("ascii")
        )
    )
    assert res is not None and res.visitorId == "VIS-2026-6001"
    assert res.staffNotes == "Liked the blue model"


def test_merge_keeps_both_records_staff_notes(db_session):
    now = datetime.now(timezone.utc)
    a_in, a_out, b_in = now - timedelta(minutes=30), now - timedelta(minutes=20), now - timedelta(minutes=10)
    import json
    db_session.add(PersonIdentity(
        person_id="VIS-2026-6101", created_at=a_in, last_seen_at=a_out, exit_time="10:00 AM",
        staff_notes="Test ride done", notes="Tracker #1",
        visit_log=json.dumps([{"in": a_in.isoformat(), "out": a_out.isoformat()}]),
    ))
    db_session.add(PersonIdentity(
        person_id="VIS-2026-6102", created_at=b_in, last_seen_at=b_in,
        staff_notes="Came back to book", notes="Tracker #2",
        visit_log=json.dumps([{"in": b_in.isoformat(), "out": None}]),
    ))
    db_session.commit()
    res = VisitorService(db_session).merge_visitors("VIS-2026-6101", "VIS-2026-6102")
    assert res.staffNotes == "Test ride done | Came back to book"
