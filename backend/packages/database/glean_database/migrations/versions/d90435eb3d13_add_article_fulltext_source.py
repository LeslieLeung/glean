"""Track whether article content was supplied by the feed or completed by Firecrawl."""

import sqlalchemy as sa
from alembic import op

revision = "d90435eb3d13"
down_revision = "ccb6d7060fee"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("entries", sa.Column("fulltext_source", sa.String(16), nullable=True))


def downgrade() -> None:
    op.drop_column("entries", "fulltext_source")
