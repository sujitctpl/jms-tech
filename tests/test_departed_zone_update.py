"""A routine zone update naming a visitor who already left must not touch that visitor.

2026-12-08: after VIS-2026-1041 departed, the edge sent updates for Tracker #58 (really VIS-2026-1046)
with person_id VIS-2026-1041, which added the token, dwell and waiting time to the departed record.
"""
from datetime import datetime, timezone

from app.db.models.person_identity import PersonIdentity
from app.schemas.visitor import VisitorZoneUpdateRequest
from app.services.visitor_service import VisitorService


def _visitor(db, person_id, notes, exit_time=None):
    ts = datetime.now(timezone.utc)
    rec = PersonIdentity(person_id=person_id, notes=notes, exit_time=exit_time, created_at=ts, last_seen_at=ts,
                         zone_entered="Main Showroom", zone_dwell='{"Main Showroom": "6 mins"}')
    db.add(rec)
    db.commit()
    return rec


def _update(svc, person_id, tracker):
    return svc.update_visitor_zone(VisitorZoneUpdateRequest(
        person_id=person_id, tracker_id=tracker, current_zone="Lounge",
        zone_dwell={"Lounge": "2 mins"}, waiting_seconds=120, is_waiting=True))


def test_update_for_departed_visitor_is_ignored(db_session):
    _visitor(db_session, "V-1041", "Appearance: X | Tracker #13", exit_time="11:08 AM")
    svc = VisitorService(db_session)

    assert _update(svc, "V-1041", "58") is None

    rec = svc.repo.get_by_person_id("V-1041")
    assert "Tracker #58" not in rec.notes
    assert rec.zone_entered == "Main Showroom" and "6 mins" in rec.zone_dwell
    assert not rec.waiting_seconds


def test_update_for_departed_visitor_falls_back_to_the_tracker_owner(db_session):
    _visitor(db_session, "V-1041", "Appearance: X | Tracker #13", exit_time="11:08 AM")
    _visitor(db_session, "V-1046", "Appearance: Y | Tracker #58")
    svc = VisitorService(db_session)

    res = _update(svc, "V-1041", "58")

    assert res is not None and res.visitorId == "V-1046"
    assert svc.repo.get_by_person_id("V-1046").zone_entered == "Lounge"
    assert "Tracker #58" not in svc.repo.get_by_person_id("V-1041").notes


def test_update_for_visitor_inside_still_applies(db_session):
    _visitor(db_session, "V-1046", "Appearance: Y | Tracker #58")
    svc = VisitorService(db_session)

    res = _update(svc, "V-1046", "58")

    assert res is not None and svc.repo.get_by_person_id("V-1046").zone_entered == "Lounge"
