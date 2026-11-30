"""Body-only same-day re-entry (VisitorService._match_departed_by_body) on real Main Gate snapshots.

VIS-2026-1130 and VIS-2026-1131 were the same woman (cream sweater) who left and came back with her face
not visible, and used to get two rows. The 'man' crop is a different person who scored reid 0.72 against her.
Snapshots are only read, never written. Skipped when they are not present.
"""
import os
from datetime import datetime, timedelta, timezone

import cv2
import pytest

from app.db.models.person_identity import PersonIdentity
from app.services.visitor_service import VisitorService

UP = os.path.join("static", "uploads", "visitors")
F_1130_IN = os.path.join(UP, "VIS-2026-1130_1796018231.jpg")
F_1131_IN = os.path.join(UP, "VIS-2026-1131_1796018413.jpg")
F_MAN = os.path.join(UP, "VIS-2026-1123_exit_1796018720.jpg")

pytestmark = pytest.mark.skipif(
    not all(os.path.isfile(f) for f in (F_1130_IN, F_1131_IN, F_MAN)), reason="real snapshots not present"
)


def _departed(db, pid, avatar, minutes_ago=2):
    now = datetime.now(timezone.utc)
    rec = PersonIdentity(
        person_id=pid, avatar_url="/" + avatar.replace(os.sep, "/"), exit_time="11:28 AM",
        created_at=now - timedelta(minutes=minutes_ago + 1), last_seen_at=now - timedelta(minutes=minutes_ago),
        notes="Tracker #1",
    )
    db.add(rec)
    db.commit()
    return rec


def test_same_woman_returning_resumes_departed_record(db_session):
    _departed(db_session, "VIS-TEST-A", F_1130_IN)
    got = VisitorService(db_session)._match_departed_by_body(cv2.imread(F_1131_IN), datetime.now(timezone.utc))
    assert got is not None and got[0].person_id == "VIS-TEST-A"


def test_different_person_does_not_resume_record(db_session):
    _departed(db_session, "VIS-TEST-A", F_1130_IN)
    assert VisitorService(db_session)._match_departed_by_body(cv2.imread(F_MAN), datetime.now(timezone.utc)) is None


def test_departed_long_ago_is_not_a_candidate(db_session):
    _departed(db_session, "VIS-TEST-A", F_1130_IN, minutes_ago=90)
    assert VisitorService(db_session)._match_departed_by_body(cv2.imread(F_1131_IN), datetime.now(timezone.utc)) is None
