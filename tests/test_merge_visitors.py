"""Admin merge of two records that are the same person (VIS-2026-1094 / 1095: no face stored, so the
re-entry minted a second ID)."""
import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from app.db.models.person_identity import PersonIdentity
from app.services.visitor_service import VisitorService, to_ist


def _rec(db, pid, start, out, exit_time, notes, avatar=None, exit_avatar=None, created_offset=0):
    base = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(minutes=60)
    t_in = base + timedelta(minutes=start)
    seg = {"in": to_ist(t_in).isoformat(), "out": to_ist(base + timedelta(minutes=out)).isoformat() if out is not None else None}
    rec = PersonIdentity(
        person_id=pid, notes=notes, created_at=t_in, last_seen_at=base + timedelta(minutes=(out or start + 1)),
        exit_time=exit_time, avatar_url=avatar, exit_avatar_url=exit_avatar, visit_log=json.dumps([seg]),
        zone_dwell=json.dumps({"Main Showroom": "2 mins"}), waiting_seconds=30,
    )
    db.add(rec)
    db.commit()
    return rec


def test_merge_combines_visit_logs_into_earlier_record(db_session):
    _rec(db_session, "VIS-T-1", 0, 1, "02:40 PM", "Appearance: X | Tracker #1 | Exit Match: 77.8% (Re-ID: 66%, Cloth: 96%) | Needs Review: 78% match",
         avatar="/static/a1.jpg", exit_avatar="/static/x1.jpg")
    _rec(db_session, "VIS-T-2", 4, 8, "02:47 PM", "Appearance: X | Tracker #2 | Exit Match: 76.2% (Re-ID: 68%, Cloth: 89%) | Needs Review: 76% match",
         avatar="/static/a2.jpg", exit_avatar="/static/x2.jpg")
    svc = VisitorService(db_session)

    res = svc.merge_visitors("VIS-T-2", "VIS-T-1")  # order of arguments does not matter

    assert res.visitorId == "VIS-T-1"
    assert svc.repo.get_by_person_id("VIS-T-2") is None
    assert len(res.visitLog) == 2
    assert res.visitLog[0].entryImage == "/static/a1.jpg" and res.visitLog[0].exitImage == "/static/x1.jpg"
    assert res.visitLog[1].entryImage == "/static/a2.jpg" and res.visitLog[1].exitImage == "/static/x2.jpg"
    assert res.exitTime == "02:47 PM"
    assert "Needs Review" not in res.notes
    assert "Tracker #2" in res.notes and "Merged with VIS-T-2 by admin" in res.notes
    assert res.zoneDwell == {"Main Showroom": "4 mins"}
    assert res.waitingSeconds == 60


def test_merge_rejects_overlapping_visits(db_session):
    _rec(db_session, "VIS-T-1", 0, 10, "02:50 PM", "Appearance: X")
    _rec(db_session, "VIS-T-2", 4, 8, "02:47 PM", "Appearance: X")  # arrives while T-1 is still inside
    with pytest.raises(HTTPException) as e:
        VisitorService(db_session).merge_visitors("VIS-T-1", "VIS-T-2")
    assert e.value.status_code == 409
    assert VisitorService(db_session).repo.get_by_person_id("VIS-T-2") is not None


def test_merge_rejects_still_inside_earlier_visitor(db_session):
    _rec(db_session, "VIS-T-1", 0, None, None, "Appearance: X")
    _rec(db_session, "VIS-T-2", 4, 8, "02:47 PM", "Appearance: X")
    with pytest.raises(HTTPException) as e:
        VisitorService(db_session).merge_visitors("VIS-T-1", "VIS-T-2")
    assert e.value.status_code == 409


def test_merge_rejects_self_and_unknown(db_session):
    _rec(db_session, "VIS-T-1", 0, 1, "02:40 PM", "Appearance: X")
    svc = VisitorService(db_session)
    with pytest.raises(HTTPException) as e:
        svc.merge_visitors("VIS-T-1", "VIS-T-1")
    assert e.value.status_code == 400
    with pytest.raises(HTTPException) as e:
        svc.merge_visitors("VIS-T-1", "VIS-NOPE")
    assert e.value.status_code == 404
