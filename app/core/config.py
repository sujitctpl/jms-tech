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
    # Pose model that locates torso/legs for clothing colour tags and exit appearance matching.
    # Auto-downloaded on first use if missing; without it a fixed torso box is used (less accurate).
    CLOTHING_POSE_MODEL_PATH: str = "models/yolo11n-pose.pt"
    FACE_SIMILARITY_THRESHOLD: float = 0.65  # Calibrated operating threshold for ArcFace cosine similarity (>= 0.65)
    VISITOR_REID_THRESHOLD: float = 0.65  # Calibrated biometric threshold for cross-camera visitor re-identification
    # Same-day re-entry by body only (face not visible) onto a visitor who already departed.
    REENTRY_BODY_REID_MIN: float = 0.74
    REENTRY_BODY_MARGIN: float = 0.04  # winner must beat every other scored visitor's Re-ID by this much
    # Body-matched exits scoring below this are flagged "Needs Review" for staff to confirm or undo.
    # Labelled Main Gate pairs: of the accepted matches, 1 of 9 scoring >= 0.85 was wrong vs 9 of 25 below it.
    EXIT_CONFIDENT_SCORE: float = 0.85
    # An exiting track cannot have been inside longer than the candidate has been registered. Slack covers
    # pre-confirmation seconds, clock skew and edge handoff merges before a body match is rejected as implausible.
    EXIT_DWELL_TOLERANCE_SECONDS: float = 30.0
    EXIT_RECHECK_BAND_LOW: float = 0.60# Exit matches scoring in [LOW, HIGH) get a stricter second clothing check
    EXIT_RECHECK_BAND_HIGH: float = 0.75
    EXIT_RECHECK_TORSO_MIN: float = 0.60  # Min shirt similarity (and same colour tag) for a grey-zone match to pass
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
    RETENTION_CLEANUP_INTERVAL_HOURS: int = 24  # Run scheduled cleanup at least once daily
    RETENTION_AUTO_CLEANUP_ENABLED: bool = True  # Enable background scheduled cleanup


settings = Settings()
