"""Install or remove the private attachment catalog."""

from pathlib import Path
from sqlite3 import complete_statement

from alembic import op

revision = "20261208_attachments"
down_revision = "20261208_complaint_intake"


def upgrade() -> None:
    """Apply the static attachment schema inside the transaction."""
    schema = Path(__file__).parents[1] / "003_attachments.sql"
    connection = op.get_bind()
    statement = ""
    for line in schema.read_text(encoding="utf-8").splitlines(keepends=True):
        statement += line
        if complete_statement(statement):
            connection.exec_driver_sql(statement)
            statement = ""
    if statement.strip():
        raise ValueError("Incomplete attachment schema statement.")


def downgrade() -> None:
    """Remove the catalog without deleting physical files."""
    op.drop_table("attachment")
