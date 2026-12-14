"""Add subscription ad automation and explicit unread state."""

import sqlalchemy as sa
from alembic import op

revision: str = "ef81df4ba029"
down_revision: str = "e4b7c2f91a05"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("subscriptions", sa.Column("auto_read_ads_since", sa.DateTime(timezone=True)))
    op.add_column(
        "user_entries",
        sa.Column("manual_unread", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.add_column(
        "entries",
        sa.Column(
            "classification_is_backfill", sa.Boolean(), server_default=sa.false(), nullable=False
        ),
    )


def downgrade() -> None:
    op.drop_column("entries", "classification_is_backfill")
    op.drop_column("user_entries", "manual_unread")
    op.drop_column("subscriptions", "auto_read_ads_since")
