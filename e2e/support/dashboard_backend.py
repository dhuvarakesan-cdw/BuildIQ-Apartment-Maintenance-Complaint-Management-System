import json
import os
import secrets
import sqlite3
import sys
from pathlib import Path

from api.passwords import hash_password


root = Path(__file__).resolve().parents[1]
seed = json.loads((root / 'fixtures/feat-005-role-dashboards.seed.json').read_text())
setup = seed['test_setup']
clock_file = root / '.tmp/dashboard-clock'
tables = (
    'building', 'block', 'floor', 'unit', 'account', 'resident_occupancy',
    'staff_profile', 'maintenance_category', 'maintenance_priority', 'complaint',
    'complaint_workflow', 'complaint_assignment', 'complaint_resolution',
    'complaint_history', 'complaint_workflow_event',
)


def clock():
    if clock_file.exists():
        return int(clock_file.read_text())
    return setup['wall_clock_unix_seconds']


def reset(database, criterion, empty):
    selected = set(seed['scenarios'][criterion])
    account_ids = {row['id'] for row in seed['account'] if row['id'] in selected}
    if empty:
        account_ids.intersection_update(setup['empty_dashboard_accounts'])
    complaints = [row for row in seed['complaint'] if row['reference'] in selected and not empty]
    references = {row['reference'] for row in complaints}
    categories = selected | {row['category_id'] for row in complaints}
    priorities = {row['priority_id'] for row in complaints}
    passwords = {
        identifier: secrets.token_urlsafe(24)
        for identifier in setup['generate_passwords_at_setup_for'] if identifier in account_ids
    }
    for table in ('auth_session', 'audit_entry', *reversed(tables)):
        if table != 'maintenance_category':
            database.execute(f'DELETE FROM {table}')
    for table in tables:
        for source in seed[table]:
            record = dict(source)
            identifier = record.get('id')
            reference = record.get('complaint_reference', record.get('reference'))
            if reference is not None and reference not in references:
                continue
            if table in ('account', 'resident_occupancy', 'staff_profile'):
                if record.get('account_id', identifier) not in account_ids:
                    continue
            if table == 'maintenance_category' and identifier not in categories:
                continue
            if table == 'maintenance_priority' and identifier not in priorities:
                continue
            if table == 'account' and identifier in passwords:
                record['password_hash'] = hash_password(passwords[identifier])
            fields = ', '.join(record)
            values = ', '.join(f':{field}' for field in record)
            upsert = (' ON CONFLICT(id) DO UPDATE SET name=excluded.name, active=excluded.active'
                      if table == 'maintenance_category' and setup['upsert_launch_categories'] else '')
            database.execute(f'INSERT INTO {table} ({fields}) VALUES ({values}){upsert}', record)
    return passwords


if __name__ == '__main__':
    with sqlite3.connect(os.environ['APP_DATABASE_PATH'], timeout=10) as database:
        database.execute('PRAGMA foreign_keys = ON')
        passwords = reset(database, sys.argv[1], 'empty' in sys.argv[2:])
    print(json.dumps(passwords))
else:
    from api.complaint_policy import get_workflow_clock
    from api.main import app

    app.dependency_overrides[get_workflow_clock] = lambda: clock
