"""Establish a schema version without creating domain tables or records."""

revision = "20261208_baseline"
down_revision = None


def upgrade() -> None:
    """Record the baseline version with no domain schema to create."""


def downgrade() -> None:
    """Remove only the baseline version; there is no domain schema."""
