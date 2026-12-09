"""Two requests minting a visitor ID at the same instant must never share, overwrite or merge a visitor.

Minting is count + "is it free?" + insert. Two concurrent requests (entrance cameras 101 and C6, or a
camera plus a reception walk-in) could both pick the same number: the second insert then either failed
(visitor lost: the edge does not retry an HTTP error) or, via create_or_update's error path, wrote the
second person's face/body vectors onto the first visitor's record.
"""
import numpy as np
import pytest

from app.db.models.person_identity import PersonIdentity
from app.repositories.person_identity_repo import DuplicatePersonIdError, PersonIdentityRepository
from app.schemas.visitor import WalkInCreateRequest
from app.services.visitor_service import VisitorService


def _vec(seed: int) -> np.ndarray:
    v = np.random.default_rng(seed).standard_normal(512).astype(np.float32)
    return v / np.linalg.norm(v)


def test_create_new_refuses_a_taken_id_and_leaves_the_owner_untouched(db_session):
    repo = PersonIdentityRepository(db_session)
    first = repo.create_new(person_id="VIS-2026-5001", embedding=_vec(1), notes="first person")
    with pytest.raises(DuplicatePersonIdError):
        repo.create_new(person_id="VIS-2026-5001", embedding=_vec(2), notes="second person")
    db_session.expire_all()
    owner = repo.get_by_person_id("VIS-2026-5001")
    assert owner.id == first.id
    assert owner.notes == "first person"
    assert np.allclose(np.array(owner.face_embedding, dtype=np.float32), _vec(1), atol=1e-5)


def test_concurrent_mint_collision_re_mints_instead_of_merging(db_session, monkeypatch):
    service = VisitorService(db_session)
    existing = service._create_new_visitor(embedding=_vec(1), notes="first person")
    before = db_session.query(PersonIdentity).count()

    # Simulate the race: this request's count/free-check ran before the other request committed,
    # so it hands out the number that is now taken, then (re-minting) the next free one.
    real_mint = VisitorService._mint_person_id
    handed_out = []

    def racing_mint(self):
        pid = existing.person_id if not handed_out else real_mint(self)
        handed_out.append(pid)
        return pid

    monkeypatch.setattr(VisitorService, "_mint_person_id", racing_mint)
    second = service._create_new_visitor(embedding=_vec(2), notes="second person")

    assert handed_out[0] == existing.person_id
    assert second.person_id != existing.person_id
    assert db_session.query(PersonIdentity).count() == before + 1
    db_session.expire_all()
    owner = service.repo.get_by_person_id(existing.person_id)
    assert owner.notes == "first person"
    assert np.allclose(np.array(owner.face_embedding, dtype=np.float32), _vec(1), atol=1e-5)


def test_gives_up_after_repeated_collisions(db_session, monkeypatch):
    service = VisitorService(db_session)
    taken = service._create_new_visitor(notes="first person").person_id
    before = db_session.query(PersonIdentity).count()
    monkeypatch.setattr(VisitorService, "_mint_person_id", lambda self: taken)
    with pytest.raises(RuntimeError):
        service._create_new_visitor(notes="never stored")
    assert db_session.query(PersonIdentity).count() == before


def test_walk_in_uses_a_fresh_id_when_its_number_was_just_taken(db_session, monkeypatch):
    service = VisitorService(db_session)
    first = service._create_new_visitor(notes="camera visitor")
    real_mint = VisitorService._mint_person_id
    calls = []

    def racing_mint(self):
        calls.append(1)
        return first.person_id if len(calls) == 1 else real_mint(self)

    monkeypatch.setattr(VisitorService, "_mint_person_id", racing_mint)
    resp = service.create_walk_in(WalkInCreateRequest(zone_entered="Main Showroom"))
    assert resp.visitorId != first.person_id
    assert service.repo.get_by_person_id(first.person_id).notes == "camera visitor"
