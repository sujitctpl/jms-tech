"""Unmatched exit photos, kept for the automatic recheck of Likely exit matches.

- unmatched_exits: exits that matched no visitor, or that the recheck moved off a visitor

Idempotent: created only when missing (app startup's create_all may already have made it).

Revision ID: 0014_unmatched_exits
Revises: 0013_staff_notes
Create Date: 2026-12-08 12:30:00.000000

"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "0014_unmatched_exits"
down_revision: Union[str, None] = "0013_staff_notes"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = "unmatched_exits"


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if _TABLE in set(inspector.get_table_names()):
        return
    op.create_table(
        _TABLE,
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("exit_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("exit_time", sa.String(length=20), nullable=False),
        sa.Column("tracker_id", sa.String(length=50), nullable=True),
        sa.Column("image_url", sa.String(length=500), nullable=False),
        sa.Column("source", sa.String(length=20), nullable=False),
        sa.Column("freed_from", sa.String(length=100), nullable=True),
    )
    op.create_index("ix_unmatched_exits_exit_at", _TABLE, ["exit_at"])


def downgrade() -> None:
    op.drop_index("ix_unmatched_exits_exit_at", table_name=_TABLE)
    op.drop_table(_TABLE)
