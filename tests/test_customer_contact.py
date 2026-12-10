"""Customer name / phone on visitor records: typed by staff in the tag and walk-in forms so a tagged
visit can be exported as a CRM lead. Same rule as staff notes: omitted keeps, '' clears."""
import json
from datetime import datetime, timedelta, timezone

from app.db.models.person_identity import PersonIdentity
from app.services.visitor_service import VisitorService

URL = "/api/v1/visitors/VIS-2026-7001/tag"


def _visitor(db, person_id="VIS-2026-7001", **fields):
    ts = datetime.now(timezone.utc) - timedelta(minutes=10)
    db.add(PersonIdentity(person_id=person_id, notes="Tracker #3", created_at=ts, last_seen_at=ts, **fields))
    db.commit()


def _get(db, person_id="VIS-2026-7001"):
    db.expire_all()
    return db.query(PersonIdentity).filter_by(person_id=person_id).one()


def test_tag_saves_customer_contact(client, db_session):
    _visitor(db_session)
    r = client.patch(URL, json={
        "visit_purpose": "Test Ride", "customer_name": "  Ravi   Patel ", "customer_phone": " +91 98765 43210 ",
    })
    assert r.status_code == 200
    body = r.json()
    assert body["customerName"] == "Ravi Patel"
    assert body["customerPhone"] == "+91 98765 43210"
    rec = _get(db_session)
    assert (rec.customer_name, rec.customer_phone) == ("Ravi Patel", "+91 98765 43210")
    assert rec.notes == "Tracker #3"


def test_tag_without_contact_keeps_it_and_empty_clears(client, db_session):
    _visitor(db_session, customer_name="Ravi Patel", customer_phone="9876543210")
    kept = client.patch(URL, json={"visit_purpose": "Booking"}).json()
    assert (kept["customerName"], kept["customerPhone"]) == ("Ravi Patel", "9876543210")
    cleared = client.patch(URL, json={"visit_purpose": "Booking", "customer_name": "", "customer_phone": "  "}).json()
    assert (cleared["customerName"], cleared["customerPhone"]) == (None, None)


def test_tag_rejects_invalid_phone(client, db_session):
    _visitor(db_session)
    for bad in ("12345", "call me", "98765-ABC-10", "1" * 16):
        r = client.patch(URL, json={"visit_purpose": "Test Ride", "customer_phone": bad})
        assert r.status_code == 422, bad
    assert _get(db_session).customer_phone is None


def test_tag_rejects_name_longer_than_column(client, db_session):
    _visitor(db_session)
    r = client.patch(URL, json={"visit_purpose": "Test Ride", "customer_name": "x" * 101})
    assert r.status_code == 422


def test_walk_in_saves_customer_contact(client):
    r = client.post("/api/v1/visitors/walk-in", json={"customer_name": "Asha", "customer_phone": "079-2654 1234"})
    assert r.status_code == 201
    assert r.json()["customerName"] == "Asha"
    assert r.json()["customerPhone"] == "079-2654 1234"


def test_merge_keeps_contact_from_either_record(db_session):
    now = datetime.now(timezone.utc)
    a_in, a_out, b_in = now - timedelta(minutes=30), now - timedelta(minutes=20), now - timedelta(minutes=10)
    db_session.add(PersonIdentity(
        person_id="VIS-2026-7101", created_at=a_in, last_seen_at=a_out, exit_time="10:00 AM", notes="Tracker #1",
        visit_log=json.dumps([{"in": a_in.isoformat(), "out": a_out.isoformat()}]),
    ))
    db_session.add(PersonIdentity(
        person_id="VIS-2026-7102", created_at=b_in, last_seen_at=b_in, notes="Tracker #2",
        customer_name="Ravi Patel", customer_phone="9876543210",
        visit_log=json.dumps([{"in": b_in.isoformat(), "out": None}]),
    ))
    db_session.commit()
    res = VisitorService(db_session).merge_visitors("VIS-2026-7101", "VIS-2026-7102")
    assert (res.customerName, res.customerPhone) == ("Ravi Patel", "9876543210")
