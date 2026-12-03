"""Late arrival grace defaults to 0 minutes.

An employee is LATE as soon as they check in after shift_start_time. Sets every existing
employee's late_grace_minutes to 0 and changes the column's server default to 0.

Revision ID: 0010_late_grace_zero
Revises: 0009_attendance_entry_review
Create Date: 2026-12-03 13:00:00.000000

"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "0010_late_grace_zero"
down_revision: Union[str, None] = "0009_attendance_entry_review"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("UPDATE employees SET late_grace_minutes = 0")
    op.alter_column(
        "employees",
        "late_grace_minutes",
        existing_type=sa.Integer(),
        existing_nullable=False,
        server_default="0",
    )


def downgrade() -> None:
    op.alter_column(
        "employees",
        "late_grace_minutes",
        existing_type=sa.Integer(),
        existing_nullable=False,
        server_default="15",
    )
