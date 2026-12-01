"""Persist the position of each user's Smart recommendation scan.

Revision ID: f7b9283dc405
Revises: c1fc6f656874
"""

import sqlalchemy as sa
from alembic import op

revision = "f7b9283dc405"
down_revision = "c1fc6f656874"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "reader_smart_scans",
        sa.Column(
            "user_id",
            sa.String(36),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("before_id", sa.BigInteger()),
    )


def downgrade() -> None:
    op.drop_table("reader_smart_scans")
