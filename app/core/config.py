from typing import Optional
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_NAME: str = "Showroom Visitor Intelligence - Phase 1"
    APP_ENV: str = "development"
    DEBUG: bool = True

    # Database Settings
    DATABASE_URL: str = "postgresql+psycopg://postgres:postgres@localhost:5432/jms_live"
    DB_POOL_SIZE: int = 10
    DB_MAX_OVERFLOW: int = 20
    DB_POOL_RECYCLE: int = 1800

    # Vision & Detection Settings (YOLO26s Engine)
    DETECTION_MODEL_TYPE: str = "yolo"
    YOLO_MODEL_PATH: str = "models/yolo26s.pt"
    RTMDet_MODEL_PATH: str = "models/rtmdet-m-person.onnx"
    RF_DETR_VARIANT: str = "small"
    RF_DETR_WEIGHTS_PATH: Optional[str] = None
    DETECTION_CONFIDENCE_THRESHOLD: float = 0.31
    DETECTION_IMGSZ: int = 1024
    PERSON_CLASS_ID: int = 0
    DEVICE: str = "cuda:0"
    TRACKER_TYPE: str = "bytetrack.yaml"

    # Worker Settings
    SAVE_DETECTION_EVENTS: bool = False
    FRAME_SKIP: int = 0
    RECONNECT_INTERVAL_SECONDS: int = 5
    MAX_RECONNECT_ATTEMPTS: int = 5

    # Logging
    LOG_LEVEL: str = "INFO"

    # Face Embedding & Identity Recovery Settings
    ARCFACE_MODEL_PATH: str = "models/w600k_r50.onnx"
    # Body Re-ID Model Switch: "osnet" (default) or "vit_b16" (CLIP-ReID GPU)
    BODY_REID_MODEL_TYPE: str = "osnet"
    VIT_REID_MODEL_PATH: str = "models/clip_reid_vit_b16.onnx"
    VIT_REID_NORM_MODE: str = "clip"  # "clip" or "imagenet"
    # CLIP-ReID scores strangers high on this camera. Main Gate pairs, 2026-12-02 (imagenet norm, best of
    # clip/imagenet/clipreid): same person 0.823-0.922, different people up to 0.858 (0.78 let two wrong
    # exits through at 0.82). 0.86 rejects every labelled stranger pair. Recalibrate with
    # scripts/calibrate_body_reid.py whenever the model, norm mode or camera changes.
    VIT_REID_MATCH_THRESHOLD: float = 0.86
    # Exit review band (ViT only): below the threshold, same-person and stranger scores overlap (2026-12-02
    # 12:31, true match VIS-2026-1043 at reid 0.804 vs a stranger at 0.803), so a band match is recorded only
    # when clothing agrees strongly AND the candidate clearly leads every other visitor, and is ALWAYS
    # flagged "Needs Review" for staff to confirm or undo.
    VIT_REVIEW_REID_MIN: float = 0.78
    VIT_REVIEW_CLOTH_MIN: float = 0.80
    VIT_REVIEW_MARGIN: float = 0.06  # lead over every plausible rival's Re-ID
    # A rival only counts when it is a plausible alternative: no veto and clothing >= this. 12:40 exit of
    # VIS-2026-1048 (reid 0.815, cloth 0.935) was blocked by a grey-tee visitor at reid 0.78 but cloth 0.43.
    VIT_REVIEW_RIVAL_CLOTH_MIN: float = 0.60
    # Exit tie between two open records: if their ENTRY photos match each other at least this well, they are
    # one person registered twice; the newer visit departs, flagged "possible duplicate" for staff to merge.
    # 0.86 = no stranger pair reached it in the 2026-12-02 calibration (max 0.858).
    EXIT_DUPLICATE_REID_MIN: float = 0.86
    # Body-matched exits need at least this clothing similarity, whatever the Re-ID. 2026-12-11: a wrong exit
    # (VIS-2026-1326) passed at reid 0.869 / clothing 0.48; every true match that day had clothing >= 0.64.
    EXIT_BODY_CLOTH_MIN: float = 0.60
    # A body exit whose Re-ID leads the closest plausible rival (no veto, clothing >= VIT_REVIEW_RIVAL_CLOTH_MIN)
    # by less than this is flagged "Needs Review". 2026-12-11: wrong VIS-2026-1321 exit led by 0.021; true
    # matches also land here when the rival is the same person registered twice, so flag, never reject.
    EXIT_RIVAL_REVIEW_MARGIN: float = 0.03
    # Pose model that locates torso/legs for clothing colour tags and exit appearance matching.
    # Auto-downloaded on first use if missing; without it a fixed torso box is used (less accurate).
    CLOTHING_POSE_MODEL_PATH: str = "models/yolo11n-pose.pt"
    FACE_SIMILARITY_THRESHOLD: float = 0.65  # Calibrated operating threshold for ArcFace cosine similarity (>= 0.65)
    VISITOR_REID_THRESHOLD: float = 0.65  # Calibrated biometric threshold for cross-camera visitor re-identification
    # Same-day re-entry by body only (face not visible) onto a visitor who already departed.
    REENTRY_BODY_REID_MIN: float = 0.74
    REENTRY_BODY_MARGIN: float = 0.04  # winner must beat every other scored visitor's Re-ID by this much
    # Quick return through the door: when the entering person is a full appearance match to a visitor's EXIT
    # photo taken at most this long ago, rivals that are not appearance matches themselves no longer block
    # it on the margin (2026-12-02 13:59: VIS-2026-1091 was 1071 back after 20 s, exit photo reid 0.863,
    # a non-matching stranger 0.826). In that day's data, high-scoring strangers only came 25+ min later.
    RECENT_REENTRY_WINDOW_S: float = 600.0
    # Body re-entry onto a record still OPEN (its exit was never seen). Stricter than a departed record:
    # merging two different people corrupts both visits. Without it, a missed exit makes the next entry a
    # duplicate ID (2026-12-02: VIS-2026-1041 / 1050; entry photos matched each other at reid 0.90).
    OPEN_REENTRY_REID_MIN: float = 0.86
    OPEN_REENTRY_CLOTH_MIN: float = 0.80
    OPEN_REENTRY_MIN_ABSENCE_S: float = 60.0  # record unseen at least this long (else the person is still inside)
    # Door bounce on one unbroken track: the edge flags an entry whose track crossed out at most this long
    # ago (same_track_as_last_exit); the visitor that exit was given to resumes, without face/body Re-ID.
    # 2026-12-14 15:15: VIS-2026-1472 left on #39 and was back on #39 5 s later, phone over his face:
    # face 0.30, body 0.61 against his photos, so he became VIS-2026-1474.
    SAME_TRACK_REENTRY_WINDOW_S: float = 60.0
    # Body-matched exits scoring below this are flagged "Needs Review" for staff to confirm or undo.
    # Labelled Main Gate pairs: of the accepted matches, 1 of 9 scoring >= 0.85 was wrong vs 9 of 25 below it.
    EXIT_CONFIDENT_SCORE: float = 0.85
    # An exiting track cannot have been inside longer than the candidate has been registered. Slack covers
    # pre-confirmation seconds, clock skew and edge handoff merges before a body match is rejected as implausible.
    EXIT_DWELL_TOLERANCE_SECONDS: float = 30.0
    EXIT_RECHECK_BAND_LOW: float = 0.60# Exit matches scoring in [LOW, HIGH) get a stricter second clothing check
    EXIT_RECHECK_BAND_HIGH: float = 0.75
    EXIT_RECHECK_TORSO_MIN: float = 0.60  # Min shirt similarity (and same colour tag) for a grey-zone match to pass
    # Delayed recheck of "Likely" exits (app/services/exit_recheck_service.py). A Likely exit is re-examined
    # this many minutes after it happened, against exit photos that matched nobody. A later photo replaces
    # the exit only when its Re-ID beats the current exit photo by EXIT_DELAYED_RECHECK_MARGIN and no other
    # visitor inside at the time fits it within that margin.
    EXIT_DELAYED_RECHECK_ENABLED: bool = True
    EXIT_DELAYED_RECHECK_MINUTES: str = "30,60"
    EXIT_DELAYED_RECHECK_MARGIN: float = 0.06
    EXIT_DELAYED_RECHECK_POLL_SECONDS: int = 300
    FACE_MATCH_MARGIN: float = 0.030  # Minimum difference between Top-1 and Top-2 distinct candidate matches
    FACE_MIN_SIZE: int = 16  # Minimum face width/height in pixels (calibrated for seated/back-row staff)
    FACE_MIN_CONFIDENCE: float = 0.36  # Minimum face detector confidence to reject ears/hair/monitors
    FACE_BLUR_THRESHOLD: float = 5.0  # Minimum Laplacian variance for blur filtering
    FACE_MAX_YAW: float = 65.0  # Maximum head yaw in degrees (calibrated for angled seating / walking)
    FACE_MAX_PITCH: float = 50.0  # Maximum head pitch in degrees (accommodates 35°-45° overhead CCTV)
    FACE_MAX_ROLL: float = 40.0  # Maximum head roll in degrees
    FACE_MIN_EYE_DIST: float = 2.5  # Minimum inter-ocular distance in pixels for distant 720p streams
    FACE_MIN_ILLUMINATION: float = 18.0  # Minimum average grayscale brightness (reject silhouettes)
    FACE_MAX_ILLUMINATION: float = 245.0  # Maximum average grayscale brightness (reject blown-out glare)
    EMPLOYEE_MIN_CONFIRM_FRAMES: int = 1  # Minimum confirmed frames before locking identity
    EMPLOYEE_VOTE_WINDOW: int = 5  # Temporal sliding window for employee voting buffer
    FACE_RECOGNITION_COOLDOWN_FRAMES: int = 5  # Cooldown between recognition attempts on unresolved tracks
    FACE_MAX_RECOGNITION_ATTEMPTS: int = 5  # Maximum attempts per track to avoid redundant inference

    # 7-Day Rolling Biometric & Snapshot Retention Policy Settings
    FACE_RETENTION_DAYS: int = 7  # Expire embeddings & snapshots not recognized for 7 days
    SNAPSHOT_RETENTION_DAYS: int = 7  # Purge physical CCTV image snapshots older than 7 days
    ATTENDANCE_SNAPSHOT_RETENTION_DAYS: int = 7  # Purge employee attendance punch snapshots older than 7 days
    RECLASSIFIED_STAFF_RETENTION_DAYS: int = 7  # Purge reclassified staff photos older than 7 days
    EXIT_DEBUG_RETENTION_DAYS: int = 3  # Purge debug exit crops in logs/exit_debug older than 3 days
    EXPORTS_RETENTION_DAYS: int = 30  # Purge daily export folders in exports/ older than 30 days
    LOG_MAX_SIZE_MB: int = 10  # Rotate logs/*.jsonl and logs/*.log when larger than 10 MB
    LOG_RETENTION_DAYS: int = 14  # Purge rotated/old log files in logs/ older than 14 days
    RETENTION_CLEANUP_INTERVAL_HOURS: int = 24  # Run scheduled cleanup at least once daily
    RETENTION_AUTO_CLEANUP_ENABLED: bool = True  # Enable background scheduled cleanup


settings = Settings()
