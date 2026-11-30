"""Undo-exit correction and grey-zone exit recheck."""
import pytest
from datetime import datetime, timezone
from fastapi import HTTPException

from app.db.models.person_identity import PersonIdentity
from app.schemas.visitor import VisitorZoneUpdateRequest
from app.services.visitor_service import VisitorService


def _visitor(db, person_id, notes=None, exit_time=None):
    ts = datetime.now(timezone.utc)
    rec = PersonIdentity(person_id=person_id, notes=notes, exit_time=exit_time, created_at=ts, last_seen_at=ts)
    db.add(rec)
    db.commit()
    return rec


def test_undo_exit_reopens_visit_and_clears_review_flag(db_session):
    _visitor(db_session, "VIS-2026-1042", notes="Tracker #42")
    svc = VisitorService(db_session)
    svc.update_visitor_zone(VisitorZoneUpdateRequest(person_id="VIS-2026-1042", exit_time="04:45 PM"))
    rec = svc.repo.get_by_person_id("VIS-2026-1042")
    rec.notes += " | Exit Match: 67.0% (Re-ID: 70%, Cloth: 61%) | Needs Review: shirt differs"
    db_session.commit()
    assert rec.exit_time

    res = svc.undo_exit("VIS-2026-1042")

    assert res.exitTime is None
    rec = svc.repo.get_by_person_id("VIS-2026-1042")
    assert rec.exit_time is None and rec.exit_avatar_url is None
    assert "Needs Review" not in rec.notes and "Exit undone by staff" in rec.notes
    assert all(seg["out"] is None for seg in svc._load_visit_log(rec)[-1:])
    assert len(svc._load_visit_log(rec)) == 1  # no phantom re-entry segment


def test_undo_exit_errors(db_session):
    _visitor(db_session, "VIS-2026-1042")
    svc = VisitorService(db_session)
    with pytest.raises(HTTPException) as e404:
        svc.undo_exit("VIS-2026-9999")
    assert e404.value.status_code == 404
    with pytest.raises(HTTPException) as e409:
        svc.undo_exit("VIS-2026-1042")
    assert e409.value.status_code == 409


def test_recheck_flags_uncertain_body_matches_only(db_session):
    svc = VisitorService(db_session)
    import numpy as np
    crop = np.zeros((200, 100, 3), dtype=np.uint8)
    rec = _visitor(db_session, "VIS-2026-1042", notes="Exit Match: 90.0% (Re-ID: 88%, Cloth: 92%)")
    assert svc._recheck_exit_match(rec, crop) is None  # confident body match stands on its own
    rec.notes = "Exit Match: 82.0% (Re-ID: 80%, Cloth: 80%)"
    assert "please confirm" in svc._recheck_exit_match(rec, crop)  # below EXIT_CONFIDENT_SCORE
    rec.notes = "Exit Match: 40.0% (Re-ID: 40%, Cloth: 40%)"
    assert "please confirm" in svc._recheck_exit_match(rec, crop)
    assert svc._recheck_exit_match(rec, None) is not None  # no exit photo still asks for review
    assert svc._recheck_exit_match(rec, crop, trusted=True) is None  # same continuous track
    rec.notes = "Exit Match: 67.0% (Face Sim: 67.0%)"
    assert svc._recheck_exit_match(rec, crop) is None  # face-based matches are not reviewed


def test_confirm_exit_clears_flag_and_keeps_exit(db_session):
    _visitor(db_session, "VIS-2026-1042", notes="Tracker #42")
    svc = VisitorService(db_session)
    svc.update_visitor_zone(VisitorZoneUpdateRequest(person_id="VIS-2026-1042", exit_time="04:45 PM"))
    rec = svc.repo.get_by_person_id("VIS-2026-1042")
    rec.notes += " | Exit Match: 77.0% (Re-ID: 72%, Cloth: 85%) | Needs Review: 77% match is not certain, please confirm"
    db_session.commit()

    res = svc.confirm_exit("VIS-2026-1042")

    rec = svc.repo.get_by_person_id("VIS-2026-1042")
    assert res.exitTime and rec.exit_time  # the exit stays recorded
    assert "Needs Review" not in rec.notes and "Exit confirmed by staff" in rec.notes


def test_confirm_exit_errors(db_session):
    _visitor(db_session, "VIS-2026-1042")
    svc = VisitorService(db_session)
    with pytest.raises(HTTPException) as e404:
        svc.confirm_exit("VIS-2026-9999")
    assert e404.value.status_code == 404
    with pytest.raises(HTTPException) as e409:
        svc.confirm_exit("VIS-2026-1042")
    assert e409.value.status_code == 409
