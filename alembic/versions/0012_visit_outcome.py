"""Visit outcome on visitor records (walk-in to booking conversion).

- person_identities.visit_outcome: Booked / Follow-up / Not interested (NULL = not recorded)

Idempotent: the column is only added when missing.

Revision ID: 0012_visit_outcome
Revises: 0011_attendance_last_seen
Create Date: 2026-12-07 12:00:00.000000

"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "0012_visit_outcome"
down_revision: Union[str, None] = "0011_attendance_last_seen"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = "person_identities"


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if _TABLE not in set(inspector.get_table_names()):
        return
    existing = {c["name"] for c in inspector.get_columns(_TABLE)}
    if "visit_outcome" not in existing:
        op.add_column(_TABLE, sa.Column("visit_outcome", sa.String(length=20), nullable=True))


def downgrade() -> None:
    op.drop_column(_TABLE, "visit_outcome")
