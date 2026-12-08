CREATE TABLE attachment (
    id TEXT PRIMARY KEY NOT NULL,
    complaint_reference TEXT NOT NULL REFERENCES complaint(reference),
    uploaded_by TEXT NOT NULL REFERENCES account(id),
    file_key TEXT NOT NULL UNIQUE CHECK (
        length(file_key) = 32 AND file_key NOT GLOB '*[^0-9a-f]*'
    ),
    filename TEXT NOT NULL,
    media_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    purpose TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private'
        CHECK (visibility IN ('private', 'complaint')),
    created_at INTEGER NOT NULL
);

CREATE INDEX attachment_complaint ON attachment (complaint_reference);
