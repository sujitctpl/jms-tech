from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import glob
import os
import shutil
import threading
import time
from typing import Any, List, Optional, Tuple
from sqlalchemy.orm import Session
from app.core.config import settings
from app.core.logging import logger
from app.db.models.unmatched_exit import UnmatchedExit
from app.db.session import SessionLocal
from app.repositories.person_identity_repo import PersonIdentityRepository


@dataclass
class RetentionCleanupReport:
    success: bool
    expired_count: int
    retention_days: int
    cutoff_timestamp: datetime
    execution_time_seconds: float
    message: str


class RetentionService:
    """
    Implements a 14-day rolling retention policy for biometric face embeddings.
    Embeddings not reliably matched within 14 days are deleted from the database
    and vector store, while preserving historical footfall and analytics.
    """

    def __init__(
        self,
        db: Optional[Session] = None,
        vector_store: Optional[Any] = None,
        retention_days: Optional[int] = None,
        db_session: Optional[Session] = None,
        faiss_index: Optional[Any] = None,
    ):
        self._db = db or db_session
        self.vector_store = vector_store if vector_store is not None else faiss_index
        # Backward compatibility alias
        self.faiss_index = self.vector_store
        self.retention_days = (
            retention_days if retention_days is not None else settings.FACE_RETENTION_DAYS
        )

    def cleanup_expired_embeddings(
        self,
        db: Optional[Session] = None,
        retention_days: Optional[int] = None,
        now: Optional[datetime] = None,
        face_crops_dir: Optional[str] = None,
        extra_dirs: Optional[List[Tuple[str, int]]] = None,
    ) -> RetentionCleanupReport:
        """
        Executes an idempotent biometric cleanup job.
        Deletes face/body embeddings older than retention_days (default FACE_RETENTION_DAYS from last_seen_at)
        from both the database and vector store.
        """
        start_time = time.time()
        active_db = db or self._db
        close_on_exit = False

        if active_db is None:
            active_db = SessionLocal()
            close_on_exit = True

        days = retention_days if retention_days is not None else self.retention_days
        current_time = now or datetime.now(timezone.utc)
        cutoff = current_time - timedelta(days=days)

        try:
            repo = PersonIdentityRepository(active_db)
            expired_records = repo.get_expired_identities(cutoff)
            unmatched_deleted = self._purge_old_unmatched_exits(
                active_db,
                current_time - timedelta(days=settings.SNAPSHOT_RETENTION_DAYS),
            )
            if unmatched_deleted:
                active_db.commit()

            if not expired_records:
                extra_deleted = self._purge_auxiliary_dirs(
                    extra_dirs=extra_dirs,
                    include_visitors_dir=(face_crops_dir is None),
                    visitor_days=settings.SNAPSHOT_RETENTION_DAYS if retention_days is None else days,
                    include_housekeeping=(extra_dirs is None and face_crops_dir is None),
                )
                elapsed = time.time() - start_time
                logger.info(
                    "Retention cleanup: 0 expired embeddings found; purged %d aged image files (cutoff: %s, policy: %d days).",
                    extra_deleted,
                    cutoff.isoformat(),
                    days,
                )
                return RetentionCleanupReport(
                    success=True,
                    expired_count=0,
                    retention_days=days,
                    cutoff_timestamp=cutoff,
                    execution_time_seconds=round(elapsed, 4),
                    message=f"No expired face embeddings found. Deleted {extra_deleted} aged image files.",
                )

            expired_person_ids: List[str] = [r.person_id for r in expired_records]

            # 1. Remove from vector index if an external in-memory index is attached
            if self.vector_store is not None:
                if hasattr(self.vector_store, "remove_ids"):
                    try:
                        deleted_count = self.vector_store.remove_ids(expired_person_ids)
                        logger.info("Removed %d expired vectors from vector store.", deleted_count)
                    except Exception as e:
                        logger.error("Failed to remove expired IDs from vector store: %s", str(e))
                elif hasattr(self.vector_store, "remove"):
                    for pid in expired_person_ids:
                        try:
                            self.vector_store.remove(pid)
                        except Exception:
                            pass

            # 2. Purge associated snapshot image files from disk (static/uploads/visitors/)
            snapshots_dir = face_crops_dir or os.path.join("static", "uploads", "visitors")
            deleted_files = 0
            if os.path.exists(snapshots_dir):
                deleted_files = self._purge_face_crops(snapshots_dir, expired_person_ids)
                # Also purge any unlinked orphaned files older than retention days
                deleted_files += self._purge_orphaned_snapshots(snapshots_dir, days)
            deleted_files += self._purge_auxiliary_dirs(
                extra_dirs=extra_dirs,
                include_visitors_dir=False,
                visitor_days=days,
                include_housekeeping=(extra_dirs is None and face_crops_dir is None),
            )

            # 3. Purge biometric data from database (face + body vectors, entry + exit snapshot URLs, is_expired = True)
            purged_count = repo.expire_identities(expired_person_ids, expired_at=current_time)

            elapsed = time.time() - start_time
            logger.info(
                "Biometric & Snapshot retention cleanup completed: purged %d identities, deleted %d snapshot files (retention: %d days, cutoff: %s).",
                purged_count,
                deleted_files,
                days,
                cutoff.isoformat(),
            )

            return RetentionCleanupReport(
                success=True,
                expired_count=purged_count,
                retention_days=days,
                cutoff_timestamp=cutoff,
                execution_time_seconds=round(elapsed, 4),
                message=f"Purged {purged_count} expired records and deleted {deleted_files} physical snapshot images.",
            )

        except Exception as e:
            active_db.rollback()
            elapsed = time.time() - start_time
            logger.error(
                "Retention cleanup failed during database transaction: %s",
                str(e),
                exc_info=True,
            )
            return RetentionCleanupReport(
                success=False,
                expired_count=0,
                retention_days=days,
                cutoff_timestamp=cutoff,
                execution_time_seconds=round(elapsed, 4),
                message=f"Cleanup error: {e}",
            )
        finally:
            if close_on_exit:
                active_db.close()

    @staticmethod
    def _purge_face_crops(directory: str, person_ids: List[str]) -> int:
        """Removes local cached face crops associated with expired identities."""
        deleted = 0
        for pid in person_ids:
            pattern = os.path.join(directory, f"*{pid}*")
            for file_path in glob.glob(pattern):
                try:
                    os.remove(file_path)
                    deleted += 1
                except Exception:
                    pass
        return deleted

    def _purge_auxiliary_dirs(
        self,
        extra_dirs: Optional[List[Tuple[str, int]]] = None,
        include_visitors_dir: bool = False,
        visitor_days: int = 7,
        include_housekeeping: bool = True,
    ) -> int:
        """Purge aged images, old exports, and oversized/old log files."""
        targets: List[Tuple[str, int]] = []
        if extra_dirs is not None:
            targets.extend(extra_dirs)
        else:
            if include_visitors_dir:
                targets.append((os.path.join("static", "uploads", "visitors"), visitor_days))
            targets.extend([
                (os.path.join("static", "uploads", "employee_attendance"), settings.ATTENDANCE_SNAPSHOT_RETENTION_DAYS),
                (os.path.join("static", "uploads", "reclassified_staff"), settings.RECLASSIFIED_STAFF_RETENTION_DAYS),
                (os.path.join("logs", "exit_debug"), settings.EXIT_DEBUG_RETENTION_DAYS),
            ])
        total_deleted = 0
        for directory, max_age_days in targets:
            if os.path.exists(directory):
                total_deleted += self._purge_orphaned_snapshots(directory, max_age_days)
        if include_housekeeping:
            total_deleted += self._purge_old_exports("exports", settings.EXPORTS_RETENTION_DAYS)
            total_deleted += self._rotate_and_purge_logs("logs", settings.LOG_MAX_SIZE_MB, settings.LOG_RETENTION_DAYS)
        return total_deleted

    @staticmethod
    def _purge_old_unmatched_exits(db: Session, cutoff: datetime) -> int:
        """Delete unmatched_exits rows older than snapshot retention whose images were purged."""
        try:
            return db.query(UnmatchedExit).filter(UnmatchedExit.exit_at < cutoff).delete(synchronize_session=False)
        except Exception:
            return 0

    @staticmethod
    def _purge_old_exports(exports_dir: str, retention_days: int) -> int:
        """Remove dated export subdirectories (exports/YYYY-MM-DD/) older than retention_days."""
        if not os.path.exists(exports_dir):
            return 0
        deleted = 0
        cutoff_epoch = time.time() - (retention_days * 86400)
        try:
            for entry in os.scandir(exports_dir):
                if entry.is_dir():
                    try:
                        if entry.stat().st_mtime < cutoff_epoch:
                            shutil.rmtree(entry.path, ignore_errors=True)
                            deleted += 1
                    except Exception:
                        pass
        except Exception:
            pass
        return deleted

    @staticmethod
    def _rotate_and_purge_logs(logs_dir: str, max_size_mb: int, retention_days: int) -> int:
        """Rotate logs/*.jsonl and logs/*.log exceeding max_size_mb and delete rotated/old logs."""
        if not os.path.exists(logs_dir):
            return 0
        changed = 0
        max_bytes = max_size_mb * 1024 * 1024
        cutoff_epoch = time.time() - (retention_days * 86400)
        try:
            for entry in os.scandir(logs_dir):
                if not entry.is_file():
                    continue
                name_lower = entry.name.lower()
                if name_lower.endswith((".jsonl.1", ".log.1")):
                    try:
                        if entry.stat().st_mtime < cutoff_epoch:
                            os.remove(entry.path)
                            changed += 1
                    except Exception:
                        pass
                elif name_lower.endswith((".jsonl", ".log")):
                    try:
                        st = entry.stat()
                        if st.st_size > max_bytes:
                            os.replace(entry.path, f"{entry.path}.1")
                            changed += 1
                    except Exception:
                        pass
        except Exception:
            pass
        return changed

    @staticmethod
    def _purge_orphaned_snapshots(directory: str, retention_days: int) -> int:
        """Removes any visitor snapshot image on disk whose file age exceeds retention_days."""
        deleted = 0
        cutoff_epoch = time.time() - (retention_days * 86400)
        try:
            for entry in os.scandir(directory):
                if entry.is_file() and entry.name.lower().endswith(('.jpg', '.jpeg', '.png', '.webp')):
                    try:
                        if entry.stat().st_mtime < cutoff_epoch:
                            os.remove(entry.path)
                            deleted += 1
                    except Exception:
                        pass
        except Exception:
            pass
        return deleted


class RetentionScheduler:
    """
    Background daemon running daily automated biometric retention cleanup.
    """

    def __init__(
        self,
        service: Optional[RetentionService] = None,
        interval_hours: Optional[int] = None,
    ):
        self.service = service or RetentionService()
        self.interval_seconds = (
            (interval_hours or settings.RETENTION_CLEANUP_INTERVAL_HOURS) * 3600
        )
        self.stop_event = threading.Event()
        self.thread: Optional[threading.Thread] = None

    def start(self) -> None:
        if self.thread is not None and self.thread.is_alive():
            return
        self.stop_event.clear()
        self.thread = threading.Thread(target=self._run_loop, daemon=True, name="RetentionScheduler")
        self.thread.start()
        logger.info(
            "RetentionScheduler started (interval: %d hours).",
            self.interval_seconds // 3600,
        )

    def stop(self) -> None:
        if self.thread:
            self.stop_event.set()
            self.thread.join(timeout=2.0)
            logger.info("RetentionScheduler stopped.")

    def _run_loop(self) -> None:
        # Initial run shortly after startup (10s delay)
        if not self.stop_event.wait(10.0):
            try:
                self.service.cleanup_expired_embeddings()
            except Exception as e:
                logger.error("Error during initial retention cleanup: %s", str(e))

        # Recurring daily cycle
        while not self.stop_event.is_set():
            if self.stop_event.wait(self.interval_seconds):
                break
            try:
                self.service.cleanup_expired_embeddings()
            except Exception as e:
                logger.error("Error during scheduled retention cleanup: %s", str(e))


# Global singleton scheduler instance
retention_scheduler = RetentionScheduler()

