import datetime
import uuid
import numpy as np
import pytest
from app.db.models.employee import Employee
from app.db.models.employee_attendance import EmployeeAttendanceLog, EmployeeDailyAttendance
from app.db.models.person_identity import PersonIdentity
from app.repositories.employee_repo import EmployeeRepository
from app.repositories.employee_attendance_repo import EmployeeAttendanceRepository
from app.repositories.person_identity_repo import PersonIdentityRepository
from app.services.retention_service import RetentionService
from app.vision.employee_recognizer import EmployeeRecognitionManager
from app.vision.vector_store import PgVectorStoreManager


def make_random_embedding(seed: int = 42) -> np.ndarray:
    rng = np.random.RandomState(seed)
    emb = rng.randn(512).astype(np.float32)
    norm = np.linalg.norm(emb)
    if norm > 0:
        emb = emb / norm
    return emb


# -------------------------------------------------------------------------
# 1. Employee Repository & Management Tests
# -------------------------------------------------------------------------

def test_employee_creation_and_retrieval(db_session):
    repo = EmployeeRepository(db_session)
    emp = repo.create(
        employee_id="EMP-1001",
        name="Alice Sharma",
        department="Sales",
        designation="Sales Executive",
        shift_start_time=datetime.time(9, 30),
        shift_end_time=datetime.time(18, 30),
        late_grace_minutes=15,
        early_departure_grace_minutes=15,
    )
    assert emp.id is not None
    assert emp.employee_id == "EMP-1001"
    assert emp.name == "Alice Sharma"
    assert emp.is_active is True

    fetched = repo.get_by_emp_id("EMP-1001")
    assert fetched is not None
    assert fetched.name == "Alice Sharma"
    assert fetched.shift_start_time == datetime.time(9, 30)


def test_employee_update_and_deactivation(db_session):
    repo = EmployeeRepository(db_session)
    emp = repo.create(
        employee_id="EMP-1002",
        name="Bob Verma",
        department="Inventory",
        designation="Manager",
    )
    updated = repo.update(emp, name="Robert Verma", department="Operations", is_active=False)
    assert updated.name == "Robert Verma"
    assert updated.department == "Operations"
    assert updated.is_active is False

    active_emps = repo.list_employees(is_active=True)
    assert not any(e.employee_id == "EMP-1002" for e in active_emps)


def test_employee_biometric_face_registration(db_session):
    repo = EmployeeRepository(db_session)
    emp = repo.create(
        employee_id="EMP-1003",
        name="Charlie Patel",
        department="Security",
    )
    emb = make_random_embedding(seed=101)
    updated = repo.update_face_embedding(emp, emb)
    assert updated.has_face_registered is True
    assert updated.face_embedding is not None

    stored_emb = updated.get_embedding_array()
    assert stored_emb is not None
    assert np.allclose(stored_emb, emb, atol=1e-5)


# -------------------------------------------------------------------------
# 2. Dedicated Employee Recognition Engine (ArcFace + pgvector)
# -------------------------------------------------------------------------

def test_employee_recognition_manager_matching():
    vector_mgr = PgVectorStoreManager(similarity_threshold=0.55)
    recog_mgr = EmployeeRecognitionManager(vector_store=vector_mgr, similarity_threshold=0.55)

    emp1_emb = make_random_embedding(seed=201)
    emp2_emb = make_random_embedding(seed=202)

    recog_mgr.register_employee("EMP-001", emp1_emb)
    recog_mgr.register_employee("EMP-002", emp2_emb)

    # Mock embedder output
    class MockEmbedder:
        def __init__(self, emb):
            self.emb = emb
        def is_face_reliable(self, face_crop, face_conf, landmarks):
            return True, "reliable"
        def extract_embedding(self, face_crop, landmarks):
            return self.emb

    # Probe with emp1 face
    recog_mgr.embedder = MockEmbedder(emp1_emb)
    dummy_crop = np.zeros((100, 100, 3), dtype=np.uint8)
    match = recog_mgr.evaluate_track_face(tracker_id="track_10", face_crop=dummy_crop, face_conf=0.95)

    assert match is not None
    emp_id, score = match
    assert emp_id == "EMP-001"
    assert score > 0.95
    assert recog_mgr.is_track_employee("track_10") is True
    assert recog_mgr.get_employee_id("track_10") == "EMP-001"

    # Maintain employee ID across ByteTrack tracking session
    cached_match = recog_mgr.evaluate_track_face(tracker_id="track_10", face_crop=None, face_conf=0.0)
    assert cached_match == ("EMP-001", 1.0)

    # When track disappears and new track ID assigned
    recog_mgr.on_track_lost("track_10")
    assert recog_mgr.is_track_employee("track_10") is False

    # New track 11 for the same employee
    match_new_track = recog_mgr.evaluate_track_face(tracker_id="track_11", face_crop=dummy_crop, face_conf=0.92)
    assert match_new_track is not None
    assert match_new_track[0] == "EMP-001"
    assert recog_mgr.get_employee_id("track_11") == "EMP-001"


def test_employee_recognition_manager_unknown_visitor():
    vector_mgr = PgVectorStoreManager(similarity_threshold=0.60)
    recog_mgr = EmployeeRecognitionManager(vector_store=vector_mgr, similarity_threshold=0.60)

    emp_emb = make_random_embedding(seed=301)
    recog_mgr.register_employee("EMP-ADMIN", emp_emb)

    # Visitor with orthogonal/unrelated embedding
    visitor_emb = make_random_embedding(seed=999)

    class MockEmbedder:
        def is_face_reliable(self, face_crop, face_conf, landmarks):
            return True, "reliable"
        def extract_embedding(self, face_crop, landmarks):
            return visitor_emb

    recog_mgr.embedder = MockEmbedder()
    dummy_crop = np.zeros((100, 100, 3), dtype=np.uint8)
    match = recog_mgr.evaluate_track_face(tracker_id="track_99", face_crop=dummy_crop, face_conf=0.90)

    # Unknown visitor must NOT be recognized as staff
    assert match is None
    assert recog_mgr.is_track_employee("track_99") is False
    assert recog_mgr.get_employee_id("track_99") is None


# -------------------------------------------------------------------------
# 3. Attendance Rules & Daily Aggregations
# -------------------------------------------------------------------------

def test_attendance_checkin_checkout_hours_and_debounce(db_session):
    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)

    emp = emp_repo.create(
        employee_id="EMP-2001",
        name="Devendra Joshi",
        department="Finance",
        shift_start_time=datetime.time(9, 0),
        shift_end_time=datetime.time(18, 0),
        late_grace_minutes=15,
        early_departure_grace_minutes=15,
    )

    t_base = datetime.datetime(2026, 10, 29, 8, 55, 0, tzinfo=datetime.timezone.utc)

    # 1. First punch (Check-in) on time
    log1, daily1 = att_repo.record_attendance_event(
        employee_id="EMP-2001",
        event_time=t_base,
        event_type="CHECK_IN",
        confidence=0.98,
        debounce_seconds=180,
    )
    assert log1 is not None
    assert daily1 is not None
    assert daily1.status == "PRESENT"
    assert daily1.is_late is False
    assert daily1.late_minutes == 0
    assert daily1.total_work_hours == 0.0

    # 2. Debounced punch within 3 minutes (e.g. at 8:56:30)
    t_dup = t_base + datetime.timedelta(seconds=90)
    log_dup, daily_dup = att_repo.record_attendance_event(
        employee_id="EMP-2001",
        event_time=t_dup,
        debounce_seconds=180,
    )
    assert log_dup is None  # Suppressed duplicate!
    logs_debounced = att_repo.get_employee_logs(emp.id)
    assert len(logs_debounced) == 1

    # 3. Exit punch at 18:05:00 (after 9.1 hours)
    t_exit = datetime.datetime(2026, 10, 29, 18, 5, 0, tzinfo=datetime.timezone.utc)
    log_exit, daily_exit = att_repo.record_attendance_event(
        employee_id="EMP-2001",
        event_time=t_exit,
        event_type="CHECK_OUT",
        debounce_seconds=180,
    )
    assert log_exit is not None
    logs_total = att_repo.get_employee_logs(emp.id)
    assert len(logs_total) == 2
    assert daily_exit.is_early_departure is False
    assert daily_exit.early_departure_minutes == 0
    assert daily_exit.total_work_hours >= 9.15


def test_attendance_late_arrival_and_early_departure(db_session):
    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)

    emp = emp_repo.create(
        employee_id="EMP-2002",
        name="Pooja Mehta",
        department="Marketing",
        shift_start_time=datetime.time(9, 0),
        shift_end_time=datetime.time(18, 0),
        late_grace_minutes=15,
        early_departure_grace_minutes=15,
    )

    # Shift starts at 09:00. Arrival at 09:35 (20 mins beyond 15m grace)
    t_late = datetime.datetime(2026, 10, 29, 9, 35, 0, tzinfo=datetime.timezone.utc)
    log_in, daily = att_repo.record_attendance_event(
        employee_id="EMP-2002",
        event_time=t_late,
        debounce_seconds=60,
    )
    assert daily.is_late is True
    assert daily.late_minutes == 35

    # Exit early at 17:15 (45 mins before 18:00, beyond 15m grace)
    t_early_exit = datetime.datetime(2026, 10, 29, 17, 15, 0, tzinfo=datetime.timezone.utc)
    log_out, daily_updated = att_repo.record_attendance_event(
        employee_id="EMP-2002",
        event_time=t_early_exit,
        debounce_seconds=60,
    )
    assert daily_updated.is_early_departure is True
    assert daily_updated.early_departure_minutes == 45
    assert daily_updated.status == "LATE"


def test_attendance_mark_absences(db_session):
    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)

    # Create 2 active employees and 1 inactive
    e1 = emp_repo.create(employee_id="EMP-ACTIVE-1", name="Emp One")
    e2 = emp_repo.create(employee_id="EMP-ACTIVE-2", name="Emp Two")
    e3 = emp_repo.create(employee_id="EMP-INACTIVE", name="Emp Three", is_active=False)

    target_date = datetime.date(2026, 10, 29)

    # Only e1 checks in
    att_repo.record_attendance_event(
        employee_id=e1.employee_id,
        event_time=datetime.datetime(2026, 10, 29, 9, 0, tzinfo=datetime.timezone.utc),
    )

    # Mark absences for the day
    absent_count = att_repo.mark_absences(target_date)
    assert absent_count == 1  # Only e2 should be marked absent, inactive e3 is ignored

    records = att_repo.get_daily_summary(target_date)
    status_map = {r.employee.employee_id: r.status for r in records}
    assert status_map["EMP-ACTIVE-1"] == "PRESENT"
    assert status_map["EMP-ACTIVE-2"] == "ABSENT"
    assert "EMP-INACTIVE" not in status_map


# -------------------------------------------------------------------------
# 4. Data Retention Isolation: Employee Biometrics are NOT Expired
# -------------------------------------------------------------------------

def test_employee_biometric_data_retention_exemption(db_session):
    emp_repo = EmployeeRepository(db_session)
    ident_repo = PersonIdentityRepository(db_session)
    visitor_vector_store = PgVectorStoreManager(similarity_threshold=0.50)

    # 1. Register employee with face embedding
    emp = emp_repo.create(employee_id="EMP-PERMANENT", name="Staff Member")
    emp_emb = make_random_embedding(seed=777)
    emp_repo.update_face_embedding(emp, emp_emb)

    # 2. Register visitor with face embedding created 20 days ago
    vis_emb = make_random_embedding(seed=888)
    visitor_vector_store.add("VISITOR-EXPIRED", vis_emb)
    old_time = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=20)
    ident_repo.create_or_update("VISITOR-EXPIRED", vis_emb, old_time)

    # Verify both exist before retention cleanup
    assert ident_repo.get_by_person_id("VISITOR-EXPIRED") is not None
    assert emp_repo.get_by_emp_id("EMP-PERMANENT") is not None
    assert emp.face_embedding is not None

    # 3. Run visitor 14-day rolling retention policy
    retention_svc = RetentionService(
        db_session=db_session,
        vector_store=visitor_vector_store,
        retention_days=14,
    )
    result = retention_svc.cleanup_expired_embeddings()
    assert result.expired_count == 1

    # Visitor embedding must be removed
    assert visitor_vector_store.get_count() == 0
    expired_vis = ident_repo.get_by_person_id("VISITOR-EXPIRED")
    assert expired_vis.face_embedding is None

    # CRITICAL: Employee record and biometric face embedding MUST REMAIN INTACT!
    emp_after = emp_repo.get_by_emp_id("EMP-PERMANENT")
    assert emp_after is not None
    assert emp_after.face_embedding is not None
    assert emp_after.has_face_registered is True
    assert np.allclose(emp_after.get_embedding_array(), emp_emb, atol=1e-5)


# -------------------------------------------------------------------------
# 5. REST APIs for Employee Registration and Attendance
# -------------------------------------------------------------------------

def test_employee_registration_and_listing_api(client):
    # 1. Create employee
    payload = {
        "employee_id": "EMP-REST-01",
        "name": "Sunita Rao",
        "department": "Jewelry Design",
        "designation": "Chief Designer",
        "shift_start_time": "10:00:00",
        "shift_end_time": "19:00:00",
        "late_grace_minutes": 20,
        "early_departure_grace_minutes": 20,
    }
    res = client.post("/api/v1/employees", json=payload)
    assert res.status_code == 201
    data = res.json()
    assert data["employee_id"] == "EMP-REST-01"
    assert data["name"] == "Sunita Rao"
    assert data["has_face_registered"] is False
    # Biometric data MUST NOT be exposed in response
    assert "face_embedding" not in data

    # 2. Duplicate ID fails
    res_dup = client.post("/api/v1/employees", json=payload)
    assert res_dup.status_code == 409

    # 3. List employees
    res_list = client.get("/api/v1/employees?department=Jewelry Design")
    assert res_list.status_code == 200
    emps = res_list.json()
    assert len(emps) == 1
    assert emps[0]["employee_id"] == "EMP-REST-01"


def test_employee_biometric_enrollment_api(client):
    # Register employee
    client.post("/api/v1/employees", json={
        "employee_id": "EMP-BIO-01",
        "name": "Karan Singhania",
        "department": "Showroom",
    })

    # Enroll face embedding vector
    emb = make_random_embedding(seed=555).tolist()
    res = client.post("/api/v1/employees/EMP-BIO-01/face", json={"embedding": emb})
    assert res.status_code == 200
    data = res.json()
    assert data["has_face_registered"] is True
    assert "face_embedding" not in data


def test_manual_attendance_punch_api(client):
    client.post("/api/v1/employees", json={
        "employee_id": "EMP-PUNCH-01",
        "name": "Rahul Kapoor",
        "department": "Security",
    })

    # Record punch
    punch_payload = {
        "employee_id": "EMP-PUNCH-01",
        "event_type": "CHECK_IN",
        "confidence": 0.96,
    }
    res = client.post("/api/v1/attendance/punch", json=punch_payload)
    assert res.status_code == 200
    data = res.json()
    assert data["success"] is True
    assert data["employee_id"] == "EMP-PUNCH-01"
    assert data["status"] in ("PRESENT", "LATE")


def test_employee_multi_image_upload_api(client):
    import cv2
    # 1. Register employee
    client.post("/api/v1/employees", json={
        "employee_id": "EMP-MULTI-01",
        "name": "Ananya Sen",
        "department": "Sales",
    })

    # 2. Generate two test portrait image buffers
    img1 = np.full((120, 120, 3), 180, dtype=np.uint8)
    img2 = np.full((120, 120, 3), 210, dtype=np.uint8)
    _, buf1 = cv2.imencode(".jpg", img1)
    _, buf2 = cv2.imencode(".jpg", img2)

    # 3. Upload multiple images with 1st photo as profile picture
    files = [
        ("files", ("avatar_angle1.jpg", buf1.tobytes(), "image/jpeg")),
        ("files", ("avatar_angle2.jpg", buf2.tobytes(), "image/jpeg")),
    ]
    res = client.post("/api/v1/employees/EMP-MULTI-01/face/upload", files=files)
    assert res.status_code == 200
    data = res.json()
    assert data["has_face_registered"] is True
    # Verify 1st photo was saved as primary profile picture
    assert data["photo_url"] is not None
    assert "EMP-MULTI-01_profile" in data["photo_url"]


def test_employee_multi_image_base64_enrollment_api(client):
    import base64
    import cv2
    img1 = np.full((100, 100, 3), 150, dtype=np.uint8)
    img2 = np.full((100, 100, 3), 200, dtype=np.uint8)
    _, buf1 = cv2.imencode(".jpg", img1)
    _, buf2 = cv2.imencode(".jpg", img2)
    b64_1 = base64.b64encode(buf1.tobytes()).decode("ascii")
    b64_2 = base64.b64encode(buf2.tobytes()).decode("ascii")

    res = client.post("/api/v1/employees", json={
        "employee_id": "EMP-MULTI-B64",
        "name": "Deepak Mehta",
        "department": "Customer Relations",
        "face_images_base64": [b64_1, b64_2],
    })
    assert res.status_code == 201
    data = res.json()
    assert data["has_face_registered"] is True
    assert data["face_photos_count"] >= 1
    assert data["photo_url"] is not None
    assert "EMP-MULTI-B64_profile" in data["photo_url"]


def test_multi_frame_voting_buffer():
    """Point 1: Verifies multi-frame temporal confirmation eliminates single-frame false matches."""
    from app.vision.vector_store import PgVectorStoreManager
    store = PgVectorStoreManager(similarity_threshold=0.55)
    recog_mgr = EmployeeRecognitionManager(
        vector_store=store,
        similarity_threshold=0.55,
        min_confirm_frames=3,
        vote_window=5,
    )

    emp_emb = make_random_embedding(seed=401)
    recog_mgr.register_employee("EMP-VOTE-01", emp_emb)

    class MockEmbedder:
        def is_face_reliable(self, face_crop, face_conf, landmarks):
            return True, "reliable"
        def extract_embedding(self, face_crop, landmarks):
            return emp_emb

    recog_mgr.embedder = MockEmbedder()
    dummy_crop = np.zeros((100, 100, 3), dtype=np.uint8)

    # Frame 1: tentative match -> returns None (pending confirmation)
    f1 = recog_mgr.evaluate_track_face(tracker_id="track_voting", face_crop=dummy_crop, face_conf=0.95)
    assert f1 is None
    assert recog_mgr.is_track_employee("track_voting") is False

    # Frame 2: tentative match -> returns None (still only 2 frames)
    f2 = recog_mgr.evaluate_track_face(tracker_id="track_voting", face_crop=dummy_crop, face_conf=0.95)
    assert f2 is None
    assert recog_mgr.is_track_employee("track_voting") is False

    # Frame 3: 3rd consecutive confirmation -> verified and confirmed!
    f3 = recog_mgr.evaluate_track_face(tracker_id="track_voting", face_crop=dummy_crop, face_conf=0.95)
    assert f3 is not None
    assert f3[0] == "EMP-VOTE-01"
    assert recog_mgr.is_track_employee("track_voting") is True
    assert recog_mgr.get_employee_id("track_voting") == "EMP-VOTE-01"


def test_pgvector_multi_angle_gallery_matching(db_session):
    """Point 2: Verifies pgvector multi-angle gallery matches alternate face angles at maximum score."""
    from app.repositories.employee_repo import EmployeeRepository
    from app.vision.vector_store import PgVectorStoreManager
    repo = EmployeeRepository(db_session)
    store = PgVectorStoreManager(db=db_session, similarity_threshold=0.55)

    front_angle = make_random_embedding(seed=501)
    left_angle = make_random_embedding(seed=502)
    right_angle = make_random_embedding(seed=503)

    emp = repo.create(
        employee_id="EMP-GALLERY-01",
        name="Karan Malhotra",
        department="Sales",
        embedding=front_angle,
        gallery_embeddings=[front_angle, left_angle, right_angle],
    )
    assert emp.faces is not None
    assert len(emp.faces) == 3

    # Probe 1: probe matching left_angle
    best_id, score = store.find_best_employee_match(left_angle, db=db_session)
    assert best_id == "EMP-GALLERY-01"
    assert score >= 0.99

    # Probe 2: probe matching right_angle
    best_id_r, score_r = store.find_best_employee_match(right_angle, db=db_session)
    assert best_id_r == "EMP-GALLERY-01"
    assert score_r >= 0.99


def test_check_in_after_auto_mark_absent(db_session, client):
    """Verifies that an employee pre-marked ABSENT (first_check_in=None) correctly updates to PRESENT on check-in punch."""
    from app.repositories.employee_repo import EmployeeRepository
    from app.repositories.employee_attendance_repo import EmployeeAttendanceRepository
    from datetime import date, datetime, time, timezone

    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)

    emp = emp_repo.create(
        employee_id="EMP-PREABSENT-01",
        name="Aarav Sharma",
        department="Floor",
        shift_start_time=time(9, 0),
        late_grace_minutes=30,
    )

    # 1. Simulate auto-marking absences (e.g. daily report generation before arrival)
    today = date.today()
    absent_count = att_repo.mark_absences(today)
    assert absent_count >= 1

    daily_records = att_repo.get_employee_history(emp.id, start_date=today, end_date=today)
    assert len(daily_records) == 1
    daily_before = daily_records[0]
    assert daily_before.status == "ABSENT"
    assert daily_before.first_check_in is None

    # 2. Employee arrives and is recognized by camera at 09:15 (within grace period)
    punch_time = datetime.combine(today, datetime.strptime("09:15:00", "%H:%M:%S").time()).replace(tzinfo=timezone.utc)
    log, daily_after = att_repo.record_attendance_event(
        employee=emp,
        timestamp=punch_time,
        confidence=0.98,
    )

    # 3. Employee must now be marked PRESENT with valid first_check_in
    assert daily_after.status == "PRESENT"
    assert daily_after.first_check_in is not None
    assert daily_after.is_late is False


def test_add_more_photos_after_registration_api(client):
    import cv2
    # 1. Register employee
    res_create = client.post("/api/v1/employees", json={
        "employee_id": "EMP-ADDPHOTO-01",
        "name": "Pooja Hegde",
        "department": "Sales",
    })
    assert res_create.status_code == 201

    # 2. Upload initial batch of 2 photos
    img1 = np.full((100, 100, 3), 100, dtype=np.uint8)
    img2 = np.full((100, 100, 3), 120, dtype=np.uint8)
    _, buf1 = cv2.imencode(".jpg", img1)
    _, buf2 = cv2.imencode(".jpg", img2)

    files_initial = [
        ("files", ("photo1.jpg", buf1.tobytes(), "image/jpeg")),
        ("files", ("photo2.jpg", buf2.tobytes(), "image/jpeg")),
    ]
    res_init = client.post("/api/v1/employees/EMP-ADDPHOTO-01/face/upload", files=files_initial)
    assert res_init.status_code == 200
    data_init = res_init.json()
    assert data_init["has_face_registered"] is True
    assert data_init["face_photos_count"] == 2
    initial_avatar = data_init["photo_url"]
    assert initial_avatar is not None

    # 3. Add 2 more photos via POST /api/v1/employees/{employee_id}/photos
    img3 = np.full((100, 100, 3), 150, dtype=np.uint8)
    img4 = np.full((100, 100, 3), 180, dtype=np.uint8)
    _, buf3 = cv2.imencode(".jpg", img3)
    _, buf4 = cv2.imencode(".jpg", img4)

    files_more = [
        ("files", ("photo3.jpg", buf3.tobytes(), "image/jpeg")),
        ("files", ("photo4.jpg", buf4.tobytes(), "image/jpeg")),
    ]
    res_more = client.post("/api/v1/employees/EMP-ADDPHOTO-01/photos", files=files_more)
    assert res_more.status_code == 200
    data_more = res_more.json()
    assert data_more["has_face_registered"] is True
    # Gallery now contains total of 4 photos!
    assert data_more["face_photos_count"] == 4
    # Existing avatar preserved by default
    assert data_more["photo_url"] == initial_avatar

    # 4. Verify employee list returns updated face_photos_count
    res_list = client.get("/api/v1/employees")
    assert res_list.status_code == 200
    matched = [e for e in res_list.json() if e["employee_id"] == "EMP-ADDPHOTO-01"]
    assert len(matched) == 1
    assert matched[0]["face_photos_count"] == 4





def test_day_segments_pair_checkins_and_checkouts(db_session):
    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)
    emp = emp_repo.create(employee_id="EMP-SEG1", name="Seg Tester", department="Sales")
    utc = datetime.timezone.utc
    day = datetime.date(2026, 10, 29)

    def punch(h, m, kind):
        att_repo.record_attendance_event(
            employee_id="EMP-SEG1",
            event_time=datetime.datetime(2026, 10, 29, h, m, tzinfo=utc),
            event_type=kind,
            debounce_seconds=0,
        )

    punch(10, 8, "CHECK_IN")
    punch(10, 51, "CHECK_OUT")
    punch(11, 14, "CHECK_IN")  # re-entry after a real exit -> new segment
    punch(12, 0, "CHECK_IN")   # already inside: only a sighting, no new segment / MISSING exit
    punch(13, 37, "CHECK_OUT")
    punch(17, 0, "CHECK_IN")   # still inside

    segs = att_repo.get_day_segments(emp.id, day)
    assert [(s["check_in"].hour, s["check_out"].hour if s["check_out"] else None) for s in segs] == [
        (10, 10), (11, 13), (17, None),
    ]


def test_sightings_never_create_entry_or_missing_exit(db_session):
    """Attendance starts only at the entry-line crossing; later sightings are PRESENCE."""
    from app.db.models.employee_attendance import EmployeeAttendanceLog

    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)
    emp = emp_repo.create(employee_id="EMP-SIGHT", name="Sight Tester", department="Sales")
    utc = datetime.timezone.utc
    day = datetime.date(2026, 10, 30)

    def punch(h, m, kind):
        return att_repo.record_attendance_event(
            employee_id="EMP-SIGHT",
            event_time=datetime.datetime(2026, 10, 30, h, m, tzinfo=utc),
            event_type=kind,
            debounce_seconds=0,
        )

    # Seen on an interior camera before crossing the entry line: flagged for review, no check-in.
    log, daily = punch(3, 50, "PRESENCE")
    assert log is not None and daily.status == "ENTRY_NOT_CAPTURED" and daily.first_check_in is None
    assert att_repo.get_day_segments(emp.id, day) == []

    # Entry-line crossing -> the one check-in (clears the review flag automatically).
    _, daily = punch(4, 0, "CHECK_IN")
    assert daily.first_check_in is not None and daily.status in ("PRESENT", "LATE")

    # Repeated sightings / repeat CHECK_INs all day: no new segment, no MISSING exit.
    for h in (5, 6, 7):
        log, _ = punch(h, 0, "CHECK_IN")
        assert log.event_type == "PRESENCE"
        punch(h, 30, "PRESENCE")
    segs = att_repo.get_day_segments(emp.id, day)
    assert len(segs) == 1 and segs[0]["check_out"] is None

    # Exit, then the exit camera keeps seeing them: only the first CHECK_OUT counts.
    punch(12, 0, "CHECK_OUT")
    log, daily = punch(12, 10, "CHECK_OUT")
    assert log.event_type == "PRESENCE"
    segs = att_repo.get_day_segments(emp.id, day)
    assert len(segs) == 1 and segs[0]["check_out"].hour == 12 and segs[0]["check_out"].minute == 0
    assert daily.last_check_out.minute == 0

    kinds = [
        lg.event_type
        for lg in db_session.query(EmployeeAttendanceLog)
        .filter(EmployeeAttendanceLog.employee_id == emp.id)
        .order_by(EmployeeAttendanceLog.timestamp)
    ]
    assert kinds.count("CHECK_IN") == 1 and kinds.count("CHECK_OUT") == 1


def test_daily_report_live_work_hours_when_on_duty(db_session):
    from app.services.employee_service import EmployeeService

    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)
    emp_repo.create(employee_id="EMP-LIVE-01", name="Live Tester", department="Sales")

    now_utc = datetime.datetime.now(datetime.timezone.utc)
    check_in_time = now_utc - datetime.timedelta(minutes=3)
    # Record a check-in 3 minutes ago; DB total_work_hours starts at 0.0
    att_repo.record_attendance_event(
        employee_id="EMP-LIVE-01",
        event_time=check_in_time,
        event_type="CHECK_IN",
        debounce_seconds=0,
    )

    service = EmployeeService(db_session)
    report = service.get_daily_report(report_date=datetime.datetime.now().date(), auto_mark_absent=False)
    item = next(i for i in report.records if i.employee_id == "EMP-LIVE-01")
    # 3 minutes = 0.05 hours
    assert item.total_work_hours >= 0.05


def test_manual_attendance_override_api(client):
    client.post("/api/v1/employees", json={
        "employee_id": "EMP-OVR-01",
        "name": "Override Tester",
        "department": "Sales",
    })

    # 1. Punch check-in first
    res_punch = client.post("/api/v1/attendance/punch", json={
        "employee_id": "EMP-OVR-01",
        "event_type": "CHECK_IN",
        "confidence": 0.96,
    })
    assert res_punch.status_code == 200

    # 2. Override to ABSENT -> clears check-in, check-out, work hours, and segments
    today_str = datetime.datetime.now().date().isoformat()
    res_absent = client.post("/api/v1/attendance/override", json={
        "employee_id": "EMP-OVR-01",
        "date": today_str,
        "status": "ABSENT",
    })
    assert res_absent.status_code == 200
    data_absent = res_absent.json()
    assert data_absent["status"] == "ABSENT"
    assert data_absent["first_check_in"] is None
    assert data_absent["last_check_out"] is None
    assert data_absent["total_work_hours"] == 0.0
    assert data_absent["segments"] == []

    # 3. Verify daily report persists the override
    res_daily = client.get(f"/api/v1/attendance/daily?attendance_date={today_str}")
    assert res_daily.status_code == 200
    matched = [r for r in res_daily.json()["records"] if r["employee_id"] == "EMP-OVR-01"]
    assert len(matched) == 1
    assert matched[0]["status"] == "ABSENT"
    assert matched[0]["first_check_in"] is None
    assert matched[0]["segments"] == []

    # 3b. Subsequent camera check-in after ABSENT override should start fresh (no old segments)
    res_punch2 = client.post("/api/v1/attendance/punch", json={
        "employee_id": "EMP-OVR-01",
        "event_type": "CHECK_IN",
        "confidence": 0.96,
    })
    assert res_punch2.status_code == 200
    res_daily_after = client.get(f"/api/v1/attendance/daily?attendance_date={today_str}")
    assert res_daily_after.status_code == 200
    matched_after = [r for r in res_daily_after.json()["records"] if r["employee_id"] == "EMP-OVR-01"]
    assert len(matched_after) == 1
    assert len(matched_after[0]["segments"]) == 1

    # 4. Override to PRESENT with explicit check-in and check-out
    res_present = client.post("/api/v1/attendance/override", json={
        "employee_id": "EMP-OVR-01",
        "date": today_str,
        "status": "PRESENT",
        "first_check_in": f"{today_str}T09:00:00+00:00",
        "last_check_out": f"{today_str}T17:30:00+00:00",
    })
    assert res_present.status_code == 200
    data_present = res_present.json()
    assert data_present["status"] == "PRESENT"
    assert data_present["total_work_hours"] == 8.5


def test_repeated_checkin_punch_while_on_duty_does_not_create_missing_segment(client):
    client.post("/api/v1/employees", json={
        "employee_id": "EMP-DUP-01",
        "name": "Duplicate Checkin Tester",
        "department": "Sales",
    })

    today = datetime.datetime.now(datetime.timezone.utc).date()
    t1 = datetime.datetime.combine(today, datetime.time(9, 0), tzinfo=datetime.timezone.utc)
    t2 = datetime.datetime.combine(today, datetime.time(9, 10), tzinfo=datetime.timezone.utc)

    res1 = client.post("/api/v1/attendance/punch", json={
        "employee_id": "EMP-DUP-01",
        "event_type": "CHECK_IN",
        "timestamp": t1.isoformat(),
        "confidence": 0.96,
    })
    assert res1.status_code == 200

    # Second CHECK_IN 10 minutes later with no CHECK_OUT in between
    res2 = client.post("/api/v1/attendance/punch", json={
        "employee_id": "EMP-DUP-01",
        "event_type": "CHECK_IN",
        "timestamp": t2.isoformat(),
        "confidence": 0.96,
    })
    assert res2.status_code == 200

    res_daily = client.get(f"/api/v1/attendance/daily?attendance_date={today.isoformat()}")
    assert res_daily.status_code == 200
    matched = [r for r in res_daily.json()["records"] if r["employee_id"] == "EMP-DUP-01"]
    assert len(matched) == 1
    assert len(matched[0]["segments"]) == 1
    assert matched[0]["segments"][0]["check_out"] is None


def test_exit_camera_checkout_not_suppressed_by_recent_checkin(db_session):
    """Exit camera CHECK_OUT within debounce window of CHECK_IN must still be logged."""
    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)

    emp = emp_repo.create(
        employee_id="EMP-EXIT-01",
        name="Rohan Verma",
        department="Sales",
    )

    t_in = datetime.datetime(2026, 10, 29, 4, 0, 0, tzinfo=datetime.timezone.utc)
    t_out = t_in + datetime.timedelta(seconds=45)

    log_in, daily_in = att_repo.record_attendance_event(
        employee_id="EMP-EXIT-01",
        event_time=t_in,
        event_type="CHECK_IN",
        debounce_seconds=180,
    )
    assert log_in is not None
    assert daily_in.first_check_in is not None

    log_out, daily_out = att_repo.record_attendance_event(
        employee_id="EMP-EXIT-01",
        event_time=t_out,
        event_type="CHECK_OUT",
        debounce_seconds=180,
    )
    assert log_out is not None
    assert log_out.event_type == "CHECK_OUT"
    assert daily_out.last_check_out is not None
    logs = att_repo.get_employee_logs(emp.id)
    assert [l.event_type for l in logs] == ["CHECK_OUT", "CHECK_IN"]


def test_exit_camera_checkout_without_prior_checkin(db_session):
    """Exit camera CHECK_OUT without a prior CHECK_IN today sets last_check_out without faking first_check_in."""
    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)

    emp_repo.create(
        employee_id="EMP-EXIT-02",
        name="Neha Kapoor",
        department="Accounts",
    )

    t_out = datetime.datetime(2026, 10, 29, 13, 0, 0, tzinfo=datetime.timezone.utc)
    log_out, daily_out = att_repo.record_attendance_event(
        employee_id="EMP-EXIT-02",
        event_time=t_out,
        event_type="CHECK_OUT",
        debounce_seconds=180,
    )
    assert log_out is not None
    assert log_out.event_type == "CHECK_OUT"
    assert daily_out.first_check_in is None
    assert daily_out.last_check_out is not None


def test_resolve_is_exit_camera(tmp_path, monkeypatch):
    """_resolve_is_exit_camera detects exit cameras from entry_line_config or camera_config.json."""
    import json
    import uuid
    from app.workers.video_worker import _resolve_is_exit_camera

    cam_id = uuid.uuid4()
    assert _resolve_is_exit_camera(cam_id, {"is_exit": True}) is True

    cfg = {
        "cameras": {
            "501": {
                "name": "Exit Gate",
                "camera_id": str(cam_id),
                "source": "0",
                "is_exit": True,
            }
        }
    }
    monkeypatch.chdir(tmp_path)
    (tmp_path / "camera_config.json").write_text(json.dumps(cfg), encoding="utf-8")
    assert _resolve_is_exit_camera(cam_id, None) is True
    assert _resolve_is_exit_camera(uuid.uuid4(), None) is False


def test_attendance_punch_saves_checkin_and_checkout_images(db_session, client, tmp_path, monkeypatch):
    """CHECK_IN and CHECK_OUT punches with snapshot_base64 persist images and return URLs in daily report."""
    import base64
    import numpy as np
    import cv2

    monkeypatch.chdir(tmp_path)

    emp_repo = EmployeeRepository(db_session)
    emp_repo.create(
        employee_id="EMP-SNAP-01",
        name="Snapshot Tester",
        department="Sales",
    )

    img = np.zeros((40, 40, 3), dtype=np.uint8)
    ok, buf = cv2.imencode(".jpg", img)
    assert ok
    b64_img = base64.b64encode(buf.tobytes()).decode("ascii")

    res_in = client.post(
        "/api/v1/attendance/punch",
        json={
            "employee_id": "EMP-SNAP-01",
            "event_type": "CHECK_IN",
            "confidence": 0.94,
            "snapshot_base64": b64_img,
        },
    )
    assert res_in.status_code == 200
    data_in = res_in.json()
    assert data_in["check_in_image_url"] is not None
    assert data_in["check_in_image_url"].startswith("/static/uploads/employee_attendance/")
    assert (tmp_path / data_in["check_in_image_url"].lstrip("/")).exists()

    res_out = client.post(
        "/api/v1/attendance/punch",
        json={
            "employee_id": "EMP-SNAP-01",
            "event_type": "CHECK_OUT",
            "confidence": 0.95,
            "snapshot_base64": b64_img,
        },
    )
    assert res_out.status_code == 200
    data_out = res_out.json()
    assert data_out["check_out_image_url"] is not None
    assert data_out["check_out_image_url"].startswith("/static/uploads/employee_attendance/")
    assert (tmp_path / data_out["check_out_image_url"].lstrip("/")).exists()

    rep = client.get("/api/v1/attendance/daily")
    assert rep.status_code == 200
    rec = next(r for r in rep.json()["records"] if r["employee_id"] == "EMP-SNAP-01")
    assert rec["check_in_image_url"] == data_in["check_in_image_url"]
    assert rec["check_out_image_url"] == data_out["check_out_image_url"]
    assert len(rec["segments"]) == 1
    assert rec["segments"][0]["check_in_image_url"] == data_in["check_in_image_url"]
    assert rec["segments"][0]["check_out_image_url"] == data_out["check_out_image_url"]


def test_staff_snapshot_uses_body_box_that_contains_the_face():
    """A wide desk-person box that greedily claimed a neighbour's face must not be used for the photo."""
    import numpy as np
    from local_detector import resolve_staff_body_box, crop_person_box

    frame_shape = (720, 1280, 3)
    desk_person = (300.0, 150.0, 900.0, 600.0)   # wide seated box (wrongly associated)
    employee = (250.0, 380.0, 520.0, 720.0)      # employee's own body box
    face = (330.0, 420.0, 420.0, 520.0)          # employee's face, at the desk box's lower-left corner

    chosen = resolve_staff_body_box(face, desk_person, [desk_person, employee], frame_shape)
    assert chosen == employee

    # Preferred box is kept when the face really sits in it.
    assert resolve_staff_body_box(face, employee, [desk_person, employee], frame_shape) == employee

    # No tracked body fits: synthesize a region around the face that contains it fully.
    synth = resolve_staff_body_box(face, None, [desk_person], frame_shape)
    assert synth[0] <= face[0] and synth[2] >= face[2] and synth[1] <= face[1] and synth[3] > face[3]

    # Crop keeps the box's natural aspect (no letterbox canvas).
    frame = np.full(frame_shape, 128, dtype=np.uint8)
    crop = crop_person_box(frame, employee)
    box_ar = (employee[3] - employee[1]) / (employee[2] - employee[0])
    assert abs(crop.shape[0] / crop.shape[1] - box_ar) < 0.15


# ---------------------------------------------------------------------------
# Entry not captured: seen inside without an entry-line crossing -> owner review
# ---------------------------------------------------------------------------

def _sighting_setup(db_session, emp_code):
    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)
    emp = emp_repo.create(employee_id=emp_code, name=f"{emp_code} Tester", department="Sales")
    return emp, att_repo


def test_sighting_without_entry_is_flagged_not_absent(db_session, client):
    emp, att_repo = _sighting_setup(db_session, "EMP-ENC-1")
    today = datetime.datetime.now().date()
    seen_at = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=20)

    # Report runs first (auto-marks ABSENT), then the interior camera sees the employee.
    client.get("/api/v1/attendance/daily")
    att_repo.record_attendance_event(
        employee_id="EMP-ENC-1", event_type="PRESENCE", event_time=seen_at,
        snapshot_url="/static/uploads/employee_attendance/seen.jpg",
    )
    # Later sightings keep the first time/photo.
    att_repo.record_attendance_event(
        employee_id="EMP-ENC-1", event_type="PRESENCE", event_time=seen_at + datetime.timedelta(minutes=10),
        snapshot_url="/static/uploads/employee_attendance/later.jpg",
    )
    assert att_repo.wants_first_seen_snapshot("EMP-ENC-1") is False

    rep = client.get("/api/v1/attendance/daily").json()
    rec = next(r for r in rep["records"] if r["employee_id"] == "EMP-ENC-1")
    assert rec["status"] == "ENTRY_NOT_CAPTURED"
    assert rec["first_check_in"] is None
    assert rec["first_seen_image_url"] == "/static/uploads/employee_attendance/seen.jpg"
    assert datetime.datetime.fromisoformat(rec["first_seen_at"]).replace(tzinfo=None) == seen_at.replace(tzinfo=None)
    assert rep["entry_not_captured_count"] >= 1
    assert rec["date"] == today.isoformat()


def test_confirm_entry_records_check_in_at_first_sighting(db_session, client):
    emp, att_repo = _sighting_setup(db_session, "EMP-ENC-2")
    seen_at = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=30)
    att_repo.record_attendance_event(
        employee_id="EMP-ENC-2", event_type="PRESENCE", event_time=seen_at,
        snapshot_url="/static/uploads/employee_attendance/seen2.jpg",
    )

    res = client.post("/api/v1/attendance/review-entry", json={"employee_id": "EMP-ENC-2", "action": "CONFIRM"})
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["status"] in ("PRESENT", "LATE")
    assert data["entry_review"] == "CONFIRMED"
    assert data["check_in_image_url"] == "/static/uploads/employee_attendance/seen2.jpg"
    assert datetime.datetime.fromisoformat(data["first_check_in"]).replace(tzinfo=None) == seen_at.replace(tzinfo=None)
    assert len(data["segments"]) == 1 and data["segments"][0]["check_out"] is None

    # A second review is a conflict (nothing awaiting review any more).
    again = client.post("/api/v1/attendance/review-entry", json={"employee_id": "EMP-ENC-2", "action": "CONFIRM"})
    assert again.status_code == 409


def test_reject_entry_marks_absent_and_stops_reflagging(db_session, client):
    emp, att_repo = _sighting_setup(db_session, "EMP-ENC-3")
    now = datetime.datetime.now(datetime.timezone.utc)
    att_repo.record_attendance_event(
        employee_id="EMP-ENC-3", event_type="PRESENCE", event_time=now - datetime.timedelta(minutes=40),
    )

    res = client.post("/api/v1/attendance/review-entry", json={"employee_id": "EMP-ENC-3", "action": "REJECT"})
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "ABSENT"

    # More sightings (e.g. a face false-match) don't bring the flag back...
    _, daily = att_repo.record_attendance_event(
        employee_id="EMP-ENC-3", event_type="PRESENCE", event_time=now - datetime.timedelta(minutes=5),
    )
    assert daily.status == "ABSENT"
    assert att_repo.wants_first_seen_snapshot("EMP-ENC-3") is False

    # ...but a real entry-line crossing still checks them in.
    _, daily = att_repo.record_attendance_event(
        employee_id="EMP-ENC-3", event_type="CHECK_IN", event_time=now,
    )
    assert daily.status in ("PRESENT", "LATE") and daily.first_check_in is not None


def test_review_entry_rejects_bad_action(db_session, client):
    emp, att_repo = _sighting_setup(db_session, "EMP-ENC-4")
    att_repo.record_attendance_event(employee_id="EMP-ENC-4", event_type="PRESENCE")
    res = client.post("/api/v1/attendance/review-entry", json={"employee_id": "EMP-ENC-4", "action": "MAYBE"})
    assert res.status_code == 400


def test_confirm_entry_with_owner_entered_time(db_session, client):
    emp, att_repo = _sighting_setup(db_session, "EMP-ENC-5")
    seen_at = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0) - datetime.timedelta(minutes=30)
    att_repo.record_attendance_event(employee_id="EMP-ENC-5", event_type="PRESENCE", event_time=seen_at)

    # Later than the first sighting -> rejected, still awaiting review.
    later = (seen_at + datetime.timedelta(minutes=5)).isoformat()
    res = client.post("/api/v1/attendance/review-entry",
                      json={"employee_id": "EMP-ENC-5", "action": "CONFIRM", "check_in_time": later})
    assert res.status_code == 400

    # Earlier real entry time -> used as the check-in.
    real_entry = seen_at - datetime.timedelta(minutes=12)
    res = client.post("/api/v1/attendance/review-entry",
                      json={"employee_id": "EMP-ENC-5", "action": "CONFIRM", "check_in_time": real_entry.isoformat()})
    assert res.status_code == 200, res.text
    data = res.json()
    assert datetime.datetime.fromisoformat(data["first_check_in"]).replace(tzinfo=None) == real_entry.replace(tzinfo=None)
    assert data["entry_review"] == "CONFIRMED"


def test_manual_absent_override_is_a_fresh_start_for_sightings(db_session, client):
    """Edit-form Absent clears the day; a later sighting must flag it again (unlike Reject)."""
    emp, att_repo = _sighting_setup(db_session, "EMP-ENC-6")
    now = datetime.datetime.now(datetime.timezone.utc)
    att_repo.record_attendance_event(employee_id="EMP-ENC-6", event_type="PRESENCE",
                                     event_time=now - datetime.timedelta(minutes=10))

    res = client.post("/api/v1/attendance/override", json={"employee_id": "EMP-ENC-6", "status": "ABSENT"})
    assert res.status_code == 200 and res.json()["status"] == "ABSENT"

    _, daily = att_repo.record_attendance_event(employee_id="EMP-ENC-6", event_type="PRESENCE", event_time=now)
    assert daily.status == "ENTRY_NOT_CAPTURED"
    assert daily.entry_review is None


def _jpg_b64(shade: int) -> str:
    import base64
    import cv2

    img = np.full((40, 40, 3), shade, dtype=np.uint8)
    ok, buf = cv2.imencode(".jpg", img)
    assert ok
    return base64.b64encode(buf.tobytes()).decode("ascii")


def test_manual_checkout_has_no_photo(db_session, client, tmp_path, monkeypatch):
    """Dashboard Check Out (no photo) records no checkout photo, not an earlier sighting's;
    replaced sighting photos are deleted, the check-in photo is kept."""
    monkeypatch.chdir(tmp_path)
    EmployeeRepository(db_session).create(employee_id="EMP-LS-01", name="Last Seen", department="Sales")
    base = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=60)

    def punch(minutes, event_type, shade=None):
        body = {
            "employee_id": "EMP-LS-01",
            "event_type": event_type,
            "timestamp": (base + datetime.timedelta(minutes=minutes)).isoformat(),
        }
        if shade is not None:
            body["snapshot_base64"] = _jpg_b64(shade)
        res = client.post("/api/v1/attendance/punch", json=body)
        assert res.status_code == 200, res.text
        return res.json()

    check_in_url = punch(0, "CHECK_IN", 10)["check_in_image_url"]
    assert check_in_url

    punch(10, "PRESENCE", 80)
    first_seen_file = db_session.query(EmployeeDailyAttendance).one().last_seen_image_url
    assert first_seen_file and first_seen_file != check_in_url
    punch(20, "PRESENCE", 160)
    daily = db_session.query(EmployeeDailyAttendance).one()
    db_session.refresh(daily)
    latest = daily.last_seen_image_url
    assert latest and latest != first_seen_file
    assert not (tmp_path / first_seen_file.lstrip("/")).exists()  # replaced photo removed
    assert (tmp_path / check_in_url.lstrip("/")).exists()  # check-in photo kept

    out = punch(30, "CHECK_OUT")  # manual: no photo
    assert out["check_out_image_url"] is None

    rec = next(r for r in client.get("/api/v1/attendance/daily").json()["records"] if r["employee_id"] == "EMP-LS-01")
    assert rec["last_check_out"] is not None
    assert rec["check_out_image_url"] is None
    assert rec["segments"][0]["check_out_image_url"] is None
    assert rec["check_in_image_url"] == check_in_url

    # Sightings after checkout don't keep photos (not checked in anymore).
    assert EmployeeAttendanceRepository(db_session).wants_presence_snapshot("EMP-LS-01") is False


def test_reentry_manual_checkout_does_not_reuse_previous_visit_photo(db_session, client, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    EmployeeRepository(db_session).create(employee_id="EMP-LS-02", name="Re Entry", department="Sales")
    base = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=90)

    def punch(minutes, event_type, shade=None):
        body = {
            "employee_id": "EMP-LS-02",
            "event_type": event_type,
            "timestamp": (base + datetime.timedelta(minutes=minutes)).isoformat(),
        }
        if shade is not None:
            body["snapshot_base64"] = _jpg_b64(shade)
        return client.post("/api/v1/attendance/punch", json=body).json()

    punch(0, "CHECK_IN", 10)
    punch(10, "PRESENCE", 80)
    first_out = punch(20, "CHECK_OUT", 120)["check_out_image_url"]  # camera exit, with a photo
    assert first_out

    punch(40, "CHECK_IN", 200)  # back in, with its own photo
    second_out = punch(50, "CHECK_OUT")  # manual: no photo
    assert second_out["check_out_image_url"] is None  # not the first visit's exit photo
    rec = next(
        r for r in client.get("/api/v1/attendance/daily").json()["records"] if r["employee_id"] == "EMP-LS-02"
    )
    assert [s["check_out_image_url"] for s in rec["segments"]] == [first_out, None]
    assert rec["check_out_image_url"] is None


def test_exit_camera_never_checks_in(db_session, tmp_path, monkeypatch):
    """A CHECK_IN punch from a camera marked is_exit is only a sighting; its CHECK_OUT still works."""
    import json

    monkeypatch.chdir(tmp_path)
    exit_cam = uuid.uuid4()
    entry_cam = uuid.uuid4()
    (tmp_path / "camera_config.json").write_text(json.dumps({"cameras": {
        "101": {"camera_id": str(entry_cam), "is_exit": False},
        "301": {"camera_id": str(exit_cam), "is_exit": True},
    }}))
    EmployeeRepository(db_session).create(employee_id="EMP-EXIT-1", name="Exit Cam", department="Sales")
    att_repo = EmployeeAttendanceRepository(db_session)
    base = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=60)

    log, daily = att_repo.record_attendance_event(
        employee_id="EMP-EXIT-1", camera_id=exit_cam, event_type="CHECK_IN", event_time=base,
    )
    assert log.event_type == "PRESENCE"
    assert daily is None or daily.first_check_in is None

    # The entrance camera still checks in, and the exit camera still checks out.
    _, daily = att_repo.record_attendance_event(
        employee_id="EMP-EXIT-1", camera_id=entry_cam, event_type="CHECK_IN",
        event_time=base + datetime.timedelta(minutes=5),
    )
    assert daily.first_check_in is not None
    log, daily = att_repo.record_attendance_event(
        employee_id="EMP-EXIT-1", camera_id=exit_cam, event_type="CHECK_OUT",
        event_time=base + datetime.timedelta(minutes=30),
    )
    assert log.event_type == "CHECK_OUT" and daily.last_check_out is not None

    # Seen on the exit camera again: no new check-in segment.
    log, _ = att_repo.record_attendance_event(
        employee_id="EMP-EXIT-1", camera_id=exit_cam, event_type="CHECK_IN",
        event_time=base + datetime.timedelta(minutes=40),
    )
    assert log.event_type == "PRESENCE"
    emp = db_session.query(Employee).filter(Employee.employee_id == "EMP-EXIT-1").one()
    assert len(att_repo.get_day_segments(emp.id, (base.astimezone(datetime.timezone(datetime.timedelta(hours=5, minutes=30)))).date())) == 1



def test_showroom_hours_drive_lateness(db_session, tmp_path, monkeypatch):
    """Lateness is measured from the showroom opening time (Settings), not a per-employee shift."""
    from app.core import showroom_hours

    monkeypatch.setattr(showroom_hours, "SHOWROOM_HOURS_PATH", str(tmp_path / "showroom_hours.json"))
    emp_repo = EmployeeRepository(db_session)
    att_repo = EmployeeAttendanceRepository(db_session)
    day = datetime.date(2026, 12, 3)

    # The employee's own stored shift start (08:00) must be ignored.
    emp_repo.create(employee_id="EMP-3001", name="Kunal", department="Sales",
                    shift_start_time=datetime.time(8, 0), late_grace_minutes=0)
    showroom_hours.save_showroom_hours(datetime.time(9, 30), datetime.time(20, 30))

    check_in = datetime.datetime(2026, 12, 3, 5, 28, tzinfo=datetime.timezone.utc)  # 10:58 IST
    _, daily = att_repo.record_attendance_event(employee_id="EMP-3001", event_time=check_in,
                                                event_type="CHECK_IN", debounce_seconds=60)
    assert daily.status == "LATE" and daily.late_minutes == 88  # vs 09:30

    # Owner moves opening to 10:30 -> today's check-in is re-evaluated to 28 min late.
    showroom_hours.save_showroom_hours(datetime.time(10, 30), datetime.time(20, 30))
    assert att_repo.recompute_lateness(day) == 1
    daily = att_repo._get_daily(daily.employee_id, day)
    assert daily.status == "LATE" and daily.late_minutes == 28

    # Opening after the check-in clears lateness.
    showroom_hours.save_showroom_hours(datetime.time(11, 0), datetime.time(20, 30))
    att_repo.recompute_lateness(day)
    daily = att_repo._get_daily(daily.employee_id, day)
    assert daily.status == "PRESENT" and daily.is_late is False and daily.late_minutes == 0


def test_position_only_staff_label_is_not_face_verified():
    """A spatial-anchor (position) label marks a track as staff but is never face-verified, so it can't
    punch attendance; a face match verifies it, and a clear non-matching face counts as a rejection."""
    vector_mgr = PgVectorStoreManager(similarity_threshold=0.55)
    recog_mgr = EmployeeRecognitionManager(vector_store=vector_mgr, similarity_threshold=0.55)
    emp_emb = make_random_embedding(seed=501)
    recog_mgr.register_employee("EMP-PV", emp_emb)

    class MockEmbedder:
        def __init__(self, emb):
            self.emb = emb
        def is_face_reliable(self, face_crop, face_conf, landmarks):
            return True, "reliable"
        def extract_embedding(self, face_crop, landmarks):
            return self.emb

    crop = np.zeros((100, 100, 3), dtype=np.uint8)

    # Position guess: staff label, not verified.
    recog_mgr.assign_track("t1", "EMP-PV", face_verified=False)
    assert recog_mgr.is_track_employee("t1") and not recog_mgr.is_track_face_verified("t1")

    # A stranger's face on that track is evaluated (not short-circuited by the cached label).
    recog_mgr.embedder = MockEmbedder(make_random_embedding(seed=999))
    assert recog_mgr.evaluate_track_face("t1", crop, 0.95) is None
    assert recog_mgr.evaluate_track_face("t1", crop, 0.95) is None
    assert recog_mgr.face_rejected("t1")
    assert not recog_mgr.is_track_face_verified("t1")

    # The real employee's face on another track: verified, and the guessed track loses the label.
    recog_mgr.embedder = MockEmbedder(emp_emb)
    assert recog_mgr.evaluate_track_face("t2", crop, 0.95)[0] == "EMP-PV"
    assert recog_mgr.is_track_face_verified("t2")
    assert not recog_mgr.is_track_employee("t1")

    # A later position guess on t2 drops its verification; losing the track clears everything.
    recog_mgr.assign_track("t2", "EMP-PV", face_verified=False)
    assert not recog_mgr.is_track_face_verified("t2")
    recog_mgr.assign_track("t2", "EMP-PV", face_verified=True)
    recog_mgr.on_track_lost("t2")
    assert not recog_mgr.is_track_employee("t2") and not recog_mgr.is_track_face_verified("t2")


def test_owner_clearing_camera_checkout_removes_its_photo_and_allows_check_out(db_session, client, tmp_path, monkeypatch):
    """Clearing a (wrong) camera check-out from the dashboard must drop that CHECK_OUT log and its photo,
    so the row shows On Duty with no photo and a later Check Out press is recorded (not ignored)."""
    monkeypatch.chdir(tmp_path)
    EmployeeRepository(db_session).create(employee_id="EMP-CLR-01", name="Clear Out", department="Sales")
    base = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=60)

    def punch(minutes, event_type, shade=None):
        body = {
            "employee_id": "EMP-CLR-01",
            "event_type": event_type,
            "timestamp": (base + datetime.timedelta(minutes=minutes)).isoformat(),
        }
        if shade is not None:
            body["snapshot_base64"] = _jpg_b64(shade)
        res = client.post("/api/v1/attendance/punch", json=body)
        assert res.status_code == 200, res.text
        return res.json()

    def record():
        return next(
            r for r in client.get("/api/v1/attendance/daily").json()["records"] if r["employee_id"] == "EMP-CLR-01"
        )

    punch(0, "CHECK_IN", 10)
    wrong_out = punch(5, "CHECK_OUT", 200)["check_out_image_url"]  # someone else's photo
    assert wrong_out and (tmp_path / wrong_out.lstrip("/")).exists()

    rec = record()
    res = client.post("/api/v1/attendance/override", json={
        "employee_id": "EMP-CLR-01",
        "date": rec["date"],
        "status": "PRESENT",
        "first_check_in": rec["first_check_in"],
        "last_check_out": None,  # owner clears the wrong check-out
    })
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["last_check_out"] is None
    assert body["check_out_image_url"] is None
    assert [s["check_out"] for s in body["segments"]] == [None]
    assert [s["check_out_image_url"] for s in body["segments"]] == [None]
    assert not (tmp_path / wrong_out.lstrip("/")).exists()  # stranger's photo deleted

    # Dashboard Check Out now really checks out (no photo).
    out = punch(30, "CHECK_OUT")
    assert out["last_check_out"] is not None
    assert out["check_out_image_url"] is None
    rec = record()
    assert rec["last_check_out"] is not None
    assert rec["segments"][-1]["check_out"] is not None
    assert rec["segments"][-1]["check_out_image_url"] is None


def test_owner_editing_checkout_time_replaces_camera_photo(db_session, client, tmp_path, monkeypatch):
    """Moving the check-out time drops the camera photo; keeping the same minute keeps it."""
    monkeypatch.chdir(tmp_path)
    EmployeeRepository(db_session).create(employee_id="EMP-CLR-02", name="Edit Out", department="Sales")
    base = datetime.datetime.now(datetime.timezone.utc).replace(second=0, microsecond=0) - datetime.timedelta(minutes=60)

    def punch(minutes, event_type, shade=None):
        body = {
            "employee_id": "EMP-CLR-02",
            "event_type": event_type,
            "timestamp": (base + datetime.timedelta(minutes=minutes)).isoformat(),
        }
        if shade is not None:
            body["snapshot_base64"] = _jpg_b64(shade)
        return client.post("/api/v1/attendance/punch", json=body).json()

    punch(0, "CHECK_IN", 10)
    cam_out = punch(20, "CHECK_OUT", 200)["check_out_image_url"]
    rec = next(r for r in client.get("/api/v1/attendance/daily").json()["records"] if r["employee_id"] == "EMP-CLR-02")

    def override(out_dt):
        res = client.post("/api/v1/attendance/override", json={
            "employee_id": "EMP-CLR-02", "date": rec["date"], "status": "PRESENT",
            "first_check_in": rec["first_check_in"], "last_check_out": out_dt.isoformat(),
        })
        assert res.status_code == 200, res.text
        return res.json()

    same = override(base + datetime.timedelta(minutes=20))  # status-only edit, same minute
    assert same["check_out_image_url"] == cam_out

    moved = override(base + datetime.timedelta(minutes=40))
    assert moved["check_out_image_url"] is None
    assert len(moved["segments"]) == 1
    assert moved["segments"][0]["check_out"] is not None
    assert moved["segments"][0]["check_out_image_url"] is None


def test_daily_attendance_single_date_and_range_filter(db_session, client):
    """GET /api/v1/attendance/daily supports both attendance_date and start_date/end_date range queries."""
    EmployeeRepository(db_session).create(employee_id="EMP-RANGE-01", name="Range User", department="Sales")

    d1 = "2026-10-10"
    d2 = "2026-10-12"
    d3 = "2026-10-15"
    for d, st in [(d1, "PRESENT"), (d2, "LATE"), (d3, "ON_LEAVE")]:
        res = client.post("/api/v1/attendance/override", json={
            "employee_id": "EMP-RANGE-01",
            "date": d,
            "status": st,
        })
        assert res.status_code == 200, res.text

    # Single date query
    r_single = client.get(f"/api/v1/attendance/daily?attendance_date={d2}")
    assert r_single.status_code == 200
    recs_single = [r for r in r_single.json()["records"] if r["employee_id"] == "EMP-RANGE-01"]
    assert len(recs_single) == 1
    assert recs_single[0]["date"] == d2
    assert recs_single[0]["status"] == "LATE"

    # Range query covering d1..d2 (should exclude d3)
    r_range = client.get(f"/api/v1/attendance/daily?start_date={d1}&end_date={d2}")
    assert r_range.status_code == 200
    recs_range = [r for r in r_range.json()["records"] if r["employee_id"] == "EMP-RANGE-01"]
    assert {r["date"] for r in recs_range} == {d1, d2}
