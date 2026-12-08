import asyncio
import hashlib
import json
import logging
import os
import secrets
import sqlite3
from datetime import datetime
from functools import partial
from pathlib import Path
from types import SimpleNamespace

import httpx
import jwt.api_jwt
from fastapi import APIRouter, Request

from backend.api import audit, email_relay, identity, identity_access, identity_service
from backend.api.main import app
from backend.api.passwords import hash_password

seed = json.loads((Path(__file__).resolve().parents[1] / 'fixtures' /
                   'feat-001-accounts-and-property.seed.json').read_text())
wall_time = seed['test_setup']['wall_clock_unix_seconds']
tables = ('building', 'block', 'floor', 'unit', 'account', 'resident_occupancy', 'account_token', 'audit_entry')


class FixedDateTime(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls.fromtimestamp(wall_time, tz)


for module in (identity, identity_access, identity_service, audit):
    module.time = lambda: wall_time
jwt.api_jwt.datetime = FixedDateTime


class RecoveryClock:
    def __init__(self):
        self.enabled = False
        self.now = 0.0
        self.waiting = None
        self.wake_at = None
        self.started_at = None
        self.completed_at = None

    def time(self):
        if self.started_at is None:
            self.started_at = self.now
        return self.now

    def loop(self):
        return self if self.enabled else asyncio.get_running_loop()

    async def sleep(self, delay):
        if not self.enabled:
            return await asyncio.sleep(delay)
        self.wake_at = self.now + delay
        if delay > 0:
            self.waiting = asyncio.get_running_loop().create_future()
            try:
                await self.waiting
            finally:
                self.waiting = None

    def advance(self, elapsed):
        self.now += elapsed
        if self.waiting and not self.waiting.done() and self.now >= self.wake_at:
            self.waiting.set_result(None)


clock = RecoveryClock()
identity.get_running_loop = lambda: clock.loop()
identity.sleep = lambda delay: clock.sleep(delay)


@app.middleware('http')
async def observe_recovery(request: Request, call_next):
    response = await call_next(request)
    if clock.enabled and request.url.path == '/api/v1/auth/forgot-password':
        clock.completed_at = clock.now
    return response


relay_messages = []
relay_declines = False
decline_details = 'playwright-private-relay-response'
operational_logs = []


class CaptureOperationalLog(logging.Handler):
    def emit(self, record):
        operational_logs.append(self.format(record))


logging.getLogger('maintenance.identity').addHandler(CaptureOperationalLog())


async def receive_mail(request):
    assert str(request.url) == os.environ['APP_EMAIL_RELAY_URL']
    assert request.headers['Authorization'] == f"Bearer {os.environ['APP_EMAIL_RELAY_TOKEN']}"
    relay_messages.append(json.loads(await request.aread()))
    return httpx.Response(503 if relay_declines else 202, text=decline_details if relay_declines else '')


email_relay.httpx = SimpleNamespace(
    AsyncClient=partial(httpx.AsyncClient, transport=httpx.MockTransport(receive_mail)),
    HTTPError=httpx.HTTPError,
)


def load_records(fac):
    selected = set(seed['scenarios'][fac])
    links = [link for link in seed['link_cases'] if link['id'] in selected]
    digests = {hashlib.sha256(link['token_input'].encode()).hexdigest()
               for link in links if link['state'] == 'expired'}
    assert digests <= {record['digest'] for record in seed['account_token']}
    passwords = {}
    with sqlite3.connect(os.environ['APP_DATABASE_PATH']) as database:
        database.execute('PRAGMA foreign_keys = ON')
        database.execute('DELETE FROM auth_session')
        for table in reversed(tables):
            database.execute(f'DELETE FROM {table}')
        for table in tables:
            for source in seed[table]:
                if source.get('id') not in selected and source.get('digest') not in digests:
                    continue
                record = dict(source)
                if table == 'account' and record['id'] in seed['test_setup']['generate_passwords_at_setup_for']:
                    password = secrets.token_urlsafe(24)
                    passwords[record['id']] = password
                    record['password_hash'] = hash_password(password)
                fields = ', '.join(record)
                values = ', '.join(f':{field}' for field in record)
                database.execute(f'INSERT INTO {table} ({fields}) VALUES ({values})', record)
    return passwords


control = APIRouter(prefix='/__playwright__/accounts')


@control.post('/seed/{fac}')
async def reseed(fac: str):
    global clock, relay_declines
    if clock.waiting and not clock.waiting.done():
        clock.advance(clock.wake_at - clock.now)
        await asyncio.sleep(0)
    clock = RecoveryClock()
    relay_declines = False
    relay_messages.clear()
    operational_logs.clear()
    return await asyncio.to_thread(load_records, fac)


@control.post('/relay/{mode}')
async def set_relay(mode: str):
    global relay_declines
    assert mode in ('accept', 'decline')
    relay_declines = mode == 'decline'
    return {'declines': relay_declines}


@control.get('/relay')
async def mail():
    return relay_messages


@control.get('/logs')
async def logs():
    return {'messages': operational_logs, 'relay_details': decline_details,
            'relay_credential': os.environ['APP_EMAIL_RELAY_TOKEN']}


@control.post('/clock')
async def control_clock(elapsed: float | None = None):
    if elapsed is None:
        clock.enabled = True
        clock.started_at = clock.completed_at = clock.wake_at = None
    else:
        clock.advance(elapsed)
    return clock_state()


@control.get('/clock')
def clock_state():
    return {'now': clock.now, 'started_at': clock.started_at, 'completed_at': clock.completed_at,
            'wake_at': clock.wake_at, 'waiting': clock.waiting is not None}


@control.get('/sessions')
def session_count(email: str):
    with sqlite3.connect(os.environ['APP_DATABASE_PATH']) as database:
        return database.execute('SELECT count(*) FROM auth_session JOIN account ON account_id = account.id '
                                'WHERE account.email = ?', (email,)).fetchone()[0]


app.include_router(control, include_in_schema=False)
