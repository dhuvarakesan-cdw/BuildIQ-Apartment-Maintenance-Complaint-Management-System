import base64
import json
import os
import secrets
import sqlite3
import sys
from pathlib import Path

from backend.api.passwords import hash_password

root = Path(__file__).resolve().parents[1]
scratch = root / '.tmp'
seed = json.loads((root / 'fixtures' / 'feat-003-maintenance-workflow.seed.json').read_text())
setup = seed['test_setup']
clock_file = scratch / 'workflow-clock'
storage = scratch / 'workflow-attachments'
common = ('building', 'block', 'floor', 'unit', 'account', 'resident_occupancy',
          'staff_profile', 'maintenance_priority', 'maintenance_category')
dependent = ('complaint_workflow', 'complaint_assignment', 'attachment',
             'complaint_resolution', 'complaint_history', 'complaint_workflow_event',
             'audit_entry')


def reset(database, criterion):
    selected = set(seed['scenarios'][criterion])
    passwords = {}
    clock_file.write_text(str(setup['wall_clock_unix_seconds']))
    for table in ('notification_event', 'complaint_retry', *reversed(dependent),
                  'complaint', 'auth_session', 'account_token', *reversed(common[:-1])):
        database.execute(f'DELETE FROM {table}')
    for table in (*common, 'complaint', *dependent):
        for source in seed[table]:
            reference = source.get('complaint_reference', source.get('reference'))
            if table not in common and reference not in selected and source.get('id') not in selected:
                continue
            record = dict(source)
            if table == 'account' and record['id'] in selected:
                password = secrets.token_urlsafe(24)
                passwords[record['id']] = password
                record['password_hash'] = hash_password(password)
            if table == 'attachment':
                file_id = setup['attachment_files'][record['file_key']]
                upload = next(item for item in seed['upload_files'] if item['id'] == file_id)
                (storage / record['file_key']).write_bytes(base64.b64decode(upload['content_base64']))
            fields = ', '.join(record)
            values = ', '.join(f':{field}' for field in record)
            upsert = (' ON CONFLICT(id) DO UPDATE SET name=excluded.name, active=excluded.active'
                      if table == 'maintenance_category' else '')
            database.execute(f'INSERT INTO {table} ({fields}) VALUES ({values}){upsert}', record)
    return passwords


def snapshot(database, reference):
    queries = {
        'notifications': ('notification_event', 'complaint_reference'),
        'history': ('complaint_history', 'complaint_reference'),
        'events': ('complaint_workflow_event', 'complaint_reference'),
        'audit': ('audit_entry', 'target_id'),
    }
    return {
        name: [dict(row) for row in database.execute(
            f'SELECT * FROM {table} WHERE {key} = ? ORDER BY rowid', (reference,)
        )]
        for name, (table, key) in queries.items()
    }


if __name__ == '__main__':
    operation, value = sys.argv[1:]
    with sqlite3.connect(scratch / 'workflow.sqlite3', timeout=10) as database:
        database.row_factory = sqlite3.Row
        database.execute('PRAGMA foreign_keys = ON')
        result = reset(database, value) if operation == 'reset' else snapshot(database, value)
    print(json.dumps(result))
else:
    from backend.api.complaint_policy import get_workflow_clock

    policy = next(row for row in seed['attachment_settings'] if row['id'] in seed['scenarios']['FAC-002'])
    for field in ('allowed_formats', 'max_file_bytes', 'max_files'):
        os.environ[f'APP_ATTACHMENTS_{field.upper()}'] = json.dumps(policy[field])
    os.environ['APP_WORKFLOW_RESPONSE_WINDOW_SECONDS'] = str(setup['response_window_seconds'])

    from backend.api.main import app

    def workflow_clock():
        return int(clock_file.read_text()) if clock_file.exists() else setup['wall_clock_unix_seconds']

    app.dependency_overrides[get_workflow_clock] = lambda: workflow_clock
