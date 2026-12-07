"""Date-bounded visitor listing, visit-purpose length limit, and the shared tagging-config endpoint."""
from datetime import datetime, time, timedelta, timezone

import pytest

from app.db.models.person_identity import PersonIdentity
from app.services.visitor_service import VisitorService

IST = timezone(timedelta(hours=5, minutes=30))


def _visitor_on_ist_day(db, person_id, day, hour=12):
    ts = datetime.combine(day, time(hour), tzinfo=IST).astimezone(timezone.utc)
    db.add(PersonIdentity(person_id=person_id, created_at=ts, last_seen_at=ts))
    db.commit()


def _ids(resp):
    return {v.visitorId for v in resp.visitors}


def test_list_visitors_date_range_is_inclusive_ist_days(db_session):
    today = datetime.now(IST).date()
    _visitor_on_ist_day(db_session, "VIS-2026-9001", today)
    _visitor_on_ist_day(db_session, "VIS-2026-9002", today - timedelta(days=1))
    _visitor_on_ist_day(db_session, "VIS-2026-9003", today - timedelta(days=3))
    _visitor_on_ist_day(db_session, "VIS-2026-9004", today - timedelta(days=40))
    svc = VisitorService(db_session)

    assert _ids(svc.list_visitors(date_from=today)) == {"VIS-2026-9001"}
    assert _ids(
        svc.list_visitors(date_from=today - timedelta(days=3), date_to=today - timedelta(days=1))
    ) == {"VIS-2026-9002", "VIS-2026-9003"}
    assert "VIS-2026-9004" not in _ids(svc.list_visitors(date_from=today - timedelta(days=30)))


def test_list_visitors_day_boundary_uses_ist_midnight(db_session):
    """00:30 IST belongs to that IST day even though it is the previous day in UTC."""
    today = datetime.now(IST).date()
    _visitor_on_ist_day(db_session, "VIS-2026-9010", today - timedelta(days=1), hour=0)
    _visitor_on_ist_day(db_session, "VIS-2026-9011", today - timedelta(days=2), hour=23)
    svc = VisitorService(db_session)
    day = today - timedelta(days=1)
    assert _ids(svc.list_visitors(date_from=day, date_to=day)) == {"VIS-2026-9010"}


def test_dated_listing_is_not_capped_at_200(db_session):
    yesterday = datetime.now(IST).date() - timedelta(days=1)
    for i in range(205):
        db_session.add(
            PersonIdentity(
                person_id=f"VIS-2026-8{i:03d}",
                created_at=datetime.combine(yesterday, time(12), tzinfo=IST).astimezone(timezone.utc),
            )
        )
    db_session.commit()
    resp = VisitorService(db_session).list_visitors(date_from=yesterday, date_to=yesterday)
    assert len(resp.visitors) == 205


def test_list_endpoint_rejects_inverted_range(client):
    r = client.get("/api/v1/visitors", params={"date_from": "2026-12-05", "date_to": "2026-12-01"})
    assert r.status_code == 400


def test_tag_rejects_purpose_longer_than_column(client):
    r = client.patch("/api/v1/visitors/VIS-2026-0001/tag", json={"visit_purpose": "x" * 51})
    assert r.status_code == 422


def _config(**overrides):
    cfg = {
        "presetId": "custom",
        "purposes": [
            {"id": "a", "label": "Bridal Enquiry", "color": "#ec4899", "isActive": True},
            {"id": "b", "label": "Other", "color": "#94a3b8", "isActive": False},
        ],
        "staffFieldLabel": "Assign Advisor",
        "notesFieldLabel": "Notes",
        "notesPlaceholder": "...",
        "requireManualPurpose": True,
    }
    cfg.update(overrides)
    return cfg


@pytest.fixture
def tagging_path(tmp_path, monkeypatch):
    path = tmp_path / "tagging_config.json"
    monkeypatch.setattr("app.core.tagging_config.TAGGING_CONFIG_PATH", str(path))
    return path


def test_tagging_config_roundtrip(client, tagging_path):
    assert client.get("/api/v1/settings/tagging").json() is None
    r = client.put("/api/v1/settings/tagging", json=_config())
    assert r.status_code == 200
    assert tagging_path.exists()
    got = client.get("/api/v1/settings/tagging").json()
    assert [p["label"] for p in got["purposes"]] == ["Bridal Enquiry", "Other"]


@pytest.mark.parametrize(
    "purposes",
    [
        # every purpose hidden -> nothing selectable in the Tag modal
        [{"id": "a", "label": "Gold", "color": "#f59e0b", "isActive": False}],
        # case-insensitive duplicate
        [
            {"id": "a", "label": "Gold", "color": "#f59e0b", "isActive": True},
            {"id": "b", "label": "gold ", "color": "#f59e0b", "isActive": True},
        ],
        # label longer than the visit_purpose column
        [{"id": "a", "label": "x" * 51, "color": "#f59e0b", "isActive": True}],
    ],
)
def test_tagging_config_rejects_unusable_purposes(client, tagging_path, purposes):
    r = client.put("/api/v1/settings/tagging", json=_config(purposes=purposes))
    assert r.status_code == 422
    assert not tagging_path.exists()


def test_tagging_config_store_profiles_roundtrip(client, tagging_path):
    purposes = _config()["purposes"]
    profiles = [
        {"id": "store_1", "name": "My Jewellery Store", "purposes": purposes},
        {"id": "store_2", "name": "Outlet", "purposes": []},
    ]
    r = client.put("/api/v1/settings/tagging", json=_config(presetId="store_1", storeProfiles=profiles))
    assert r.status_code == 200
    got = client.get("/api/v1/settings/tagging").json()
    assert got["presetId"] == "store_1"
    assert [p["name"] for p in got["storeProfiles"]] == ["My Jewellery Store", "Outlet"]


def test_tagging_config_rejects_duplicate_store_names(client, tagging_path):
    profiles = [
        {"id": "s1", "name": "Outlet", "purposes": []},
        {"id": "s2", "name": "outlet ", "purposes": []},
    ]
    r = client.put("/api/v1/settings/tagging", json=_config(storeProfiles=profiles))
    assert r.status_code == 422
