"""Add virtual feed fields and API token scopes."""

import sqlalchemy as sa
from alembic import op

revision = "e4b7c2f91a05"
down_revision = "d90435eb3d13"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "feeds",
        sa.Column(
            "source_type",
            sa.String(20),
            nullable=False,
            server_default="rss",
        ),
    )
    op.add_column(
        "feeds",
        sa.Column("owner_user_id", sa.String(36), nullable=True),
    )
    op.add_column(
        "feeds",
        sa.Column("ingest_config", sa.JSON(none_as_null=True), nullable=True),
    )
    op.create_index("ix_feeds_source_type", "feeds", ["source_type"])
    op.create_index("ix_feeds_owner_user_id", "feeds", ["owner_user_id"])
    op.create_foreign_key(
        "fk_feeds_owner_user_id_users",
        "feeds",
        "users",
        ["owner_user_id"],
        ["id"],
        ondelete="CASCADE",
    )

    op.add_column(
        "api_tokens",
        sa.Column(
            "scopes",
            sa.JSON(),
            nullable=False,
            server_default='["mcp:read", "reader:sync", "extension:write"]',
        ),
    )
    op.add_column(
        "api_tokens",
        sa.Column("scoped_feed_ids", sa.JSON(none_as_null=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("api_tokens", "scoped_feed_ids")
    op.drop_column("api_tokens", "scopes")

    op.drop_constraint("fk_feeds_owner_user_id_users", "feeds", type_="foreignkey")
    op.drop_index("ix_feeds_owner_user_id", table_name="feeds")
    op.drop_index("ix_feeds_source_type", table_name="feeds")
    op.drop_column("feeds", "ingest_config")
    op.drop_column("feeds", "owner_user_id")
    op.drop_column("feeds", "source_type")
