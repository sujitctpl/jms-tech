"""Attendance snapshots and entry-not-captured review columns.

- employee_attendance_logs.snapshot_url
- employee_daily_attendance.check_in_image_url / check_out_image_url
- employee_daily_attendance.first_seen_at / first_seen_image_url / entry_review

Idempotent: each column is only added when missing.

Revision ID: 0009_attendance_entry_review
Revises: 0008_visit_log
Create Date: 2026-12-03 12:00:00.000000

"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "0009_attendance_entry_review"
down_revision: Union[str, None] = "0008_visit_log"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_COLUMNS = {
    "employee_attendance_logs": [
        ("snapshot_url", lambda: sa.String(length=500)),
    ],
    "employee_daily_attendance": [
        ("check_in_image_url", lambda: sa.String(length=500)),
        ("check_out_image_url", lambda: sa.String(length=500)),
        ("first_seen_at", lambda: sa.DateTime(timezone=True)),
        ("first_seen_image_url", lambda: sa.String(length=500)),
        ("entry_review", lambda: sa.String(length=20)),
    ],
}


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    tables = set(inspector.get_table_names())
    for table, columns in _COLUMNS.items():
        if table not in tables:
            continue
        existing = {c["name"] for c in inspector.get_columns(table)}
        for name, type_factory in columns:
            if name not in existing:
                op.add_column(table, sa.Column(name, type_factory(), nullable=True))


def downgrade() -> None:
    for table, columns in _COLUMNS.items():
        for name, _ in reversed(columns):
            op.drop_column(table, name)
