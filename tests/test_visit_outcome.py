"""Visit outcome (Booked / Follow-up / Not interested) used for walk-in to booking conversion."""
from datetime import datetime, timezone

import pytest

from app.db.models.person_identity import PersonIdentity


def _visitor(db, person_id="VIS-2026-7001", **fields):
    now = datetime.now(timezone.utc)
    db.add(PersonIdentity(person_id=person_id, created_at=now, last_seen_at=now, **fields))
    db.commit()


def _tag(client, person_id="VIS-2026-7001", **body):
    return client.patch(f"/api/v1/visitors/{person_id}/tag", json={"visit_purpose": "Test Ride", **body})


def test_tag_records_outcome_and_returns_it(client, db_session):
    _visitor(db_session)
    r = _tag(client, visit_outcome="Booked")
    assert r.status_code == 200
    assert r.json()["visitOutcome"] == "Booked"
    listed = client.get("/api/v1/visitors").json()["visitors"]
    assert listed[0]["visitOutcome"] == "Booked"


def test_tag_without_outcome_keeps_stored_outcome(client, db_session):
    _visitor(db_session, visit_outcome="Follow-up")
    r = _tag(client, assigned_salesperson="Asha")
    assert r.status_code == 200
    assert r.json()["visitOutcome"] == "Follow-up"


def test_empty_outcome_clears_it(client, db_session):
    _visitor(db_session, visit_outcome="Booked")
    r = _tag(client, visit_purpose="Service", visit_outcome="")
    assert r.status_code == 200
    assert r.json()["visitOutcome"] is None


@pytest.mark.parametrize("bad", ["booked", "Sold", "x" * 30])
def test_tag_rejects_unknown_outcome(client, db_session, bad):
    _visitor(db_session)
    assert _tag(client, visit_outcome=bad).status_code == 422


def test_untagged_visitor_has_no_outcome(client, db_session):
    _visitor(db_session)
    v = client.get("/api/v1/visitors").json()["visitors"][0]
    assert v["visitOutcome"] is None


def test_walk_in_can_carry_outcome(client):
    r = client.post("/api/v1/visitors/walk-in", json={"visit_purpose": "Booking", "visit_outcome": "Booked"})
    assert r.status_code == 201
    assert r.json()["visitOutcome"] == "Booked"


def test_tagging_config_keeps_is_sales_flag(client, tmp_path, monkeypatch):
    monkeypatch.setattr("app.core.tagging_config.TAGGING_CONFIG_PATH", str(tmp_path / "tagging_config.json"))
    cfg = {
        "presetId": "custom",
        "purposes": [
            {"id": "a", "label": "Test Ride", "color": "#ef4444", "isActive": True, "isSales": True},
            {"id": "b", "label": "Service", "color": "#8b5cf6", "isActive": True, "isSales": False},
            {"id": "c", "label": "Other", "color": "#94a3b8", "isActive": True},
        ],
        "staffFieldLabel": "Advisor",
        "notesFieldLabel": "Notes",
        "notesPlaceholder": "",
        "requireManualPurpose": True,
    }
    assert client.put("/api/v1/settings/tagging", json=cfg).status_code == 200
    got = client.get("/api/v1/settings/tagging").json()
    assert [p["isSales"] for p in got["purposes"]] == [True, False, None]
