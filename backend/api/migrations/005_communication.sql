CREATE TABLE complaint_message (
    complaint_reference TEXT NOT NULL REFERENCES complaint(reference),
    id INTEGER NOT NULL CHECK (id > 0),
    sender_id TEXT NOT NULL REFERENCES account(id),
    text TEXT NOT NULL CHECK (length(trim(text)) BETWEEN 1 AND 4000),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (complaint_reference, id)
) WITHOUT ROWID;

ALTER TABLE notification_event RENAME TO notification_event_previous;

CREATE TABLE notification_event (
    id TEXT PRIMARY KEY NOT NULL,
    recipient_id TEXT REFERENCES account(id),
    complaint_reference TEXT NOT NULL REFERENCES complaint(reference),
    event_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER,
    audience TEXT,
    CHECK (
        (recipient_id IS NOT NULL AND audience IS NULL)
        OR (recipient_id IS NULL AND audience IS NOT NULL
            AND audience = 'admin' AND read_at IS NULL)
    ),
    UNIQUE (recipient_id, event_key)
);

INSERT INTO notification_event
    (id, recipient_id, complaint_reference, event_key, kind, created_at, read_at)
SELECT id, recipient_id, complaint_reference, event_key, kind, created_at,
       read_at
FROM notification_event_previous ORDER BY rowid;

DROP TABLE notification_event_previous;

CREATE INDEX notification_event_inbox
ON notification_event (recipient_id, created_at DESC, id DESC);

CREATE UNIQUE INDEX notification_event_admin_key
ON notification_event (event_key) WHERE audience = 'admin';

CREATE INDEX notification_event_admin_inbox
ON notification_event (audience, created_at DESC, id DESC);

CREATE TABLE notification_admin_read (
    event_id TEXT NOT NULL REFERENCES notification_event(id),
    account_id TEXT NOT NULL REFERENCES account(id),
    read_at INTEGER NOT NULL,
    PRIMARY KEY (event_id, account_id)
) WITHOUT ROWID;
