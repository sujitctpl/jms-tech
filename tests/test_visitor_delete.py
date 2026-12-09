"""Deleting visitors by IST day and one at a time."""
from datetime import date, datetime, timezone

from app.db.models.person_identity import PersonIdentity
from app.services.visitor_service import VisitorService


def _visitor(db, person_id, created_at):
    rec = PersonIdentity(person_id=person_id, created_at=created_at, last_seen_at=created_at)
    db.add(rec)
    db.commit()
    return rec


def test_delete_visitors_by_ist_day_respects_day_boundaries(db_session):
    # 2026-12-07 18:29 UTC = 23:59 IST on the 7th; 18:31 UTC = 00:01 IST on the 8th.
    _visitor(db_session, "VIS-TEST-DAY7", datetime(2026, 12, 7, 18, 29, tzinfo=timezone.utc))
    _visitor(db_session, "VIS-TEST-DAY8A", datetime(2026, 12, 7, 18, 31, tzinfo=timezone.utc))
    _visitor(db_session, "VIS-TEST-DAY8B", datetime(2026, 12, 8, 12, 0, tzinfo=timezone.utc))
    _visitor(db_session, "VIS-TEST-DAY9", datetime(2026, 12, 8, 18, 31, tzinfo=timezone.utc))
    svc = VisitorService(db_session)

    res = svc.delete_visitors_by_date(date(2026, 12, 8))

    assert res["deleted_count"] == 2
    assert svc.repo.get_by_person_id("VIS-TEST-DAY8A") is None
    assert svc.repo.get_by_person_id("VIS-TEST-DAY8B") is None
    assert svc.repo.get_by_person_id("VIS-TEST-DAY7") is not None
    assert svc.repo.get_by_person_id("VIS-TEST-DAY9") is not None


def test_clear_day_endpoint_and_single_delete(client, db_session):
    _visitor(db_session, "VIS-TEST-E1", datetime(2026, 12, 1, 6, 0, tzinfo=timezone.utc))
    _visitor(db_session, "VIS-TEST-E2", datetime(2026, 12, 2, 6, 0, tzinfo=timezone.utc))

    r = client.post("/api/v1/visitors/clear-day", params={"date": "2026-12-01"})
    assert r.status_code == 200
    assert r.json()["deleted_count"] == 1

    r = client.delete("/api/v1/visitors/VIS-TEST-E2")
    assert r.status_code == 200 and r.json()["success"] is True
    svc = VisitorService(db_session)
    assert svc.repo.get_by_person_id("VIS-TEST-E1") is None
    assert svc.repo.get_by_person_id("VIS-TEST-E2") is None
