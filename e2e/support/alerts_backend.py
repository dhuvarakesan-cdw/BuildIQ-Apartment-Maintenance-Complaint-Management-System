import asyncio
import json
import os
import secrets
import signal
import sqlite3
import subprocess
import sys
from pathlib import Path

from api.passwords import hash_password

root = Path(__file__).resolve().parents[1]
scratch = root / '.tmp'
database_path = scratch / 'alerts.sqlite3'
clock_file = scratch / 'alerts-clock'
pid_file = scratch / 'alerts-process.json'
seed = json.loads((root / 'fixtures' / 'feat-004-communication-and-alerts.seed.json').read_text())
setup = seed['test_setup']
tables = (
    'building', 'block', 'floor', 'unit', 'account', 'resident_occupancy',
    'staff_profile', 'maintenance_priority', 'complaint', 'complaint_workflow',
    'complaint_assignment', 'complaint_resolution', 'complaint_history',
    'complaint_workflow_event', 'complaint_message', 'notification_event',
    'notification_admin_read',
)


def clock():
    return int(clock_file.read_text()) if clock_file.exists() else setup['wall_clock_unix_seconds']


def reset(database, criterion):
    selected = set(seed['scenarios'][criterion])
    references = {row['reference'] for row in seed['complaint'] if row['reference'] in selected}
    categories = {row['category_id'] for row in seed['complaint'] if row['reference'] in references}
    priorities = {row['priority_id'] for row in seed['complaint'] if row['reference'] in references}
    passwords = {}
    event_ids = set()
    clock_file.write_text(str(setup['wall_clock_unix_seconds']))
    for table in ('auth_session', 'account_token', 'audit_entry', 'complaint_retry', *reversed(tables)):
        database.execute(f'DELETE FROM {table}')
    for table in ('maintenance_category', *tables):
        for source in seed[table]:
            identifier = source.get('id')
            reference = source.get('complaint_reference', source.get('reference'))
            if table in ('account', 'resident_occupancy', 'staff_profile'):
                include = source.get('account_id', identifier) in selected
            elif table == 'maintenance_category':
                include = identifier in selected | categories
            elif table == 'maintenance_priority':
                include = identifier in selected | priorities
            elif table == 'notification_admin_read':
                include = source['event_id'] in event_ids and source['account_id'] in selected
            elif table in ('complaint_message', 'notification_event'):
                include = identifier in selected and reference in references
            elif reference is not None:
                include = reference in references
            else:
                include = True
            if not include:
                continue
            record = dict(source)
            if table == 'account' and identifier in setup['generate_passwords_at_setup_for']:
                password = secrets.token_urlsafe(24)
                passwords[identifier] = password
                record['password_hash'] = hash_password(password)
            if table == 'notification_event':
                event_ids.add(identifier)
            fields = ', '.join(record)
            values = ', '.join(f':{field}' for field in record)
            upsert = (' ON CONFLICT(id) DO UPDATE SET name=excluded.name, active=excluded.active'
                      if table == 'maintenance_category' and setup['upsert_launch_categories'] else '')
            database.execute(f'INSERT INTO {table} ({fields}) VALUES ({values}){upsert}', record)
    return passwords


async def schedule(count):
    from api.db import Database
    from api.scheduled_complaints import check_scheduled_complaints

    database = Database(database_path)
    try:
        for occurrence in range(count):
            await check_scheduled_complaints(database, clock)
    finally:
        await database.close()


def serve():
    child = None
    action = None

    def stop(signum, _frame):
        nonlocal action
        if action != signal.SIGTERM:
            action = signum
        if child is not None:
            child.terminate()

    for signum in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, stop)

    while action in (None, signal.SIGHUP):
        action = None
        child = subprocess.Popen([
            sys.executable, '-m', 'uvicorn', 'alerts_backend:app', '--app-dir', 'support',
            '--host', '127.0.0.1', '--port', '4186',
        ], start_new_session=True)
        new_pid_file = pid_file.with_suffix('.new')
        new_pid_file.write_text(json.dumps({'supervisor': os.getpid(), 'worker': child.pid}))
        new_pid_file.replace(pid_file)
        if action is not None:
            child.terminate()
        result = child.wait()
        child = None
        if action is None:
            return result
    return 0


if __name__ == '__main__':
    operation = sys.argv[1]
    if operation == 'serve':
        sys.exit(serve())
    if operation == 'schedule':
        asyncio.run(schedule(int(sys.argv[2])))
    else:
        with sqlite3.connect(database_path, timeout=10) as database:
            database.row_factory = sqlite3.Row
            database.execute('PRAGMA foreign_keys = ON')
            if operation == 'reset':
                result = reset(database, sys.argv[2])
            elif operation == 'events':
                result = [dict(row) for row in database.execute(
                    'SELECT * FROM notification_event WHERE audience = ? ORDER BY id', ('admin',),
                )]
            else:
                raise ValueError(f'Unknown operation: {operation}')
        print(json.dumps(result))
else:
    os.environ['APP_WORKFLOW_RESPONSE_WINDOW_SECONDS'] = str(setup['response_window_seconds'])
    from api.complaint_policy import get_workflow_clock
    from api.main import app

    app.dependency_overrides[get_workflow_clock] = lambda: clock
