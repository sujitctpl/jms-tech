import uuid
from datetime import datetime
from typing import Optional
from sqlalchemy import DateTime, String, func
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.types import Uuid
from app.db.base import Base


class UnmatchedExit(Base):
    """An entrance-camera exit photo that is not attached to any visitor.

    Either the exit matched nobody when it happened ("suppressed"), or the automatic recheck moved it off a
    visitor it did not belong to ("recheck_freed"). The recheck (exit_recheck_service) compares these
    against Likely exits 30 and 60 minutes later, because the right visitor's real exit often arrives
    after a wrong match. The photo lives in static/uploads/visitors/, so retention purges it by age.
    """

    __tablename__ = "unmatched_exits"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    # When the person actually walked out (from the edge's exit_time, not when the backend processed it).
    exit_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    exit_time: Mapped[str] = mapped_column(String(20), nullable=False)  # "11:18 AM", as on visitor records
    tracker_id: Mapped[Optional[str]] = mapped_column(String(50), nullable=True)
    image_url: Mapped[str] = mapped_column(String(500), nullable=False)
    source: Mapped[str] = mapped_column(String(20), nullable=False, default="suppressed")
    freed_from: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)  # visitor it was moved off
