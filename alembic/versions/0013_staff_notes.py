"""Staff notes on visitor records, separate from the machine-written system notes.

- person_identities.staff_notes: free text from the tag / walk-in form

The tag form used to overwrite person_identities.notes, which also holds the "Tracker #N" tokens and
"Exit Match: XX%" scores that exit attribution parses. Idempotent: added only when missing.

Revision ID: 0013_staff_notes
Revises: 0012_visit_outcome
Create Date: 2026-12-07 15:00:00.000000

"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "0013_staff_notes"
down_revision: Union[str, None] = "0012_visit_outcome"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = "person_identities"


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if _TABLE not in set(inspector.get_table_names()):
        return
    existing = {c["name"] for c in inspector.get_columns(_TABLE)}
    if "staff_notes" not in existing:
        op.add_column(_TABLE, sa.Column("staff_notes", sa.String(length=500), nullable=True))


def downgrade() -> None:
    op.drop_column(_TABLE, "staff_notes")
