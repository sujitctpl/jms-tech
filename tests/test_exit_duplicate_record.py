"""Exit tie between two open records of the SAME person (2026-12-02 12:50: striped-tee man was VIS-2026-1041,
whose exit was missed, and VIS-2026-1050 after re-entering). The newer visit departs, flagged for merge.
Two different look-alikes stay ambiguous. Runs in a temp directory so no files land in static/uploads.
"""
import base64
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np
import pytest

from app.db.models.person_identity import PersonIdentity
from app.schemas.visitor import VisitorZoneUpdateRequest
from app.services.visitor_service import VisitorService


def _one_hot(i: int) -> np.ndarray:
    v = np.zeros(512, dtype=np.float32)
    v[i] = 1.0
    return v


def _visitor(db, idx, person_id, minutes_ago):
    """Entry photo is a flat image whose pixel value encodes `idx` (read back by the stubbed embedder)."""
    path = f"entry_{idx}.jpg"
    cv2.imwrite(path, np.full((96, 48, 3), idx * 10, dtype=np.uint8))
    ts = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
    db.add(PersonIdentity(person_id=person_id, notes=f"Appearance: Test | Tracker #{idx}", avatar_url=f"/{path}",
                          body_embedding=_one_hot(idx), created_at=ts, last_seen_at=ts))
    db.commit()


@pytest.fixture
def svc(db_session, monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    service = VisitorService(db_session)
    be = service.body_embedder
    state = {"scores": {}, "pair": None}
    monkeypatch.setattr(service.embedder, "detect_and_crop_face", lambda img: (None, None, None))
    monkeypatch.setattr(be, "extract_embedding", lambda img: _one_hot(int(round(float(img[0, 0, 0]) / 10.0)) % 512))

    def fake_verify(crop1=None, crop2=None, emb1=None, emb2=None, extra_crops1=None):
        be.last_veto = None
        if emb1 is None and emb2 is None:  # entry photo vs entry photo: the duplicate check
            return state["pair"]
        return state["scores"][int(np.argmax(emb2))]

    monkeypatch.setattr(be, "verify_appearance", fake_verify)
    service._state = state
    return service


def _exit(service):
    ok, buf = cv2.imencode(".jpg", np.full((96, 48, 3), 128, dtype=np.uint8))
    return service.update_visitor_zone(VisitorZoneUpdateRequest(
        person_id=None, tracker_id="64", exit_time="12:50 PM", exit_image_base64=base64.b64encode(buf).decode()))


def test_same_person_registered_twice_departs_newer_and_flags(db_session, svc):
    _visitor(db_session, 1, "V-1041", minutes_ago=39)
    _visitor(db_session, 2, "V-1050", minutes_ago=4)
    svc._state["scores"].update({1: (0.898, 0.905, 0.901, True), 2: (0.913, 0.916, 0.914, True)})
    svc._state["pair"] = (0.90, 0.92, 0.91, True)

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-1050"
    notes = svc.repo.get_by_person_id("V-1050").notes.rsplit("Exit Match:", 1)[-1]
    assert "Needs Review: possible duplicate of V-1041" in notes
    assert svc.repo.get_by_person_id("V-1041").exit_time is None


def test_newer_record_departs_even_when_older_scores_higher(db_session, svc):
    _visitor(db_session, 1, "V-OLD", minutes_ago=39)
    _visitor(db_session, 2, "V-NEW", minutes_ago=4)
    svc._state["scores"].update({1: (0.913, 0.916, 0.914, True), 2: (0.898, 0.905, 0.901, True)})
    svc._state["pair"] = (0.90, 0.92, 0.91, True)

    res = _exit(svc)

    assert res is not None and res.visitorId == "V-NEW"


def test_different_lookalikes_stay_ambiguous(db_session, svc):
    _visitor(db_session, 1, "V-A", minutes_ago=30)
    _visitor(db_session, 2, "V-B", minutes_ago=10)
    svc._state["scores"].update({1: (0.898, 0.905, 0.901, True), 2: (0.913, 0.916, 0.914, True)})
    svc._state["pair"] = (0.80, 0.85, 0.45, False)  # entry photos do not match each other

    assert _exit(svc) is None
    assert svc.repo.get_by_person_id("V-A").exit_time is None
    assert svc.repo.get_by_person_id("V-B").exit_time is None
