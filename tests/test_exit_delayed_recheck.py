"""Delayed recheck of Likely exits (app/services/exit_recheck_service.py).

Photos are solid images whose pixel value names the person; verify_appearance is stubbed with a score
table keyed by (exit photo value, entry photo value). Runs in a temp folder so no real snapshots are touched.
"""
import json
import os
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np
import pytest

from app.db.models.person_identity import PersonIdentity
from app.db.models.unmatched_exit import UnmatchedExit
from app.schemas.visitor import VisitorZoneUpdateRequest
from app.services.exit_recheck_service import ExitRecheckService, exit_level
from app.services.visitor_service import IST, VisitorService

BAND = {"reid_min": 0.78, "reid_max": 0.86, "cloth_min": 0.80, "margin": 0.06, "rival_cloth_min": 0.60}
NOW = datetime(2026, 12, 8, 15, 0, tzinfo=IST)
DIR = os.path.join("static", "uploads", "visitors")


def _photo(name: str, value: int) -> str:
    os.makedirs(DIR, exist_ok=True)
    cv2.imwrite(os.path.join(DIR, name), np.full((64, 32, 3), value, dtype=np.uint8))
    return f"/static/uploads/visitors/{name}"


def _utc(dt):
    return dt.astimezone(timezone.utc)


def _visitor(db, pid, entry_val, created_min_ago, exit_val=None, exit_min_ago=None, notes=None, last_seen_min_ago=None):
    created = NOW - timedelta(minutes=created_min_ago)
    seg = {"in": created.isoformat(), "out": None}
    rec = PersonIdentity(person_id=pid, created_at=_utc(created), avatar_url=_photo(f"{pid}_in.jpg", entry_val),
                         notes=notes or f"Appearance: X | Tracker #{entry_val}")
    if exit_val is not None:
        out = NOW - timedelta(minutes=exit_min_ago)
        rec.exit_time = out.strftime("%I:%M %p")
        rec.exit_avatar_url = _photo(f"{pid}_exit_orig.jpg", exit_val)
        seg.update({"out": out.isoformat(), "out_img": rec.exit_avatar_url})
        rec.last_seen_at = _utc(out)
    else:
        rec.last_seen_at = _utc(NOW - timedelta(minutes=last_seen_min_ago if last_seen_min_ago is not None else 1))
    rec.visit_log = json.dumps([seg])
    db.add(rec)
    db.commit()
    return rec


def _unmatched(db, val, min_ago):
    at = NOW - timedelta(minutes=min_ago)
    db.add(UnmatchedExit(exit_at=_utc(at), exit_time=at.strftime("%I:%M %p"), tracker_id=str(val),
                         image_url=_photo(f"UNMATCHED_{val}.jpg", val), source="suppressed"))
    db.commit()


@pytest.fixture
def svc(db_session, monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    service = ExitRecheckService(db_session)
    scores = {}
    be = service.body
    monkeypatch.setattr(be, "review_band", BAND, raising=False)
    service.band = BAND

    def fake_verify(crop1=None, crop2=None, emb1=None, emb2=None, extra_crops1=None):
        key = (int(crop1[0, 0, 0]), int(crop2[0, 0, 0]))
        reid, cloth, match, veto = scores.get(key, (0.60, 0.40, False, None))
        be.last_veto = veto
        return reid, cloth, 0.6 * reid + 0.4 * cloth if match else 0.45, match

    monkeypatch.setattr(be, "verify_appearance", fake_verify)
    service._scores = scores
    return service


LIKELY = "Appearance: X | Tracker #1 | Exit Match: 84.0% (Re-ID: 80%, Cloth: 90%) | Tracker #9 | Needs Review: band"


def test_wrong_likely_exit_is_swapped_and_freed_exit_goes_to_the_right_visitor(db_session, svc):
    """A (entry 10) got B's exit photo (21). A's real exit (11) came 10 min later and matched nobody."""
    _visitor(db_session, "V-A", 10, 50, exit_val=21, exit_min_ago=35, notes=LIKELY)
    _visitor(db_session, "V-B", 20, 48, last_seen_min_ago=36)
    _unmatched(db_session, 11, 25)
    svc._scores.update({
        (21, 10): (0.80, 0.90, False, None),  # current (wrong) exit vs A
        (11, 10): (0.90, 0.92, True, None),   # A's real exit vs A
        (11, 20): (0.70, 0.50, False, None),
        (21, 20): (0.84, 0.92, False, None),  # freed exit vs B: band fit
    })

    events = svc.run_once(now=NOW)

    assert events and events[0]["moved"] and events[0]["freed_exit_given_to"] == "V-B"
    a = svc.vs.repo.get_by_person_id("V-A")
    b = svc.vs.repo.get_by_person_id("V-B")
    assert a.exit_time == (NOW - timedelta(minutes=25)).strftime("%I:%M %p")
    assert "Recheck)" in a.notes and "Needs Review: recheck moved" in a.notes.rsplit("Exit Match:", 1)[-1]
    assert b.exit_time == (NOW - timedelta(minutes=35)).strftime("%I:%M %p")
    assert "Needs Review: recheck gave" in b.notes and b.exit_avatar_url
    assert os.path.isfile(a.exit_avatar_url.lstrip("/")) and os.path.isfile(b.exit_avatar_url.lstrip("/"))
    assert db_session.query(UnmatchedExit).count() == 0
    assert exit_level(a.notes) == "likely"
    # Moved exits are never rechecked again.
    assert svc.run_once(now=NOW + timedelta(minutes=40)) == []


def test_freed_exit_without_a_clear_owner_returns_to_the_pool(db_session, svc):
    _visitor(db_session, "V-A", 10, 50, exit_val=21, exit_min_ago=35, notes=LIKELY)
    _unmatched(db_session, 11, 25)
    svc._scores.update({(21, 10): (0.80, 0.90, False, None), (11, 10): (0.90, 0.92, True, None)})

    svc.run_once(now=NOW)

    pool = db_session.query(UnmatchedExit).all()
    assert len(pool) == 1 and pool[0].freed_from == "V-A" and pool[0].source == "recheck_freed"
    assert os.path.isfile(pool[0].image_url.lstrip("/"))


def test_no_better_exit_keeps_the_match_and_marks_each_stage(db_session, svc):
    _visitor(db_session, "V-A", 10, 50, exit_val=11, exit_min_ago=35, notes=LIKELY)
    _unmatched(db_session, 30, 25)
    svc._scores.update({(11, 10): (0.82, 0.90, False, None), (30, 10): (0.84, 0.90, False, None)})  # lead < 0.06

    assert svc.run_once(now=NOW)[0]["result"].startswith("kept")
    notes = svc.vs.repo.get_by_person_id("V-A").notes
    assert "Recheck 30m: kept" in notes and "Recheck 60m" not in notes
    assert svc.run_once(now=NOW + timedelta(minutes=5)) == []  # 30m stage already done
    svc.run_once(now=NOW + timedelta(minutes=26))  # 61 min after the exit
    assert "Recheck 60m: kept" in svc.vs.repo.get_by_person_id("V-A").notes
    assert svc.run_once(now=NOW + timedelta(minutes=90)) == []


def test_not_due_before_30_minutes(db_session, svc):
    _visitor(db_session, "V-A", 10, 50, exit_val=21, exit_min_ago=20, notes=LIKELY)
    _unmatched(db_session, 11, 10)
    svc._scores.update({(21, 10): (0.80, 0.90, False, None), (11, 10): (0.90, 0.92, True, None)})

    assert svc.run_once(now=NOW) == []
    assert svc.vs.repo.get_by_person_id("V-A").exit_time == (NOW - timedelta(minutes=20)).strftime("%I:%M %p")


@pytest.mark.parametrize("notes", [
    "Appearance: X | Exit Match: 85.3% (Re-ID: 80%, Cloth: 94%, Only Candidate) | Needs Review: x",  # best guess
    "Appearance: X | Exit Match: 70.0% (Face Sim: 70.0%)",  # confirmed by face
    "Appearance: X | Exit Match: 88.0% (Re-ID: 82%, Cloth: 97%, Continuous Track)",  # confirmed by track
    LIKELY + " | Exit confirmed by staff",  # staff confirmed
])
def test_only_likely_exits_are_rechecked(db_session, svc, notes):
    _visitor(db_session, "V-A", 10, 50, exit_val=21, exit_min_ago=35, notes=notes)
    _unmatched(db_session, 11, 25)
    svc._scores.update({(21, 10): (0.80, 0.90, False, None), (11, 10): (0.90, 0.92, True, None)})

    assert svc.run_once(now=NOW) == []
    assert svc.vs.repo.get_by_person_id("V-A").notes == notes


def test_later_exit_that_also_fits_someone_else_is_not_taken(db_session, svc):
    _visitor(db_session, "V-A", 10, 50, exit_val=21, exit_min_ago=35, notes=LIKELY)
    _visitor(db_session, "V-C", 40, 45, last_seen_min_ago=26)
    _unmatched(db_session, 11, 25)
    svc._scores.update({
        (21, 10): (0.80, 0.90, False, None),
        (11, 10): (0.90, 0.92, True, None),
        (11, 40): (0.87, 0.85, True, None),  # C was inside then and fits the photo within the margin
    })

    event = svc.run_once(now=NOW)[0]

    assert event["result"].startswith("kept") and "V-C" in event["result"]
    assert "Recheck 30m: kept" in svc.vs.repo.get_by_person_id("V-A").notes


def test_vetoed_later_exit_is_ignored(db_session, svc):
    _visitor(db_session, "V-A", 10, 50, exit_val=21, exit_min_ago=35, notes=LIKELY)
    _unmatched(db_session, 11, 25)
    svc._scores.update({(21, 10): (0.80, 0.90, False, None), (11, 10): (0.90, 0.92, True, "incompatible_torso")})

    assert svc.run_once(now=NOW)[0]["result"].startswith("kept")


def test_suppressed_exit_is_stored_for_the_recheck(db_session, monkeypatch, tmp_path):
    import base64
    monkeypatch.chdir(tmp_path)
    vs = VisitorService(db_session)
    monkeypatch.setattr(vs.embedder, "detect_and_crop_face", lambda img: (None, None, None))
    monkeypatch.setattr(vs.body_embedder, "extract_embedding", lambda img: np.ones(512, dtype=np.float32))
    ok, buf = cv2.imencode(".jpg", np.full((96, 48, 3), 128, dtype=np.uint8))

    res = vs.update_visitor_zone(VisitorZoneUpdateRequest(
        person_id=None, tracker_id="77", exit_time="11:18 AM", exit_image_base64=base64.b64encode(buf).decode()))

    assert res is None
    rows = db_session.query(UnmatchedExit).all()
    assert len(rows) == 1 and rows[0].exit_time == "11:18 AM" and rows[0].tracker_id == "77"
    assert os.path.isfile(rows[0].image_url.lstrip("/"))
