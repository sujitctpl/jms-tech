"""A face match on exit must not override clearly different clothes.

2026-12-08 14:35: an exit face scored 0.545 against VIS-2026-1062 (a man in a cream shirt whose stored face
also scored 0.69 against a different man) and the exit was attached with no clothing comparison at all.
Face, body and clothing models are stubbed; only the decision logic is tested.
"""
import base64
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np
import pytest

from app.db.models.person_identity import PersonIdentity
from app.schemas.visitor import VisitorZoneUpdateRequest
from app.services.visitor_service import VisitorService

TORSO_VETO = "incompatible_torso(torso_sim=0.21,Cream / Khaki Shirt|Blue / Navy Top)"


def _unit(i: int) -> np.ndarray:
    v = np.zeros(512, dtype=np.float32)
    v[i] = 1.0
    return v


def _face_at(sim: float, axis: int) -> np.ndarray:
    """A unit face vector whose similarity to the exit face (_unit(0)) is `sim`."""
    return (sim * _unit(0) + np.sqrt(1.0 - sim * sim) * _unit(axis)).astype(np.float32)


def _jpeg_b64(value: int) -> str:
    ok, buf = cv2.imencode(".jpg", np.full((200, 100, 3), value, dtype=np.uint8))
    assert ok
    return base64.b64encode(buf).decode("ascii")


@pytest.fixture
def setup(db_session, tmp_path, monkeypatch):
    svc = VisitorService(db_session)
    # A reliable frontal face (width >= 28, eye distance >= 16) whose embedding is _unit(0).
    face = np.zeros((40, 40, 3), dtype=np.uint8)
    monkeypatch.setattr(svc.embedder, "detect_and_crop_face",
                        lambda img: (face, np.zeros((5, 2)), [(0.0, 0.0), (20.0, 0.0)]))
    monkeypatch.setattr(svc.embedder, "extract_embedding", lambda *a, **k: _unit(0))
    monkeypatch.setattr(svc.body_embedder, "extract_embedding", lambda img: np.ones(512, dtype=np.float32))
    monkeypatch.setattr(svc.body_embedder, "last_veto", None, raising=False)

    vetoed_photos = set()  # entry-photo pixel values whose clothing contradicts the exit photo

    def fake_verify(crop1=None, crop2=None, emb1=None, emb2=None, extra_crops1=None):
        if crop2 is not None and int(crop2[0, 0, 0]) in vetoed_photos:
            svc.body_embedder.last_veto = TORSO_VETO
            return 0.60, 0.20, 0.09, False
        svc.body_embedder.last_veto = None
        return 0.60, 0.50, 0.45, False  # never a body match: only the face path can attach

    monkeypatch.setattr(svc.body_embedder, "verify_appearance", fake_verify)

    def visitor(person_id, face_sim, axis, photo_value=None):
        avatar = None
        if photo_value is not None:
            path = tmp_path / f"{person_id}.png"  # PNG keeps the pixel value exact
            cv2.imwrite(str(path), np.full((200, 100, 3), photo_value, dtype=np.uint8))
            avatar = path.as_posix()
        ts = datetime.now(timezone.utc) - timedelta(minutes=30)
        rec = PersonIdentity(
            person_id=person_id, notes=f"Appearance: Test | Tracker #{axis}0",
            face_embedding=_face_at(face_sim, axis), body_embedding=_unit(axis),
            avatar_url=avatar, created_at=ts, last_seen_at=ts,
        )
        db_session.add(rec)
        db_session.commit()
        return rec

    def exit_(person_id=None, tracker="555"):
        return svc.update_visitor_zone(VisitorZoneUpdateRequest(
            person_id=person_id, tracker_id=tracker, exit_time="02:35 PM", exit_image_base64=_jpeg_b64(120),
        ))

    return svc, visitor, exit_, vetoed_photos


def test_face_match_rejected_when_clothing_contradicts(setup, db_session):
    _, visitor, exit_, vetoed = setup
    wrong = visitor("VIS-2026-1062", 0.545, axis=1, photo_value=200)
    visitor("VIS-2026-1054", 0.441, axis=2, photo_value=60)
    vetoed.add(200)

    exit_()

    db_session.refresh(wrong)
    assert wrong.exit_time is None
    assert "Face Sim" not in (wrong.notes or "")


def test_face_match_accepted_when_clothing_agrees(setup, db_session):
    _, visitor, exit_, _ = setup
    right = visitor("VIS-2026-1062", 0.545, axis=1, photo_value=200)
    visitor("VIS-2026-1054", 0.441, axis=2, photo_value=60)

    exit_()

    db_session.refresh(right)
    assert right.exit_time is not None
    assert "Exit Match: 54.5% (Face Sim: 54.5%)" in right.notes


def test_face_match_kept_without_entry_photo(setup, db_session):
    """No entry photo means no clothing evidence: the face decision stands."""
    _, visitor, exit_, _ = setup
    rec = visitor("VIS-2026-1062", 0.60, axis=1, photo_value=None)

    exit_()

    db_session.refresh(rec)
    assert rec.exit_time is not None
    assert "Face Sim: 60.0%" in rec.notes


def test_edge_supplied_id_with_face_rejected_when_clothing_contradicts(setup, db_session):
    _, visitor, exit_, vetoed = setup
    wrong = visitor("VIS-2026-1062", 0.70, axis=1, photo_value=200)
    vetoed.add(200)

    exit_(person_id="VIS-2026-1062")

    db_session.refresh(wrong)
    assert wrong.exit_time is None
    assert "Face Sim" not in (wrong.notes or "")
