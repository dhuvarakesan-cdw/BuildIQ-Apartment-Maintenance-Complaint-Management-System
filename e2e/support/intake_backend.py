import json
import os
import secrets
import sqlite3
import sys
from pathlib import Path

from backend.api.passwords import hash_password

root = Path(__file__).resolve().parents[1]
seed = json.loads((root / 'fixtures' / 'feat-002-complaint-intake.seed.json').read_text())
setup = seed['test_setup']
tables = ('building', 'block', 'floor', 'unit', 'account', 'resident_occupancy',
          'maintenance_priority', 'maintenance_category')


def reset(criteria):
    selected = {record for criterion in criteria for record in seed['scenarios'][criterion]}
    passwords = {}
    with sqlite3.connect(root / '.tmp' / 'intake.sqlite3') as database:
        database.execute('PRAGMA foreign_keys = ON')
        for table in ('attachment', 'notification_event', 'complaint_retry', 'complaint_history',
                      'complaint', 'auth_session', 'audit_entry', 'account_token',
                      *reversed(tables[:-1])):
            database.execute(f'DELETE FROM {table}')
        for table in tables:
            for source in seed[table]:
                if source['id'] not in selected and not (
                    table == 'maintenance_category' and setup['upsert_launch_categories']
                ):
                    continue
                record = dict(source)
                if table == 'account' and record['id'] in setup['generate_passwords_at_setup_for']:
                    password = secrets.token_urlsafe(24)
                    passwords[record['id']] = password
                    record['password_hash'] = hash_password(password)
                fields = ', '.join(record)
                values = ', '.join(f':{field}' for field in record)
                upsert = (' ON CONFLICT(id) DO UPDATE SET name=excluded.name, active=excluded.active'
                          if table == 'maintenance_category' else '')
                database.execute(f'INSERT INTO {table} ({fields}) VALUES ({values}){upsert}', record)
    return passwords


if __name__ == '__main__':
    print(json.dumps(reset(sys.argv[1:])))
else:
    from backend.api import complaint_service

    policy = next(row for row in seed['attachment_settings'] if row['id'] in seed['scenarios']['FAC-004'])
    for field in ('allowed_formats', 'max_file_bytes', 'max_files'):
        os.environ[f'APP_ATTACHMENTS_{field.upper()}'] = json.dumps(policy[field])
    if setup['freeze_complaint_submission_clock']:
        complaint_service.time = lambda: setup['wall_clock_unix_seconds']

    from backend.api.main import app
