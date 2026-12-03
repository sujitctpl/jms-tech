"""Last-seen sighting photo on daily attendance (checkout photo fallback).

- employee_daily_attendance.last_seen_at / last_seen_image_url

Idempotent: each column is only added when missing.

Revision ID: 0011_attendance_last_seen
Revises: 0010_late_grace_zero
Create Date: 2026-12-03 14:00:00.000000

"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "0011_attendance_last_seen"
down_revision: Union[str, None] = "0010_late_grace_zero"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = "employee_daily_attendance"
_COLUMNS = [
    ("last_seen_at", lambda: sa.DateTime(timezone=True)),
    ("last_seen_image_url", lambda: sa.String(length=500)),
]


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if _TABLE not in set(inspector.get_table_names()):
        return
    existing = {c["name"] for c in inspector.get_columns(_TABLE)}
    for name, type_factory in _COLUMNS:
        if name not in existing:
            op.add_column(_TABLE, sa.Column(name, type_factory(), nullable=True))


def downgrade() -> None:
    for name, _ in reversed(_COLUMNS):
        op.drop_column(_TABLE, name)
