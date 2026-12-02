"""Body re-entry onto a record still OPEN because its exit was never seen (OPEN_REENTRY_*).

2026-12-02: the striped-tee man was VIS-2026-1041 at 12:11; his exit was missed, and his 12:46 entry was
minted as VIS-2026-1050. Vision models are stubbed; runs in a temp directory (no files in static/uploads).
"""
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np
import pytest

from app.db.models.person_identity import PersonIdentity
from app.services.visitor_service import VisitorService


def _visitor(db, idx, person_id, created_min_ago, last_seen_s_ago, departed=False):
    path = f"entry_{idx}.jpg"
    cv2.imwrite(path, np.full((200, 100, 3), idx * 10, dtype=np.uint8))
    now = datetime.now(timezone.utc)
    db.add(PersonIdentity(
        person_id=person_id, notes=f"Appearance: Test | Tracker #{idx}", avatar_url=f"/{path}",
        created_at=now - timedelta(minutes=created_min_ago), last_seen_at=now - timedelta(seconds=last_seen_s_ago),
        exit_time="12:20 PM" if departed else None,
    ))
    db.commit()


@pytest.fixture
def svc(db_session, monkeypatch, tmp_path):
    """verify_appearance returns scores[idx] = (reid, cloth, combined, is_match), idx read from the stored photo.
    Photo-vs-photo calls (duplicate-row check; crop1 is not the 128-grey query) return pair_scores[(i, j)]."""
    monkeypatch.chdir(tmp_path)
    service = VisitorService(db_session)
    be = service.body_embedder
    scores = {}
    monkeypatch.setattr(be, "extract_embedding", lambda img: np.ones(512, dtype=np.float32))

    pair_scores = {}
    idx = lambda img: int(round(float(img[0, 0, 0]) / 10.0))

    def fake_verify(crop1=None, crop2=None, emb1=None, emb2=None, extra_crops1=None):
        be.last_veto = None
        if crop1 is not None and int(crop1[0, 0, 0]) != 128:
            key = tuple(sorted((idx(crop1), idx(crop2))))
            return pair_scores.get(key, (0.50, 0.50, 0.45, False))
        return scores[idx(crop2)]

    monkeypatch.setattr(be, "verify_appearance", fake_verify)
    service._scores = scores
    service._pair_scores = pair_scores
    return service


def _match(service):
    return service._match_departed_by_body(np.full((200, 100, 3), 128, dtype=np.uint8), datetime.now(timezone.utc))


def test_open_record_with_missed_exit_is_resumed(db_session, svc):
    _visitor(db_session, 1, "V-1041", created_min_ago=35, last_seen_s_ago=35 * 60)
    _visitor(db_session, 2, "V-OTHER", created_min_ago=10, last_seen_s_ago=600)
    svc._scores.update({1: (0.901, 0.88, 0.89, True), 2: (0.70, 0.60, 0.45, False)})

    got = _match(svc)

    assert got is not None and got[0].person_id == "V-1041" and got[2] is True


def test_open_record_seen_moments_ago_is_not_resumed(db_session, svc):
    """A record seen 20 s ago belongs to someone still inside: not a returning visitor."""
    _visitor(db_session, 1, "V-A", created_min_ago=10, last_seen_s_ago=20)
    svc._scores[1] = (0.92, 0.90, 0.91, True)

    assert _match(svc) is None


def test_open_record_below_strict_reid_is_not_resumed(db_session, svc):
    """is_match can pass at a lower model threshold (OSNet 0.70); open records still need 0.86."""
    _visitor(db_session, 1, "V-A", created_min_ago=30, last_seen_s_ago=1800)
    svc._scores[1] = (0.84, 0.90, 0.86, True)

    assert _match(svc) is None


def test_open_record_with_weak_clothing_is_not_resumed(db_session, svc):
    _visitor(db_session, 1, "V-A", created_min_ago=30, last_seen_s_ago=1800)
    svc._scores[1] = (0.90, 0.70, 0.82, True)

    assert _match(svc) is None


def test_two_similar_open_records_are_not_resumed(db_session, svc):
    _visitor(db_session, 1, "V-A", created_min_ago=30, last_seen_s_ago=1800)
    _visitor(db_session, 2, "V-B", created_min_ago=40, last_seen_s_ago=2400)
    svc._scores.update({1: (0.90, 0.88, 0.89, True), 2: (0.88, 0.86, 0.87, True)})

    assert _match(svc) is None  # lead 0.02 < REENTRY_BODY_MARGIN


def test_departed_record_still_uses_the_departed_rules(db_session, svc):
    _visitor(db_session, 1, "V-A", created_min_ago=30, last_seen_s_ago=600, departed=True)
    svc._scores[1] = (0.80, 0.70, 0.76, True)

    got = _match(svc)

    assert got is not None and got[0].person_id == "V-A" and got[2] is False


def _departed_with_exit_photo(db, idx, exit_idx, person_id, exit_s_ago):
    """Departed visitor: entry photo idx, exit photo exit_idx, exit `exit_s_ago` seconds ago."""
    _visitor(db, idx, person_id, created_min_ago=40, last_seen_s_ago=exit_s_ago, departed=True)
    path = f"exit_{exit_idx}.jpg"
    cv2.imwrite(path, np.full((200, 100, 3), exit_idx * 10, dtype=np.uint8))
    rec = db.query(PersonIdentity).filter_by(person_id=person_id).one()
    now = datetime.now(timezone.utc)
    rec.exit_avatar_url = f"/{path}"
    rec.visit_log = ('[{"in": "%s", "out": "%s"}]'
                     % ((now - timedelta(minutes=40)).isoformat(), (now - timedelta(seconds=exit_s_ago)).isoformat()))
    db.commit()


def test_quick_return_matches_on_exit_photo_with_non_matching_rival_close(db_session, svc):
    """2026-12-02 13:59, VIS-2026-1071 back as 1091 after 20 s: entry photo 0.828 (no match), exit photo
    0.863 (match), a non-matching stranger 0.826 within the margin."""
    _departed_with_exit_photo(db_session, 1, 5, "V-A", exit_s_ago=20)
    _visitor(db_session, 2, "V-OTHER", created_min_ago=20, last_seen_s_ago=900)
    svc._scores.update({1: (0.828, 0.80, 0.45, False), 5: (0.863, 0.74, 0.81, True), 2: (0.826, 0.61, 0.45, False)})

    got = _match(svc)

    assert got is not None and got[0].person_id == "V-A" and got[2] is False


def test_non_matching_rival_still_blocks_when_exit_is_old(db_session, svc):
    _departed_with_exit_photo(db_session, 1, 5, "V-A", exit_s_ago=26 * 60)
    _visitor(db_session, 2, "V-OTHER", created_min_ago=20, last_seen_s_ago=900)
    svc._scores.update({1: (0.80, 0.80, 0.45, False), 5: (0.863, 0.74, 0.81, True), 2: (0.826, 0.61, 0.45, False)})

    assert _match(svc) is None


def test_quick_return_needs_the_exit_photo_to_match(db_session, svc):
    """Matching only the entry photo is the normal path: a close non-matching rival still blocks."""
    _departed_with_exit_photo(db_session, 1, 5, "V-A", exit_s_ago=120)
    _visitor(db_session, 2, "V-OTHER", created_min_ago=20, last_seen_s_ago=900)
    svc._scores.update({1: (0.87, 0.85, 0.86, True), 5: (0.60, 0.70, 0.45, False), 2: (0.85, 0.61, 0.45, False)})

    assert _match(svc) is None


def test_quick_return_still_blocked_by_a_matching_look_alike(db_session, svc):
    _departed_with_exit_photo(db_session, 1, 5, "V-A", exit_s_ago=120)
    _visitor(db_session, 2, "V-B", created_min_ago=20, last_seen_s_ago=900)
    svc._scores.update({1: (0.80, 0.80, 0.45, False), 5: (0.88, 0.90, 0.89, True), 2: (0.87, 0.85, 0.86, True)})

    assert _match(svc) is None


def test_own_duplicate_row_does_not_block(db_session, svc):
    """2026-12-02 14:04: VIS-2026-1071 (0.872) and 1091 (0.867) were both her; the 0.005 'tie' minted 1093."""
    _departed_with_exit_photo(db_session, 1, 5, "V-1071", exit_s_ago=360)
    _departed_with_exit_photo(db_session, 2, 6, "V-1091", exit_s_ago=140)
    svc._scores.update({1: (0.872, 0.87, 0.87, True), 5: (0.80, 0.79, 0.45, False),
                        2: (0.867, 0.84, 0.86, True), 6: (0.86, 0.92, 0.86, True), 3: (0.81, 0.90, 0.45, False)})
    _visitor(db_session, 3, "V-OTHER", created_min_ago=30, last_seen_s_ago=1200)
    svc._pair_scores[(2, 5)] = (0.863, 0.74, 0.81, True)  # 1091 entry vs 1071 exit photo

    got = _match(svc)

    assert got is not None and got[0].person_id == "V-1071"


def test_look_alike_rows_below_duplicate_bar_still_block(db_session, svc):
    _departed_with_exit_photo(db_session, 1, 5, "V-A", exit_s_ago=1800)
    _departed_with_exit_photo(db_session, 2, 6, "V-B", exit_s_ago=1800)
    svc._scores.update({1: (0.872, 0.87, 0.87, True), 5: (0.80, 0.79, 0.45, False),
                        2: (0.867, 0.84, 0.86, True), 6: (0.80, 0.80, 0.45, False)})
    svc._pair_scores[(1, 2)] = (0.84, 0.80, 0.45, False)

    assert _match(svc) is None
