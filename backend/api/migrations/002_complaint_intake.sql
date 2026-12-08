CREATE TABLE maintenance_category (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
    active INTEGER NOT NULL CHECK (active IN (0, 1))
);

INSERT INTO maintenance_category (id, name, active) VALUES
    ('plumbing', 'Plumbing', 1),
    ('electrical', 'Electrical', 1),
    ('lifts-elevators', 'Lifts and elevators', 1),
    ('water-supply', 'Water supply', 1),
    ('cleaning-housekeeping', 'Cleaning and housekeeping', 1),
    ('security-maintenance', 'Security-related maintenance', 1),
    ('parking', 'Parking', 1),
    ('general-maintenance', 'General maintenance', 1);

CREATE TABLE maintenance_priority (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    target_seconds INTEGER NOT NULL
        CHECK (typeof(target_seconds) = 'integer' AND target_seconds > 0)
);

CREATE TABLE complaint (
    reference TEXT PRIMARY KEY NOT NULL,
    subject_id TEXT NOT NULL REFERENCES account(id),
    submitted_by TEXT NOT NULL REFERENCES account(id),
    unit_id TEXT NOT NULL REFERENCES unit(id),
    channel TEXT NOT NULL CHECK (channel IN ('Portal', 'Phone', 'In person')),
    title TEXT NOT NULL CHECK (length(trim(title)) > 0),
    description TEXT NOT NULL CHECK (length(trim(description)) > 0),
    location TEXT NOT NULL CHECK (length(trim(location)) > 0),
    category_id TEXT NOT NULL REFERENCES maintenance_category(id),
    category_name TEXT NOT NULL,
    priority_id TEXT NOT NULL REFERENCES maintenance_priority(id),
    priority_name TEXT NOT NULL,
    target_seconds INTEGER NOT NULL CHECK (target_seconds > 0),
    submitted_at INTEGER NOT NULL,
    due_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'Submitted' CHECK (length(trim(status)) > 0),
    CHECK ((channel = 'Portal') = (subject_id = submitted_by))
);

CREATE INDEX complaint_subject_newest
ON complaint (subject_id, submitted_at DESC, reference DESC);

CREATE INDEX complaint_newest ON complaint (submitted_at DESC, reference DESC);

CREATE TABLE complaint_history (
    id TEXT PRIMARY KEY NOT NULL,
    complaint_reference TEXT NOT NULL REFERENCES complaint(reference),
    actor_id TEXT NOT NULL REFERENCES account(id),
    from_status TEXT,
    to_status TEXT NOT NULL,
    occurred_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX complaint_initial_history
ON complaint_history (complaint_reference) WHERE from_status IS NULL;

CREATE INDEX complaint_history_timeline
ON complaint_history (complaint_reference, occurred_at, id);

CREATE TABLE complaint_retry (
    actor_id TEXT NOT NULL REFERENCES account(id),
    retry_key TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    complaint_reference TEXT NOT NULL UNIQUE REFERENCES complaint(reference),
    PRIMARY KEY (actor_id, retry_key)
);

CREATE TABLE notification_event (
    id TEXT PRIMARY KEY NOT NULL,
    recipient_id TEXT NOT NULL REFERENCES account(id),
    complaint_reference TEXT NOT NULL REFERENCES complaint(reference),
    event_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER,
    UNIQUE (recipient_id, event_key)
);

CREATE INDEX notification_event_inbox
ON notification_event (recipient_id, created_at DESC, id DESC);
