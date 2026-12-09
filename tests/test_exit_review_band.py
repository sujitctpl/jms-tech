"""ViT exit review band (VIT_REVIEW_*): just under the Re-ID match threshold, record the exit only for a
clear leader with strongly agreeing clothing, and always flag it "Needs Review".

Scores are the real 2026-12-02 Main Gate cases. Vision models are stubbed as in test_exit_attribution.
"""
import base64
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np
import pytest

from app.db.models.person_identity import PersonIdentity
from app.schemas.visitor import VisitorZoneUpdateRequest
from app.services.visitor_service import VisitorService

BAND = {"reid_min": 0.78, "reid_max": 0.86, "cloth_min": 0.80, "margin": 0.06, "rival_cloth_min": 0.60}


def _exit_image_b64() -> str:
    ok, buf = cv2.imencode(".jpg", np.full((96, 48, 3), 128, dtype=np.uint8))
    assert ok
    return base64.b64encode(buf).decode("ascii")


def _one_hot(i: int) -> np.ndarray:
    v = np.zeros(512, dtype=np.float32)
    v[i] = 1.0
    return v


def _visitor(db, idx, person_id):
    ts = datetime.now(timezone.utc) - timedelta(minutes=10)
    db.add(PersonIdentity(person_id=person_id, notes=f"Appearance: Test | Tracker #{idx}",
                          body_embedding=_one_hot(idx), created_at=ts, last_seen_at=ts))
    db.commit()


@pytest.fixture
def svc(db_session, monkeypatch):
    """Service whose verify_appearance returns scripted scores: scores[idx] = (reid, cloth, combined, is_match, veto)."""
    service = VisitorService(db_session)
    scores = {}
    be = service.body_embedder
    monkeypatch.setattr(service.embedder, "detect_and_crop_face", lambda img: (None, None, None))
    monkeypatch.setattr(be, "extract_embedding", lambda img: np.ones(512, dtype=np.float32))
    monkeypatch.setattr(be, "review_band", BAND, raising=False)

    def fake_verify(crop1=None, crop2=None, emb1=None, emb2=None, extra_crops1=None):
        reid, cloth, comb, match, veto = scores[int(np.argmax(emb2))]
        be.last_veto = veto
        return reid, cloth, comb, match

    monkeypatch.setattr(be, "verify_appearance", fake_verify)
    service._scores = scores
    return service


def _exit(service):
    return service.update_visitor_zone(VisitorZoneUpdateRequest(
        person_id=None, tracker_id="999", exit_time="12:31 PM", exit_image_base64=_exit_image_b64()))


def test_clear_band_leader_is_matched_and_flagged(db_session, svc):
    """12:31 exit: the woman in grey was VIS-2026-1043 (reid 0.804, cloth 0.88), every other visitor <= 0.717."""
    for i, pid in enumerate(["V-1043", "V-1046", "V-1044", "V-1045"], start=1):
        _visitor(db_session, i, pid)
    svc._scores.update({
        1: (0.804, 0.88, 0.45, False, None),
        2: (0.717, 0.743, 0.45, False, None),
        3: (0.701, 0.735, 0.45, False, None),
        4: (0.632, 0.553, 0.45, False, None),
    })

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-1043"
    notes = svc.repo.get_by_person_id("V-1043").notes
    assert "Needs Review" in notes.rsplit("Exit Match:", 1)[-1]


def test_band_candidate_with_weak_clothing_is_rejected(db_session, svc):
    """12:26 exit: dark tee vs VIS-2026-1044's plaid shirt (reid 0.803, cloth 0.745); 1042 vetoed at 0.811."""
    _visitor(db_session, 1, "V-1044")
    _visitor(db_session, 2, "V-1042")
    svc._scores.update({
        1: (0.803, 0.745, 0.45, False, None),
        2: (0.811, 0.20, 0.12, False, "incompatible_torso"),
    })

    assert _exit(svc) is None
    assert svc.repo.get_by_person_id("V-1044").exit_time is None


def test_band_leader_without_clear_margin_is_rejected(db_session, svc):
    """12:34 exit: 1045 at 0.836 led 1047 (0.782) by only 0.054."""
    _visitor(db_session, 1, "V-1045")
    _visitor(db_session, 2, "V-1047")
    svc._scores.update({
        1: (0.836, 0.91, 0.45, False, None),
        2: (0.782, 0.89, 0.45, False, None),
    })

    assert _exit(svc) is None


def test_rival_with_contradicting_clothing_does_not_block(db_session, svc):
    """12:40 exit of VIS-2026-1048 (olive shirt, reid 0.815, cloth 0.935). VIS-2026-1046 (grey tee) scored
    reid 0.78 but cloth 0.427: not a plausible alternative, so it must not eat the margin."""
    for i, pid in enumerate(["V-1048", "V-1046", "V-1041", "V-1043", "V-1042"], start=1):
        _visitor(db_session, i, pid)
    svc._scores.update({
        1: (0.815, 0.935, 0.45, False, None),
        2: (0.780, 0.427, 0.45, False, None),
        3: (0.658, 0.526, 0.45, False, None),
        4: (0.668, 0.316, 0.45, False, None),
        5: (0.747, 0.20, 0.10, False, "incompatible_torso"),
    })

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-1048"
    assert "Needs Review" in svc.repo.get_by_person_id("V-1048").notes.rsplit("Exit Match:", 1)[-1]


def test_band_match_with_plausible_rivals_far_behind(db_session, svc):
    """12:36:32 exit of VIS-2026-1046 (grey tee, reid 0.835, cloth 0.919); best plausible rival 0.747."""
    for i, pid in enumerate(["V-1046", "V-1043", "V-1044", "V-1041"], start=1):
        _visitor(db_session, i, pid)
    svc._scores.update({
        1: (0.835, 0.919, 0.45, False, None),
        2: (0.747, 0.768, 0.45, False, None),
        3: (0.737, 0.840, 0.45, False, None),
        4: (0.707, 0.882, 0.45, False, None),
    })

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-1046"


def test_vetoed_candidate_never_enters_band(db_session, svc):
    _visitor(db_session, 1, "V-A")
    svc._scores[1] = (0.84, 0.90, 0.45, False, "head_contradiction")

    assert _exit(svc) is None


def test_band_disabled_without_config(db_session, svc, monkeypatch):
    """OSNet embedders have no review band: the same scores stay unmatched."""
    monkeypatch.setattr(svc.body_embedder, "review_band", None, raising=False)
    _visitor(db_session, 1, "V-A")
    svc._scores[1] = (0.804, 0.88, 0.45, False, None)

    assert _exit(svc) is None


def _latest_exit_note(notes: str) -> str:
    return "Exit Match:" + notes.rsplit("Exit Match:", 1)[-1]


def test_only_visitor_left_is_marked_only_candidate(db_session, svc):
    """2026-12-08 11:08: a man whose entry was missed left last. VIS-2026-1041 was the only visitor inside
    (reid 0.795, cloth 0.939) and got the exit. It must say it was never compared against anyone."""
    _visitor(db_session, 1, "V-1041")
    svc._scores[1] = (0.795, 0.939, 0.45, False, None)

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-1041"
    latest = _latest_exit_note(svc.repo.get_by_person_id("V-1041").notes)
    assert "Only Candidate" in latest and "Needs Review" in latest


def test_only_candidate_also_marks_a_full_match(db_session, svc):
    """Above the auto-match bar, but every other visitor was ruled out by clothing: still by elimination."""
    _visitor(db_session, 1, "V-A")
    _visitor(db_session, 2, "V-B")
    svc._scores.update({
        1: (0.90, 0.92, 0.908, True, None),
        2: (0.70, 0.20, 0.10, False, "incompatible_torso"),
    })

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-A"
    latest = _latest_exit_note(svc.repo.get_by_person_id("V-A").notes)
    assert "Only Candidate" in latest and "Needs Review" in latest


def test_match_with_plausible_rival_is_not_only_candidate(db_session, svc):
    _visitor(db_session, 1, "V-A")
    _visitor(db_session, 2, "V-B")
    svc._scores.update({
        1: (0.90, 0.92, 0.908, True, None),
        2: (0.72, 0.75, 0.73, True, None),
    })

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-A"
    latest = _latest_exit_note(svc.repo.get_by_person_id("V-A").notes)
    assert "Only Candidate" not in latest and "Needs Review" not in latest
