CREATE TABLE building (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0)
);

CREATE TABLE block (
    id TEXT PRIMARY KEY NOT NULL,
    building_id TEXT NOT NULL REFERENCES building(id),
    name TEXT NOT NULL COLLATE NOCASE CHECK (length(trim(name)) > 0),
    UNIQUE (building_id, name)
);

CREATE TABLE floor (
    id TEXT PRIMARY KEY NOT NULL,
    block_id TEXT NOT NULL REFERENCES block(id),
    number TEXT NOT NULL COLLATE NOCASE CHECK (length(trim(number)) > 0),
    UNIQUE (block_id, number)
);

CREATE TABLE unit (
    id TEXT PRIMARY KEY NOT NULL,
    floor_id TEXT NOT NULL REFERENCES floor(id),
    number TEXT NOT NULL COLLATE NOCASE CHECK (length(trim(number)) > 0),
    occupancy_state TEXT NOT NULL DEFAULT 'vacant'
        CHECK (occupancy_state IN ('vacant', 'occupied', 'unavailable')),
    UNIQUE (floor_id, number)
);

CREATE TABLE account (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    email TEXT NOT NULL UNIQUE CHECK (email = lower(trim(email))),
    role TEXT NOT NULL CHECK (role IN ('admin', 'staff', 'resident')),
    state TEXT NOT NULL CHECK (state IN ('invited', 'active', 'deactivated')),
    onboarding_approved INTEGER NOT NULL CHECK (onboarding_approved IN (0, 1)),
    password_hash TEXT,
    activated_at INTEGER,
    CHECK (role <> 'resident' OR onboarding_approved = 0),
    CHECK ((activated_at IS NULL) = (password_hash IS NULL)),
    CHECK (state <> 'active' OR (activated_at IS NOT NULL
           AND (role = 'resident' OR onboarding_approved = 1))),
    CHECK (state <> 'invited' OR activated_at IS NULL)
);

CREATE TABLE resident_occupancy (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES account(id),
    unit_id TEXT NOT NULL REFERENCES unit(id),
    verified_by TEXT NOT NULL REFERENCES account(id),
    verified_at INTEGER NOT NULL,
    ended_by TEXT REFERENCES account(id),
    ended_at INTEGER,
    CHECK ((ended_by IS NULL) = (ended_at IS NULL))
);

CREATE UNIQUE INDEX resident_current_occupancy
ON resident_occupancy (account_id) WHERE ended_at IS NULL;

CREATE INDEX unit_current_occupancy
ON resident_occupancy (unit_id) WHERE ended_at IS NULL;

CREATE TRIGGER verify_current_occupancy BEFORE INSERT ON resident_occupancy
WHEN NEW.ended_at IS NULL
BEGIN
    SELECT RAISE(ABORT, 'Current occupancy requires a resident and occupied unit')
    WHERE NOT EXISTS (SELECT 1 FROM account
                      WHERE id = NEW.account_id AND role = 'resident')
       OR NOT EXISTS (SELECT 1 FROM unit
                      WHERE id = NEW.unit_id AND occupancy_state = 'occupied');
END;

CREATE TRIGGER verify_changed_occupancy BEFORE UPDATE ON resident_occupancy
WHEN NEW.ended_at IS NULL
BEGIN
    SELECT RAISE(ABORT, 'Current occupancy requires a resident and occupied unit')
    WHERE NOT EXISTS (SELECT 1 FROM account
                      WHERE id = NEW.account_id AND role = 'resident')
       OR NOT EXISTS (SELECT 1 FROM unit
                      WHERE id = NEW.unit_id AND occupancy_state = 'occupied');
END;

CREATE TRIGGER retain_resident_role BEFORE UPDATE OF role ON account
WHEN NEW.role <> 'resident' AND EXISTS (
    SELECT 1 FROM resident_occupancy WHERE account_id = OLD.id AND ended_at IS NULL
)
BEGIN
    SELECT RAISE(ABORT, 'Account has current resident occupancy');
END;

CREATE TRIGGER retain_verified_occupancy BEFORE UPDATE OF occupancy_state ON unit
WHEN NEW.occupancy_state <> 'occupied' AND EXISTS (
    SELECT 1 FROM resident_occupancy WHERE unit_id = OLD.id AND ended_at IS NULL
)
BEGIN
    SELECT RAISE(ABORT, 'Unit has verified occupants');
END;

CREATE TABLE auth_session (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES account(id),
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
);

CREATE INDEX auth_session_account ON auth_session (account_id);

CREATE TABLE account_token (
    digest TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES account(id),
    purpose TEXT NOT NULL CHECK (purpose IN ('activation', 'password_reset')),
    expires_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX one_token_per_purpose ON account_token (account_id, purpose);

CREATE TABLE audit_entry (
    id TEXT PRIMARY KEY NOT NULL,
    actor_id TEXT NOT NULL REFERENCES account(id),
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    details TEXT NOT NULL
);

CREATE INDEX audit_entry_target ON audit_entry (target_type, target_id);

CREATE VIEW account_identity AS
SELECT account.*, occupancy.id AS occupancy_id, occupancy.unit_id,
       occupancy.verified_by, occupancy.verified_at
FROM account LEFT JOIN resident_occupancy AS occupancy
ON occupancy.account_id = account.id AND account.role = 'resident'
   AND occupancy.ended_at IS NULL AND EXISTS (
       SELECT 1 FROM unit WHERE id = occupancy.unit_id AND occupancy_state = 'occupied'
   );

CREATE VIEW unit_path AS
SELECT unit.id, unit.number, unit.occupancy_state, floor.id AS floor_id,
       floor.number AS floor_number, block.id AS block_id,
       block.name AS block_name, building.id AS building_id,
       building.name AS building_name
FROM unit JOIN floor ON floor.id = unit.floor_id
JOIN block ON block.id = floor.block_id
JOIN building ON building.id = block.building_id;
