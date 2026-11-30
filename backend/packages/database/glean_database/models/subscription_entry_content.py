"""Article content extracted under a single subscriber's rules."""

from sqlalchemy import ForeignKey, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from .base import Base


class SubscriptionEntryContent(Base):
    """Private article HTML, separate from the shared Entry and its embeddings."""

    __tablename__ = "subscription_entry_contents"

    subscription_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("subscriptions.id", ondelete="CASCADE"), primary_key=True
    )
    entry_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("entries.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    content: Mapped[str] = mapped_column(Text, nullable=False)
