CREATE TABLE staff_profile (
    account_id TEXT PRIMARY KEY NOT NULL REFERENCES account(id),
    contact TEXT,
    skills TEXT NOT NULL DEFAULT '[]',
    responsibilities TEXT,
    available INTEGER CHECK (available IN (0, 1))
);

CREATE TABLE complaint_workflow (
    complaint_reference TEXT PRIMARY KEY NOT NULL REFERENCES complaint(reference),
    revision INTEGER NOT NULL CHECK (revision > 0),
    updated_at INTEGER NOT NULL
);

CREATE TABLE complaint_assignment (
    id TEXT PRIMARY KEY NOT NULL,
    complaint_reference TEXT NOT NULL REFERENCES complaint(reference),
    staff_id TEXT NOT NULL REFERENCES account(id),
    former_staff_id TEXT REFERENCES account(id),
    assigned_by TEXT NOT NULL REFERENCES account(id),
    assigned_at INTEGER NOT NULL,
    accepted_at INTEGER,
    declined_at INTEGER,
    decline_reason TEXT,
    ended_at INTEGER,
    CHECK (accepted_at IS NULL OR declined_at IS NULL),
    CHECK ((declined_at IS NULL) = (decline_reason IS NULL))
);

CREATE UNIQUE INDEX complaint_open_assignment
ON complaint_assignment (complaint_reference) WHERE ended_at IS NULL;

CREATE INDEX complaint_assignment_staff
ON complaint_assignment (staff_id, assigned_at);

CREATE TABLE complaint_resolution (
    id TEXT PRIMARY KEY NOT NULL,
    complaint_reference TEXT NOT NULL REFERENCES complaint(reference),
    assignment_id TEXT NOT NULL UNIQUE REFERENCES complaint_assignment(id),
    summary TEXT NOT NULL CHECK (length(trim(summary)) > 0),
    resolved_at INTEGER NOT NULL,
    response_expires_at INTEGER NOT NULL CHECK (response_expires_at > resolved_at),
    ended_at INTEGER,
    attachment_id TEXT UNIQUE REFERENCES attachment(id)
);

CREATE UNIQUE INDEX complaint_open_resolution
ON complaint_resolution (complaint_reference) WHERE ended_at IS NULL;

CREATE INDEX complaint_resolution_history
ON complaint_resolution (complaint_reference, resolved_at);

CREATE TABLE complaint_workflow_event (
    id TEXT PRIMARY KEY NOT NULL,
    complaint_reference TEXT NOT NULL REFERENCES complaint(reference),
    revision INTEGER NOT NULL,
    actor_id TEXT NOT NULL REFERENCES account(id),
    command TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    reason TEXT,
    note TEXT,
    note_shared INTEGER NOT NULL DEFAULT 0 CHECK (note_shared IN (0, 1)),
    UNIQUE (complaint_reference, revision)
);
