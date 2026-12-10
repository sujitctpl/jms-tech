"""Customer contact on visitor records, so a tagged visit can be exported as a CRM lead.

- person_identities.customer_name: name typed by staff in the tag / walk-in form
- person_identities.customer_phone: phone typed by staff in the tag / walk-in form

Idempotent: added only when missing.

Revision ID: 0015_customer_contact
Revises: 0014_unmatched_exits
Create Date: 2026-12-10 12:00:00.000000

"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "0015_customer_contact"
down_revision: Union[str, None] = "0014_unmatched_exits"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = "person_identities"
_COLUMNS = (
    ("customer_name", 100),
    ("customer_phone", 20),
)


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if _TABLE not in set(inspector.get_table_names()):
        return
    existing = {c["name"] for c in inspector.get_columns(_TABLE)}
    for name, length in _COLUMNS:
        if name not in existing:
            op.add_column(_TABLE, sa.Column(name, sa.String(length=length), nullable=True))


def downgrade() -> None:
    for name, _ in reversed(_COLUMNS):
        op.drop_column(_TABLE, name)
