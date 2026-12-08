"""Install and remove identity, occupancy and restricted audit persistence."""

from pathlib import Path
from sqlite3 import complete_statement

from alembic import op

revision = "20261208_identity_property"
down_revision = "20261208_baseline"


def upgrade() -> None:
    """Apply the static schema within Alembic's existing transaction."""
    schema = Path(__file__).parents[1] / "001_identity_property.sql"
    connection = op.get_bind()
    statement = ""
    for line in schema.read_text(encoding="utf-8").splitlines(keepends=True):
        statement += line
        if complete_statement(statement):
            connection.exec_driver_sql(statement)
            statement = ""
    if statement.strip():
        raise ValueError("Incomplete identity schema statement.")


def downgrade() -> None:
    """Remove this revision's views and tables in dependency order."""
    op.execute("DROP VIEW unit_path")
    op.execute("DROP VIEW account_identity")
    op.execute("DROP TRIGGER retain_verified_occupancy")
    op.execute("DROP TRIGGER retain_resident_role")
    op.drop_table("audit_entry")
    op.drop_table("account_token")
    op.drop_table("auth_session")
    op.drop_table("resident_occupancy")
    op.drop_table("account")
    op.drop_table("unit")
    op.drop_table("floor")
    op.drop_table("block")
    op.drop_table("building")
