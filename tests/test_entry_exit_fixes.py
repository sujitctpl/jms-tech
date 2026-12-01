"""Regression tests for entry-exit matching, visitor ID minting, and retention fixes."""
from datetime import datetime, timedelta, timezone

import numpy as np

from app.db.models.person_identity import PersonIdentity
from app.repositories.person_identity_repo import PersonIdentityRepository
from app.schemas.visitor import VisitorZoneUpdateRequest, WalkInCreateRequest
from app.services.retention_service import RetentionService
from app.services.visitor_service import VisitorService


def _visitor(db, person_id, notes=None, exit_time=None, created_at=None):
    ts = created_at or datetime.now(timezone.utc)
    rec = PersonIdentity(
        person_id=person_id,
        notes=notes,
        exit_time=exit_time,
        created_at=ts,
        last_seen_at=ts,
    )
    db.add(rec)
    db.commit()
    return rec


def test_exit_tracker_lookup_is_exact_not_substring(db_session):
    """Tracker #4 must not attach its exit to the visitor tagged 'Tracker #42'."""
    _visitor(db_session, "VIS-2026-1042", notes="Walk-in | Tracker #42")
    svc = VisitorService(db_session)

    res = svc.update_visitor_zone(VisitorZoneUpdateRequest(tracker_id="4", exit_time="04:45 PM"))

    assert res is None
    assert svc.repo.get_by_person_id("VIS-2026-1042").exit_time is None


def test_exit_tracker_lookup_matches_exact_tracker(db_session):
    _visitor(db_session, "VIS-2026-1042", notes="Walk-in | Tracker #42")
    svc = VisitorService(db_session)

    res = svc.update_visitor_zone(VisitorZoneUpdateRequest(tracker_id="42", exit_time="04:45 PM"))

    assert res is not None and res.visitorId == "VIS-2026-1042"
    assert res.exitTime is not None


def test_exit_respects_edge_excluded_person(db_session):
    """When the edge ruled a visitor out by face, neither person_id nor tracker lookup may pick it."""
    _visitor(db_session, "VIS-2026-1042", notes="Tracker #42")
    svc = VisitorService(db_session)

    res = svc.update_visitor_zone(
        VisitorZoneUpdateRequest(
            person_id="VIS-2026-1042",
            tracker_id="42",
            exit_time="04:45 PM",
            exclude_person_id="VIS-2026-1042",
        )
    )

    assert res is None
    assert svc.repo.get_by_person_id("VIS-2026-1042").exit_time is None


def test_walk_in_never_reuses_a_live_person_id(db_session):
    """After a delete the row count drops; the next walk-in must not overwrite an existing visitor."""
    for n in (1041, 1042, 1043):
        _visitor(db_session, f"VIS-2026-{n}", notes=f"original {n}")
    svc = VisitorService(db_session)
    assert svc.delete_visitor("VIS-2026-1041")

    res = svc.create_walk_in(WalkInCreateRequest(notes="new walk-in"))

    assert res.visitorId not in ("VIS-2026-1042", "VIS-2026-1043")
    assert svc.repo.get_by_person_id("VIS-2026-1043").notes == "original 1043"


def test_retention_purges_body_only_visitors(db_session):
    """A visitor with only an OSNet body vector (face never captured) must still expire."""
    repo = PersonIdentityRepository(db_session)
    old = datetime.now(timezone.utc) - timedelta(days=30)
    body = np.random.rand(512).astype(np.float32)
    body /= np.linalg.norm(body)
    repo.create_or_update("VIS-BODY-ONLY", None, body, timestamp=old)

    report = RetentionService(db=db_session, retention_days=7).cleanup_expired_embeddings(
        db=db_session, face_crops_dir="nonexistent_dir_for_test"
    )

    rec = repo.get_by_person_id("VIS-BODY-ONLY")
    assert report.expired_count == 1
    assert rec.is_expired is True
    assert rec.body_embedding is None
    assert rec.face_embedding is None


def test_only_today_excludes_yesterday_visitors(db_session):
    """Edge vector matching with only_today=True must ignore previous-day visitors."""
    from app.vision.vector_store import PgVectorStoreManager

    repo = PersonIdentityRepository(db_session)
    emb = np.ones(512, dtype=np.float32)
    emb /= np.linalg.norm(emb)

    yesterday = datetime.now(timezone.utc) - timedelta(days=1)
    repo.create_or_update("VIS-YESTERDAY", emb, timestamp=yesterday)

    today_store = PgVectorStoreManager(db=db_session, similarity_threshold=0.55, only_today=True)
    pid, _ = today_store.find_best_visitor_match(emb)
    assert pid is None
    assert all(p != "VIS-YESTERDAY" for p, _ in repo.get_active_embeddings(only_today=True))

    repo.create_or_update("VIS-TODAY", emb, timestamp=datetime.now(timezone.utc))
    pid_today, sim_today = today_store.find_best_visitor_match(emb)
    assert pid_today == "VIS-TODAY"
    assert sim_today >= 0.99


def test_record_footfall_rotates_prior_day_run_and_links_new_visitor(db_session):
    """Prior-day footfall in an unclosed run must not suppress today's entry, and /detect back-links VisitorTrack."""
    from app.db.models.camera import Camera
    from app.db.models.footfall_event import FootfallEvent
    from app.db.models.processing_run import ProcessingRun
    from app.db.models.visitor_track import VisitorTrack
    from app.repositories.footfall_event_repo import FootfallEventRepository
    from app.repositories.visitor_track_repo import VisitorTrackRepository
    from app.schemas.camera import FootfallRecordRequest
    from app.schemas.visitor import VisitorDetectRequest
    from app.services.camera_service import CameraService

    cam = Camera(name="Showroom Camera 101 (Main Glass Entrance)", stream_url="rtsp://localhost/101")
    db_session.add(cam)
    db_session.commit()

    yesterday = datetime.now(timezone.utc) - timedelta(days=1)
    old_run = ProcessingRun(camera_id=cam.id, status="RUNNING", started_at=yesterday)
    db_session.add(old_run)
    db_session.commit()

    _visitor(db_session, "VIS-2026-1122", created_at=yesterday)
    old_vt = VisitorTrackRepository(db_session).get_or_create(
        camera_id=cam.id,
        processing_run_id=old_run.id,
        tracker_id="226",
        timestamp=yesterday,
        person_id="VIS-2026-1122",
    )
    FootfallEventRepository(db_session).record_entry(cam.id, old_vt.id, occurred_at=yesterday)

    # Today's entry arrives without processing_run_id and unresolved person_id
    cam_svc = CameraService(db_session)
    resp = cam_svc.record_footfall(
        cam.id,
        FootfallRecordRequest(tracker_id="226", confidence=0.94, person_id=None),
    )
    assert resp.success is True
    assert resp.total_camera_footfall == 2
    db_session.refresh(old_run)
    assert old_run.status == "COMPLETED"

    # Subsequent /visitors/detect mints VIS-2026-* and back-links today's VisitorTrack
    vis_svc = VisitorService(db_session)
    det = vis_svc.process_detection(
        VisitorDetectRequest(
            camera_id=str(cam.id),
            camera_name=cam.name,
            tracker_id="226",
            is_entrance=True,
        )
    )
    assert det.is_new is True
    today_vt = db_session.query(VisitorTrack).filter(VisitorTrack.id == resp.visitor_track_id).first()
    assert today_vt is not None
    assert today_vt.person_id == det.person_id
    assert db_session.query(FootfallEvent).filter(FootfallEvent.visitor_track_id == today_vt.id).count() == 1


def test_handoff_transfers_pending_and_confirmed_entry_state():
    """ID flips during or after doorway crossing must carry pending/confirmed entry state to the new track."""
    from unittest.mock import MagicMock
    from local_detector import ENTRY_CONFIRM_SECONDS, VisitorZoneTracker, transfer_track_handoff_state

    assert ENTRY_CONFIRM_SECONDS == 3.5

    mock_sync = MagicMock()
    vzt = VisitorZoneTracker(sync_client=mock_sync, sync_interval=4.0, waiting_cutoff_seconds=120.0)
    zm = MagicMock()
    zm.counted_attendance_ids = {226}
    idm = MagicMock()
    idm.track_embeddings = {}

    now_ts = 1000.0
    vzt.update_visitor_zone(226, None, now_ts - 1.0, person_id="VIS-2026-1165", is_employee_nearby=False)

    track_start_times = {226: now_ts - 1.5}
    track_display_aliases = {}
    pending_line_crossings = {226: {"crossed_ts": now_ts - 1.5, "box": (10, 10, 50, 150)}}
    confirmed_visitor_tracks = {226}
    notified_track_ids = {226}
    track_best_snapshots = {226: {"portrait": "crop"}}

    # Tight ByteTrack flicker (<2s, <=0.8m, strong torso match) preserves pending/confirmed state & PID
    matched_cand = {
        "track_id": 226,
        "display_id": 226,
        "person_id": "VIS-2026-1165",
        "first_seen_ts": now_ts - 1.5,
        "waiting_seconds": 1.0,
        "waiting_breach": False,
        "zone_dwell": {"Main Showroom": 1.0},
        "handoff_dt": 0.4,
        "handoff_color_corr": 0.88,
        "handoff_dist_m": 0.3,
    }
    pid = transfer_track_handoff_state(
        old_id=226,
        new_id=240,
        matched_cand=matched_cand,
        current_box=(12, 12, 52, 152),
        now_ts=now_ts,
        is_entrance=True,
        track_start_times=track_start_times,
        track_display_aliases=track_display_aliases,
        pending_line_crossings=pending_line_crossings,
        confirmed_visitor_tracks=confirmed_visitor_tracks,
        notified_track_ids=notified_track_ids,
        track_best_snapshots=track_best_snapshots,
        zone_manager=zm,
        visitor_zone_tracker=vzt,
        identity_manager=idm,
    )

    assert pid == "VIS-2026-1165"
    assert 240 in pending_line_crossings and 226 not in pending_line_crossings
    assert 240 in confirmed_visitor_tracks and 226 not in confirmed_visitor_tracks
    assert 240 in notified_track_ids and 226 not in notified_track_ids
    assert 240 in zm.counted_attendance_ids and 226 not in zm.counted_attendance_ids
    assert "240" in vzt.sessions and "226" not in vzt.sessions
    assert track_best_snapshots[240]["portrait"] == "crop"

    # Loose entrance handoff (>2s, no biometric face embedding) must still transfer crossing/confirmed state,
    # while withholding person_id to avoid mixing two visitors near the door.
    loose_cand = {
        "track_id": 240,
        "display_id": 226,
        "person_id": "VIS-2026-1165",
        "first_seen_ts": now_ts - 5.0,
        "waiting_seconds": 4.0,
        "waiting_breach": False,
        "zone_dwell": {"Main Showroom": 4.0},
        "handoff_dt": 4.5,
        "handoff_color_corr": 0.60,
        "handoff_dist_m": 1.4,
    }
    pid2 = transfer_track_handoff_state(
        old_id=240,
        new_id=255,
        matched_cand=loose_cand,
        current_box=(20, 20, 60, 160),
        now_ts=now_ts + 4.5,
        is_entrance=True,
        track_start_times=track_start_times,
        track_display_aliases=track_display_aliases,
        pending_line_crossings=pending_line_crossings,
        confirmed_visitor_tracks=confirmed_visitor_tracks,
        notified_track_ids=notified_track_ids,
        track_best_snapshots=track_best_snapshots,
        zone_manager=zm,
        visitor_zone_tracker=vzt,
        identity_manager=idm,
    )
    assert pid2 is None
    assert 255 in pending_line_crossings
    assert 255 in confirmed_visitor_tracks


def test_parse_dwell_seconds_handles_edge_formats():
    from app.services.visitor_service import parse_dwell_seconds

    assert parse_dwell_seconds("45s") == 45
    assert parse_dwell_seconds("3m 20s") == 200
    assert parse_dwell_seconds("2 mins") == 120
    assert parse_dwell_seconds("1h 05m 20s") == 3920
    assert parse_dwell_seconds(None) == 0


def test_exit_rejected_when_track_dwell_exceeds_time_since_registration(db_session):
    """VIS-2026-1092: registered 109 s ago, but the exiting track had been inside 3m 20s."""
    created = datetime.now(timezone.utc) - timedelta(seconds=109)
    _visitor(db_session, "VIS-2026-1092", notes="Walk-in | Tracker #7", created_at=created)
    svc = VisitorService(db_session)

    res = svc.update_visitor_zone(VisitorZoneUpdateRequest(
        person_id="VIS-2026-1092", tracker_id="99", exit_time="02:15 PM",
        zone_dwell={"Main Showroom": "3m 20s"},
    ))

    assert res is None
    assert svc.repo.get_by_person_id("VIS-2026-1092").exit_time is None


def test_exit_allowed_when_track_dwell_fits_registration_time(db_session):
    created = datetime.now(timezone.utc) - timedelta(seconds=300)
    _visitor(db_session, "VIS-2026-1093", notes="Walk-in | Tracker #7", created_at=created)
    svc = VisitorService(db_session)

    res = svc.update_visitor_zone(VisitorZoneUpdateRequest(
        person_id="VIS-2026-1093", tracker_id="99", exit_time="02:15 PM",
        zone_dwell={"Main Showroom": "3m 20s"},
    ))

    assert res is not None and res.visitorId == "VIS-2026-1093"


def test_exit_dwell_gate_skipped_for_registering_track(db_session):
    """Same continuous track that registered the visitor is trusted; the gate must not second-guess it."""
    created = datetime.now(timezone.utc) - timedelta(seconds=109)
    _visitor(db_session, "VIS-2026-1094", notes="Walk-in | Tracker #7", created_at=created)
    svc = VisitorService(db_session)

    res = svc.update_visitor_zone(VisitorZoneUpdateRequest(
        person_id="VIS-2026-1094", tracker_id="7", exit_time="02:15 PM",
        zone_dwell={"Main Showroom": "3m 20s"},
    ))

    assert res is not None and res.visitorId == "VIS-2026-1094"
