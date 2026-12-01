"""Add stable reader protocol identifiers and the Smart feed.

Revision ID: c1fc6f656874
Revises: c69e5289fa0d
"""

import sqlalchemy as sa
from alembic import op

revision = "c1fc6f656874"
down_revision = "c69e5289fa0d"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Reserve feed and folder ID 1 for Smart.
    for table in ("feeds", "folders"):
        op.add_column(
            table, sa.Column("reader_id", sa.BigInteger(), sa.Identity(start=2), nullable=False)
        )
        op.create_unique_constraint(f"uq_{table}_reader_id", table, ["reader_id"])

    op.execute("CREATE SEQUENCE reader_item_ids")
    op.add_column("entries", sa.Column("reader_id", sa.BigInteger()))
    op.execute(
        """
        WITH numbered AS MATERIALIZED (
            SELECT id, nextval('reader_item_ids') AS reader_id
            FROM (SELECT id FROM entries ORDER BY created_at, id) AS ordered
        )
        UPDATE entries SET reader_id = numbered.reader_id FROM numbered
        WHERE entries.id = numbered.id
        """
    )
    item_default = sa.text("nextval('reader_item_ids')")
    op.alter_column("entries", "reader_id", nullable=False, server_default=item_default)
    op.create_unique_constraint("uq_entries_reader_id", "entries", ["reader_id"])
    op.create_table(
        "reader_recommendations",
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE")),
        sa.Column("entry_id", sa.String(36), sa.ForeignKey("entries.id", ondelete="CASCADE")),
        sa.Column("reader_id", sa.BigInteger(), server_default=item_default, nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.PrimaryKeyConstraint("user_id", "entry_id"),
        sa.UniqueConstraint("reader_id"),
    )
    op.create_index("ix_reader_recommendations_entry_id", "reader_recommendations", ["entry_id"])
    op.add_column("api_tokens", sa.Column("fever_key_hash", sa.String(64)))
    op.create_unique_constraint("uq_api_tokens_fever_key_hash", "api_tokens", ["fever_key_hash"])


def downgrade() -> None:
    op.drop_column("api_tokens", "fever_key_hash")
    op.drop_table("reader_recommendations")
    op.drop_column("entries", "reader_id")
    op.execute("DROP SEQUENCE reader_item_ids")
    for table in ("feeds", "folders"):
        op.drop_column(table, "reader_id")
