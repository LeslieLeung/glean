"""Articles published to a user's virtual Smart feed."""

from datetime import datetime

from sqlalchemy import BigInteger, DateTime, ForeignKey, func
from sqlalchemy.orm import Mapped, mapped_column

from .base import Base
from .entry import reader_item_ids


class ReaderRecommendation(Base):
    __tablename__ = "reader_recommendations"

    user_id: Mapped[str] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    entry_id: Mapped[str] = mapped_column(
        ForeignKey("entries.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    # Share the article sequence so incremental clients see newly recommended older articles.
    reader_id: Mapped[int] = mapped_column(
        BigInteger, server_default=reader_item_ids.next_value(), unique=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class ReaderSmartScan(Base):
    """Persist the position of each user's bounded recommendation scan."""

    __tablename__ = "reader_smart_scans"

    user_id: Mapped[str] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    before_id: Mapped[int | None] = mapped_column(BigInteger)
