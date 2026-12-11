"""2026-12-11 wrong exits: clothing floor (EXIT_BODY_CLOTH_MIN), near-tie rival review
(EXIT_RIVAL_REVIEW_MARGIN), and snapshot replacement that must not delete photos the visit log still shows.

Scores are the real backend exit-debug values. Vision models are stubbed as in test_exit_review_band.
"""
import json
import os
from datetime import datetime, timedelta, timezone

import numpy as np

from app.db.models.person_identity import PersonIdentity
from tests.test_exit_review_band import _exit, _latest_exit_note, _visitor, svc  # noqa: F401 (fixture)


def _combined(reid, cloth):
    return 0.60 * reid + 0.40 * cloth


def test_low_clothing_full_reid_match_is_rejected(db_session, svc):
    """16:04:18: VIS-2026-1326 (green shirt, backpack) vs a man in a black shirt: reid 0.869, clothing 0.483."""
    _visitor(db_session, 1, "V-1326")
    _visitor(db_session, 2, "V-1351")
    _visitor(db_session, 3, "V-1347")
    svc._scores.update({
        1: (0.869, 0.483, _combined(0.869, 0.483), True, None),
        2: (0.814, 0.948, 0.45, False, None),  # review band, but 1347 is within the band margin
        3: (0.802, 0.837, 0.45, False, None),
    })

    assert _exit(svc) is None
    assert svc.repo.get_by_person_id("V-1326").exit_time is None


def test_near_tie_with_plausible_rival_is_flagged(db_session, svc):
    """13:16:05: VIS-2026-1321 got a stranger's exit at 0.868 while VIS-2026-1333 scored 0.847 (cloth 0.83)."""
    _visitor(db_session, 1, "V-1321")
    _visitor(db_session, 2, "V-1333")
    svc._scores.update({
        1: (0.868, 0.839, _combined(0.868, 0.839), True, None),
        2: (0.847, 0.828, 0.45, False, None),
    })

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-1321"
    latest = _latest_exit_note(svc.repo.get_by_person_id("V-1321").notes)
    assert "Needs Review" in latest and "V-1333" in latest


def test_near_tie_with_duplicate_record_asks_for_merge(db_session, svc, monkeypatch):
    """11:30-12:25: one man was open twice; his own second record trailed by 0.003-0.014."""
    _visitor(db_session, 1, "V-1314")
    _visitor(db_session, 2, "V-1278")
    svc._scores.update({
        1: (0.870, 0.926, _combined(0.870, 0.926), True, None),
        2: (0.867, 0.762, 0.45, False, None),
    })
    monkeypatch.setattr(svc, "_duplicate_record_pair", lambda a, b, crops: (a, b, 0.9))

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-1314"
    latest = _latest_exit_note(svc.repo.get_by_person_id("V-1314").notes)
    assert "possible duplicate of V-1278" in latest


def test_clear_lead_is_not_flagged(db_session, svc):
    """16:07:10: VIS-2026-1302 at 0.893 (cloth 0.732), best rival 0.797. Staff confirmed it."""
    _visitor(db_session, 1, "V-1302")
    _visitor(db_session, 2, "V-1322")
    svc._scores.update({
        1: (0.893, 0.732, _combined(0.893, 0.732), True, None),
        2: (0.797, 0.792, 0.45, False, None),
    })

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-1302"
    # (82.9% is under EXIT_CONFIDENT_SCORE, so it is still flagged as uncertain, just not as a near tie.)
    assert "looked almost" not in _latest_exit_note(svc.repo.get_by_person_id("V-1302").notes)


def test_replacing_avatar_keeps_photo_shown_by_visit_log(db_session, svc, tmp_path, monkeypatch):
    """16:00:19: an SLA snapshot replaced VIS-2026-1302's avatar and deleted its first visit's entry photo."""
    monkeypatch.chdir(tmp_path)
    os.makedirs("static/uploads/visitors")
    for name in ("V_first.jpg", "V_loose.jpg"):
        open(f"static/uploads/visitors/{name}", "wb").write(b"x")
    ts = datetime.now(timezone.utc) - timedelta(hours=1)
    rec = PersonIdentity(person_id="V-1302", created_at=ts, last_seen_at=ts,
                         avatar_url="/static/uploads/visitors/V_first.jpg",
                         visit_log=json.dumps([{"in": ts.isoformat(), "out": None,
                                                "in_img": "/static/uploads/visitors/V_first.jpg"}]))

    svc._discard_replaced_snapshot(rec, "avatar_url")
    assert os.path.isfile("static/uploads/visitors/V_first.jpg")

    rec.avatar_url = "/static/uploads/visitors/V_loose.jpg"
    svc._discard_replaced_snapshot(rec, "avatar_url")
    assert not os.path.isfile("static/uploads/visitors/V_loose.jpg")
