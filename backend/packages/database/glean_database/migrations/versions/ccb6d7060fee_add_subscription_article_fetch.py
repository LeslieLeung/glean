"""Add private article fetch rules and extracted content for subscriptions."""

import sqlalchemy as sa
from alembic import op

revision = "ccb6d7060fee"
down_revision = "c69e5289fa0d"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("subscriptions", sa.Column("article_fetch_rules", sa.JSON()))
    op.create_table(
        "subscription_entry_contents",
        sa.Column(
            "subscription_id",
            sa.String(36),
            sa.ForeignKey("subscriptions.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "entry_id",
            sa.String(36),
            sa.ForeignKey("entries.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("content", sa.Text(), nullable=False),
    )
    op.create_index(
        "ix_subscription_entry_contents_entry_id", "subscription_entry_contents", ["entry_id"]
    )


def downgrade() -> None:
    op.drop_table("subscription_entry_contents")
    op.drop_column("subscriptions", "article_fetch_rules")
