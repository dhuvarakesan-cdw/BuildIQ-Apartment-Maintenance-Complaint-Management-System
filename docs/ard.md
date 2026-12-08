# Architecture Requirements Document (ARD)

## Document Metadata

- **Product/Application:** Apartment Maintenance & Complaint Management System
- **Document ID:** ARD-AMCMS
- **Version:** 0.1
- **Status:** Draft
- **Architecture Owner:** TBD — ARC-OQ-001
- **Contributors:** TBD — ARC-OQ-001
- **Last Updated:** TBD — ARC-OQ-001
- **Reference PRD:** `PRD.md` (PRD-AMCMS)

---

## 1. Architecture Summary

Deploy a React and TypeScript web application, a modular Python FastAPI REST API, and a separately supervised Python scheduler on one Linux host using Docker Compose. SQLite is the system of record. Attachments reside on private persistent storage and are served only through the authorized API. The application verifies credentials for all three roles, issues revocable JWT sessions, and uses an agency-approved email relay for activation and password recovery. Complaint events write their in-app notifications in the same transaction; browsers poll for updates and the scheduler records time-based alerts and review flags.

This design serves one community without requiring a message broker or a separate database service. It is portable between agency-managed and cloud Linux hosting, but it is not highly available: host loss requires recovery from an off-host backup. Live resident records must not be processed until agency approval covers accessibility, privacy, records retention, hosting, and operational controls, including the proposed upload model without malware scanning.

## 2. Architecture Drivers

- PRD-FR-001, PRD-FR-002 — Verified invitations, effective session revocation, and administrator-managed property and occupancy records.
- PRD-FR-003, PRD-FR-004 — One intake queue for portal and assisted requests, unique references, safe retries, attachments, and configurable categories and priorities.
- PRD-FR-005 through PRD-FR-008 — Role-controlled assignments and complaint transitions with durable history, resident review, and deadlines that continue while on hold.
- PRD-FR-009, PRD-FR-010 — Scoped messaging, in-app notifications, overdue alerts, and role dashboards derived from authoritative workflow records.
- PRD-FR-011, PRD-FR-012 — Preserve the history needed for later feedback and reporting without adding those features to launch.
- PRD-NFR-001 — Server-side role, record, and attachment isolation across reads, writes, downloads, and summaries.
- PRD-NFR-002, PRD-NFR-003, PRD-NFR-004 — Agency-approved accessibility, privacy, records retention, and production hosting and operational controls.
- PRD-NFR-005 — Measured browser update and notification delays under representative first-community usage.
- CON-001, CON-002 — Mandated stack, one-community launch, and no committed budget or date.
- CON-003, CON-004 — Agency launch gates; retain assisted channels and keep emergency response outside the portal.

## 3. Architecture Principles

1. Enforce access and workflow rules at the API and commit the business record, history, and directly triggered notifications together.
2. Keep launch operations simple without treating local persistence as protection from host loss; validate recovery and update delays before go-live.
3. Reuse established repository and platform patterns where appropriate.
4. Keep presentation, orchestration, domain, integration, and persistence concerns separated.

## 4. System Context

### 4.1 Actors

- **Apartment administrator** — Verifies occupancy; manages property, accounts, categories, priorities, and staff; records assisted complaints; triages and assigns work; reviews deadlines, disputes, and no-response closure cases.
- **Resident** — Activates a verified account; submits and tracks their own complaints, including those logged on their behalf; exchanges messages; confirms closure or requests more work.
- **Maintenance staff** — Accepts or declines assignments, records authorized progress and work evidence, and documents resolution.
- **Agency reviewers and operators** — Approve launch controls and operate or designate infrastructure, recovery, and monitoring responsibilities.
- **Emergency contacts** — Displayed as agency-approved guidance. The system does not dispatch or integrate with emergency responders.

### 4.2 External Systems

| ID | System | Purpose | Interface | Owner |
|---|---|---|---|---|
| EXT-001 | Agency-approved email relay | Deliver account activation and password-reset links; complaint alerts remain in-app | Relay submission; protocol/provider TBD — ARC-OQ-003 | Agency-designated email operator; named owner TBD — ARC-OQ-003 |
| EXT-002 | Approved off-host backup destination | Store encrypted, consistent database-and-file recovery sets | File transfer and retrieval; mechanism TBD — ARC-OQ-002 | Agency-designated infrastructure operator; named owner TBD — ARC-OQ-002 |
| EXT-003 | Production monitoring destination | Receive sanitized operational telemetry and route alerts | Portable logs and metrics; transport and destination TBD — ARC-OQ-004 | Agency-designated operations team; named owner TBD — ARC-OQ-004 |

## 5. Technology Stack

| Layer | Technology | Version/Constraint | Rationale |
|---|---|---|---|
| Frontend | React, TypeScript, CSS or Material UI | Use the repository-supported React stack; UI selection and exact supported versions TBD — ARC-OQ-005 | Standard web stack for all three role experiences. |
| Backend | Python FastAPI, REST | Use the repository-supported FastAPI stack; exact versions TBD — ARC-OQ-005 | Modular API and a server-side enforcement point for workflow and access. |
| Authentication | Application-managed credentials and JWT sessions | Server-side account and session checks on protected requests; token settings TBD — ARC-OQ-003 | Supports all three roles and effective logout and deactivation. |
| Data | SQLite and private local attachment storage | Persistent encrypted host storage; exact SQLite version TBD — ARC-OQ-005 | Fits the single-host launch; keeps file bodies out of SQLite. |
| Background processing | Separately supervised Python scheduler | On the same host as the API; cadence TBD — ARC-OQ-006 | Runs time-based work independently of web requests. |
| Hosting | Linux and Docker Compose | Portable between agency-managed and cloud Linux hosts; production platform TBD — ARC-OQ-002 | Same deployment model for isolated test, staging, and production. |

## 6. Logical Architecture

### 6.1 Components

#### COMP-001 — Web Application

- **Responsibility:** Present role workflows, accessible forms and status updates, approved emergency guidance, dashboards, and in-app notifications.
- **Inputs:** User actions and scoped REST responses.
- **Outputs:** REST requests and browser views; polls for complaint updates and notifications.
- **Dependencies:** COMP-002 through COMP-005 via the API; no direct access to storage.
- **Repository Area:** `TBD` — ARC-OQ-005.

#### COMP-002 — Identity and Property Module

- **Responsibility:** Verify credentials and sessions; manage accounts, invitations, recovery, roles, property hierarchy, and verified occupancy.
- **Inputs:** Credentials, invitation and recovery tokens, administrator commands, and session checks.
- **Outputs:** Revocable JWT sessions, authorization context, property records, and relay submissions.
- **Dependencies:** COMP-007, EXT-001.
- **Repository Area:** `TBD` — ARC-OQ-005.

#### COMP-003 — Complaint and Maintenance Module

- **Responsibility:** Validate and deduplicate intake, steward configuration and staff profiles, enforce assignment and status transitions, and manage deadlines, review, and closure.
- **Inputs:** Authorized submission, triage, work, sharing, and closure commands; priority and response-window settings.
- **Outputs:** Complaint references and state, assignment and status histories, work records, resolution summaries, and notification records.
- **Dependencies:** COMP-002, COMP-004, COMP-005, COMP-007.
- **Repository Area:** `TBD` — ARC-OQ-005.

#### COMP-004 — Attachment Module

- **Responsibility:** Validate upload types and limits, store bytes privately, and enforce complaint and attachment visibility on downloads.
- **Inputs:** Upload streams, complaint context, visibility commands, and authorized download requests.
- **Outputs:** File disposition and metadata; authorized downloads from private storage.
- **Dependencies:** COMP-002 authorization context, COMP-003 complaint policy, COMP-007.
- **Repository Area:** `TBD` — ARC-OQ-005.

#### COMP-005 — Communication and Read Models

- **Responsibility:** Manage complaint threads and notification inboxes; calculate scoped role dashboards. Reserve later-phase reporting for FEAT-006.
- **Inputs:** Authorized messages and filters, committed workflow data, and notification records.
- **Outputs:** Complaint threads, inbox updates, dashboard totals, and recent activity.
- **Dependencies:** COMP-002 authorization context, COMP-003 workflow data and policy, COMP-007.
- **Repository Area:** `TBD` — ARC-OQ-005.

#### COMP-006 — Scheduler

- **Responsibility:** Detect overdue active complaints and expired resident response windows; record alerts and flags without closing complaints automatically.
- **Inputs:** Current persisted status, due times, response windows, and scheduled wakeups.
- **Outputs:** Durable overdue alerts, administrator review flags, and operational job health signals.
- **Dependencies:** COMP-003 workflow rules, COMP-005 notification persistence, COMP-007.
- **Repository Area:** `TBD` — ARC-OQ-005.

#### COMP-007 — Persistence and Recovery

- **Responsibility:** Manage SQLite transactions and migrations, private file persistence, recovery-set creation, and restore verification.
- **Inputs:** Record mutations and queries, validated file writes, and backup and restore operations.
- **Outputs:** Durable state and history, file bytes, and verified database-and-file recovery sets.
- **Dependencies:** Agency-encrypted persistent Linux storage, EXT-002.
- **Repository Area:** `TBD` — ARC-OQ-005.

### 6.2 Data Flow

1. An administrator verifies occupancy and links a resident to a unit. COMP-002 issues a one-time activation link through EXT-001; after activation and sign-in, each protected call checks both account and session state.
2. COMP-003 receives a resident or assisted complaint, validates its scope and fields, and records the reference, subject resident, submitting actor, timestamp, deadline, intake history, and confirmation notification together. A retry of the same submission returns the same complaint under the approved duplicate policy.
3. COMP-004 validates uploads and stores them outside the public web root. Attachment metadata exposes a download only after storage succeeds. A download rechecks current complaint and file permissions; staff notes and evidence are private unless explicitly shared.
4. COMP-003 enforces transition permissions and records state, assignment history, required reasons, audit entries, and user notifications atomically. A staff decline is not a complaint rejection. A resident request for more work returns the same complaint to Under Review with its prior history and deadline intact unless an administrator explicitly overrides the deadline with a reason.
5. COMP-001 polls scoped views. COMP-006 checks current complaint state before writing overdue alerts or no-response flags and avoids duplicates on repeated checks or restarts. Manual closure records an administrator's reason; an elapsed response window does not close the complaint.
6. Operators create a consistent recovery set covering SQLite and its referenced files, transfer it off-host, and rehearse restoring it to a replacement host before go-live.

## 7. Architecture Decisions

### ARD-DEC-001 — Single-Host Modular Deployment

- **Status:** Accepted
- **Related Requirements:** PRD-NFR-004, PRD-NFR-005, CON-001, CON-002

**Decision**

Use one modular FastAPI application and a separately supervised Python scheduler, sharing SQLite and private local attachment storage. Deploy with versioned Docker Compose configuration on portable Linux with isolated test, staging, and production configuration and data.

**Rationale**

The topology fits one community and keeps the program independent of a hosting provider until the agency selects one.

**Consequences**

- Keep database writes short and validate API and scheduler contention under load. Host loss affects both services and requires replacement-host recovery.

**Alternatives Considered**

- Embedded scheduler and operating-system-launched jobs were not selected; the scheduler has its own supervised process lifecycle.

### ARD-DEC-002 — Local Identity and Revocable Sessions

- **Status:** Accepted
- **Related Requirements:** PRD-FR-001, PRD-FR-002, PRD-NFR-001, PRD-NFR-003

**Decision**

The application verifies credentials for all roles, validates session and account state on protected requests, and sends activation and password-reset links via an agency-approved relay.

**Rationale**

The application can link invitations to verified occupancy and enforce effective logout and deactivation across the API.

**Consequences**

- The application owns credential and session lifecycle security. Relay failure can delay account activation or recovery but does not prevent complaint updates for signed-in users.

**Alternatives Considered**

- Agency identity federation and manual delivery were not selected for launch.

### ARD-DEC-003 — Transactional Notifications and Polling

- **Status:** Accepted
- **Related Requirements:** PRD-FR-007, PRD-FR-008, PRD-FR-009, PRD-FR-010, PRD-NFR-005

**Decision**

Record notifications for submission, assignment, and status changes in the same database transaction as the action. Poll for scoped complaint and inbox updates. Use the scheduler for overdue alerts and expired-response review flags.

**Rationale**

A committed user action and its notification cannot diverge because of a separate delivery step, and polling avoids maintaining a push channel.

**Consequences**

- Browser latency depends on polling cadence and load; time-based alerts also depend on scheduler cadence and health. Establish and retest both limits under representative load.

**Alternatives Considered**

- Server-sent events and generating all notifications asynchronously were not selected.

### ARD-DEC-004 — Private Local Files and Consistent Recovery

- **Status:** Accepted, subject to agency approval for production use without malware scanning
- **Related Requirements:** PRD-FR-003, PRD-FR-006, PRD-NFR-001, PRD-NFR-003, PRD-NFR-004

**Decision**

Validate upload types and limits and serve files from private local storage without malware scanning. Use agency-managed encryption for persistent storage and backups, with keys outside the application. Back up SQLite and attachments as one consistent set to an approved off-host destination. Revert to a previous image only when stored data remains compatible; otherwise pause writes and obtain approval before restoring a verified pre-release set after assessing data loss.

**Rationale**

This preserves the required local storage model while protecting recovery against a host failure or an incompatible change.

**Consequences**

- Type and size validation do not detect malware. If the agency does not approve the no-scan model, change the design before production use. Incompatible rollback can discard post-backup changes and requires explicit review of that loss.

**Alternatives Considered**

- Scanner quarantine, external inspection, and independently scheduled database and file backups were not selected.

### ARD-DEC-005 — Transactional Restricted Audit Trail

- **Status:** Accepted
- **Related Requirements:** PRD-FR-001, PRD-FR-002, PRD-FR-005, PRD-FR-006, PRD-FR-007, PRD-FR-008, PRD-NFR-003

**Decision**

Keep restricted records of account administration, occupancy changes, and complaint decisions in SQLite. Write the audit entry in the transaction that changes the record and retain it under agency policy. Keep audit data out of ordinary telemetry.

**Rationale**

The audit trail describes committed actions without depending on an external audit service.

**Consequences**

- Audit durability depends on SQLite recovery. An application-restricted trail is not independent evidence against privileged host tampering.

**Alternatives Considered**

- Forwarding to an external audit service was not selected.

### ARD-DEC-006 — Launch Cutover and Verification

- **Status:** Accepted
- **Related Requirements:** PRD-FR-002, PRD-FR-003, PRD-NFR-002, PRD-NFR-004, PRD-NFR-005

**Decision**

Load verified first-community records through administrator screens, not an import pipeline. Use portable telemetry pending agency selection of destination and routing. Use representative load and restore drills to establish achievable limits, then retest against agreed limits. Require the release checks in Section 14.

**Rationale**

The initial rollout uses the normal validation and audit paths and sets operating thresholds from measured behavior rather than unsupported estimates.

**Consequences**

- Cutover requires manual verification and entry. Measurement, retesting, and agency sign-off must precede go-live.

**Alternatives Considered**

- One-time import, a monitoring-platform commitment before agency selection, and fixed thresholds before measurement were not selected.

## 8. API and Integration Architecture

Route groups and protocol details below are proposed contracts (assumption). Exact paths, payloads, and repository conventions are resolved under ARC-OQ-005. Use versioned REST contracts documented in FastAPI OpenAPI. Return field-level validation errors, distinguish missing authentication from forbidden actions, and do not disclose records outside the caller's scope. A write conflict must leave the business record unchanged and let the client refresh before retrying.

### ARD-API-001 — Identity and Property

- **Type:** REST
- **Operation/Topic:** `/api/v1/auth/*`, `/api/v1/admin/accounts/*`, `/api/v1/admin/property/*`
- **Provider:** COMP-002
- **Consumers:** COMP-001
- **Authentication:** Credentials or purpose-bound token for permitted public operations; JWT plus server-side session and role checks otherwise.
- **Versioning:** REST major version and OpenAPI contract.

**Request/Input Contract**

Credentials; activation or reset tokens; account, role, unit, hierarchy, and occupancy commands.

**Response/Output Contract**

Session result, account or property representation, or neutral recovery acknowledgement.

**Error Handling**

Reject expired or consumed tokens without changing state. Keep recovery responses neutral. Logout and deactivation invalidate the relevant sessions server-side.

### ARD-API-002 — Complaints and Workflow

- **Type:** REST
- **Operation/Topic:** `/api/v1/complaints/*`, `/api/v1/admin/maintenance/*`
- **Provider:** COMP-003
- **Consumers:** COMP-001
- **Authentication:** JWT plus session, role, record scope, and transition authorization.
- **Versioning:** REST major version and OpenAPI contract.

**Request/Input Contract**

Intake fields and retry identifier; resident identity for authorized assisted intake; category, priority and staff configuration; assignment, progress, deadline, sharing, and closure commands with reasons where required.

**Response/Output Contract**

Reference, scoped complaint representation and history, or committed command result.

**Error Handling**

Replaying the same authorized submission returns its existing reference. A conflicting reuse of a retry identifier does not overwrite the original. Reject stale or invalid transitions without partial history or notification writes. Broader duplicate policy is TBD — ARC-OQ-007.

### ARD-API-003 — Attachment Upload and Download

- **Type:** REST
- **Operation/Topic:** `/api/v1/complaints/{id}/attachments`, `/api/v1/attachments/{id}`
- **Provider:** COMP-004
- **Consumers:** COMP-001
- **Authentication:** JWT plus current complaint scope and attachment visibility checks.
- **Versioning:** REST major version and OpenAPI contract.

**Request/Input Contract**

Multipart upload and intended attachment purpose, or an opaque attachment identifier for download.

**Response/Output Contract**

Authorized attachment metadata or file bytes; never a storage path.

**Error Handling**

Reject invalid, oversize, or failed uploads without making them available. Return no file bytes for inaccessible or missing attachments. File limits and failure-handling details are TBD — ARC-OQ-008.

### ARD-API-004 — Threads, Inbox, and Dashboards

- **Type:** REST
- **Operation/Topic:** `/api/v1/complaints/{id}/messages`, `/api/v1/notifications/*`, `/api/v1/dashboard`
- **Provider:** COMP-005
- **Consumers:** COMP-001
- **Authentication:** JWT plus server-side session, role, and record scope checks.
- **Versioning:** REST major version and OpenAPI contract.

**Request/Input Contract**

Message body, authorized complaint identifier, and supported read filters or pagination parameters.

**Response/Output Contract**

Scoped messages with sender and timestamp, in-app notifications, and role-specific counts and recent activity.

**Error Handling**

Failed message writes do not appear in the thread. Polling is read-only; transient failures may be retried without replaying a mutation. Inbox links never bypass current complaint access rules.

### ARD-API-005 — Account Email Handoff

- **Type:** Queue (logical handoff; relay transport TBD — ARC-OQ-003)
- **Operation/Topic:** `activation email`, `password-reset email`
- **Provider:** EXT-001 receives a submission from COMP-002.
- **Consumers:** Invited residents and users requesting password recovery.
- **Authentication:** Agency-approved relay credentials; links use purpose-bound, single-use tokens.
- **Versioning:** Relay contract tracked in integration configuration; provider settings TBD — ARC-OQ-003.

**Request/Input Contract**

Recipient, message template, and activation or reset link; no complaint content.

**Response/Output Contract**

Relay acceptance or failure; acceptance is not proof of delivery.

**Error Handling**

Report operational failures without logging addresses or token links. The retry and reissue policy is TBD — ARC-OQ-003; expired, superseded, or consumed links cannot grant access.

### ARD-API-006 — Off-Host Backup and Restore

- **Type:** File
- **Operation/Topic:** `publish and retrieve verified recovery set`
- **Provider:** COMP-007 produces the set; EXT-002 stores it.
- **Consumers:** Authorized backup and recovery operators.
- **Authentication:** Agency-approved service and operator access, separate from application user roles.
- **Versioning:** Record schema, file layout, and compatible application release with each set; transfer mechanism TBD — ARC-OQ-002.

**Request/Input Contract**

Consistent SQLite snapshot, referenced attachments, and a manifest that permits integrity verification.

**Response/Output Contract**

Verified off-host set and operational result, or failure; restore uses only a complete and verified compatible set.

**Error Handling**

Do not mark partial sets recoverable. Report failures and retain prior valid sets under agency policy.

## 9. Data Architecture

Classifications below are proposed (assumption) pending agency confirmation. Retention, disposition, and backup expiry rules are TBD — ARC-OQ-002. Workflow history, restricted audit, and operational telemetry have distinct access rules.

| ID | Entity | Purpose | System of Record | Classification | Retention | Key Relationships |
|---|---|---|---|---|---|---|
| DATA-001 | Accounts, credentials, sessions, invitations | Identity, role, activation, recovery, and revocation | SQLite | Restricted | TBD — ARC-OQ-002; token validity TBD — ARC-OQ-003 | Account → role, sessions, and verified occupancy where applicable |
| DATA-002 | Property and occupancy | Locate units and record verified associations | SQLite | Confidential | TBD — ARC-OQ-002 | Building → block → floor → unit → resident association |
| DATA-003 | Complaints, categories, priorities, and deadline history | Authoritative queue and service timing | SQLite | Confidential | TBD — ARC-OQ-002 | Complaint → reporting resident, intake actor, location, category, priority, and due-date history |
| DATA-004 | Staff, assignments, status history, and work records | Assignment accountability and resolution history | SQLite | Confidential | TBD — ARC-OQ-002 | Complaint → assignments, transitions, notes, resolution records; assignment → staff |
| DATA-005 | Attachments | Intake documents and evidence | SQLite metadata; private local file bytes | Restricted | TBD — ARC-OQ-002 | Attachment → complaint or work record; metadata records file key and visibility |
| DATA-006 | Messages, notifications, and review flags | Complaint communication and action prompts | SQLite | Confidential | TBD — ARC-OQ-002 | Message → complaint and sender; notification or flag → recipient or role and triggering event |
| DATA-007 | Administrative audit | Restricted record of committed administrative and complaint decisions | SQLite | Restricted | TBD — ARC-OQ-002 | Entry → actor, action, affected record, timestamp, and policy-approved change details |
| DATA-008 | Recovery sets | Host-loss recovery and compatible pre-release restore point | EXT-002 for recovery copies; not the live source of truth | Restricted | TBD — ARC-OQ-002 | Consistent SQLite snapshot → referenced private files and version manifest |

### Data Migration

- **Required:** No legacy migration or automated data import for launch. Versioned SQLite schema migrations remain part of application deployment.
- **Approach:** Administrators enter verified property, occupancy, and staff records through normal screens. Only outstanding complaints approved for cutover are entered through the normal workflow. Verification and selection ownership are tracked in ARC-OQ-009. Do not use imported historical data to establish the pre-launch baseline.

## 10. Security Architecture

### ARD-SEC-001 — Identity and Record Isolation

- **Related Requirements:** PRD-FR-001, PRD-FR-002, PRD-FR-005, PRD-FR-009, PRD-NFR-001, PRD-NFR-003

The implementation must:

- Verify credentials with secure password hashing and validate signed JWTs, session validity, and account status on protected requests. Require verified occupancy before resident activation. Use expiring, purpose-bound, single-use activation and reset links.
- Apply role and object permissions to mutations, reads, messages, dashboards, and file requests. Residents see only their own complaint records; staff access is governed by current or approved historical assignment scope. Limit resident-visible staff details to the approved fields.

The implementation must not:

- Trust browser routing, client-supplied actor identity, a stored token alone, or possession of a record identifier as authorization.

### ARD-SEC-002 — Private Attachments, Audit, and Data Protection

- **Related Requirements:** PRD-FR-003, PRD-FR-006, PRD-FR-007, PRD-FR-008, PRD-NFR-001, PRD-NFR-003, PRD-NFR-004

The implementation must:

- Validate file type and size, store files outside public paths, and use authorized download responses. Default work notes and completion evidence to private; log explicit sharing and complaint decisions in the restricted audit trail.
- Keep database and file storage and backups under agency-managed encryption. Apply the approved privacy, retention, and disposition controls to live records and recovery copies. Use the no-malware-scan model in production only with agency approval.

The implementation must not:

- Publish file paths, expose private evidence through adjacent records or notification payloads, or copy complaint or account content into operational telemetry.

### ARD-SEC-003 — Public-Sector Approval and Release Assurance

- **Related Requirements:** PRD-NFR-002, PRD-NFR-003, PRD-NFR-004

The implementation must:

- Obtain agency approval for accessibility, privacy, records retention, hosting, and operational controls before go-live. Provide evidence for all role workflows, including forms, validation errors, status updates, and dashboards; obtain hosting approval before processing live resident data.
- Apply the release security checks in Section 14 and document any agency-approved exceptions.

The implementation must not:

- Treat an unconfirmed standard as satisfied, or release with unresolved High or Critical findings without agency approval.

### Security Controls

- **Authentication:** Application-managed password verification and revocable JWT sessions. Account and session checks apply immediately on protected requests after logout or deactivation. Session and recovery configuration is TBD — ARC-OQ-003.
- **Authorization:** Server-side checks for role, complaint ownership, assignment scope, transition, and file visibility. Deny by default. Resolve historical staff access and resident-facing profile fields under ARC-OQ-007.
- **Secrets Management:** Supply environment-specific secrets at deployment from an agency-approved source. Keep JWT signing material, relay credentials, storage credentials, and encryption keys out of source control, images, and logs. Custody and rotation procedures are TBD — ARC-OQ-002 and ARC-OQ-003.
- **Encryption:** Use TLS for browser and external traffic; use agency-managed encryption at rest for the database, local files, and backups. Keep at-rest keys outside the application.
- **Audit Logging:** Transactional and restricted SQLite audit entries for account administration, occupancy changes, and complaint decisions. Review access and disposition under the agency retention policy.
- **Dependency/CVE Scanning:** Scan dependencies and secrets for each release candidate. Unresolved High or Critical security findings block release unless the agency approves an exception.
- **SBOM:** Required for each release; format and delivery details TBD — ARC-OQ-005.

## 11. Reliability, Performance, and Scalability

Use representative load and restore drills to establish achievable limits, agree the acceptance thresholds with the owners in ARC-OQ-002 and ARC-OQ-006, and repeat the tests against those limits before go-live. An unagreed limit is not a passing result. Scale within one host at launch; do not assume horizontal write scaling or automatic failover.

### ARD-OPS-001 — Browser Update Timeliness

- **Target:** TBD maximum agreed delay and measurement percentile, if applicable, from committed status change to visible status and in-app notification in an open browser; independent measurements for status and inbox — ARC-OQ-006.
- **Validation Method:** Drive representative concurrent role activity and time each observation through the configured poll interval. Re-run under the agreed load and compare both measurements with the accepted limits.

### ARD-OPS-002 — Scheduled Alert and Review Timeliness

- **Target:** TBD maximum delay from an active complaint's due time to its overdue alert, and from a resolved complaint's response-window expiry to its review flag — ARC-OQ-006.
- **Validation Method:** Use known due times for active, On Hold, resolved, and reopened complaints. Measure persisted alert and flag delays; verify recovery after restart and no duplicate records for the same triggering occurrence. Verify no automatic closure.

### ARD-OPS-003 — Replacement-Host Recovery

- **Target:** TBD recovery point objective (maximum elapsed data loss) and recovery time objective (maximum downtime to usable service) — ARC-OQ-002.
- **Validation Method:** Simulate loss of the host, restore a verified off-host set on a replacement Linux host, measure recovered data age and time to usable service, and reconcile database references, file integrity, and access controls. Repeat against agreed limits before go-live.

### ARD-OPS-004 — SQLite Write Contention

- **Target:** TBD representative workload, write response-time limit, and acceptable contention-related failure rate — ARC-OQ-006. Concurrent operations must not duplicate a complaint reference, lose committed history, or partially commit a transition.
- **Validation Method:** Exercise API writes and scheduler scans concurrently; measure write latency and contention failures and reconcile state, history, audit, and notifications against successful commands.

## 12. Observability

- **Logging:** Structured API, scheduler, and backup operation logs with timestamps, component, outcome, and opaque correlation identifiers. Keep restricted audit in SQLite, separate from operational logs.
- **Metrics:** Capture API availability, response latency and error rates, SQLite write contention, scheduler run age and failures, due-to-alert delay, and backup freshness and results.
- **Tracing:** Correlate requests and background runs through portable identifiers. Production tracing support and transport are TBD — ARC-OQ-004.
- **Alerting:** Cover service outages, stale or failed scheduler runs, and stale or failed backups. Agency operations selects destination, thresholds, and routing — ARC-OQ-004.
- **Sensitive Data Restrictions:** Exclude complaint text, work notes, messages, file contents, personal details, credentials, JWTs, and activation or recovery links from logs, metrics, and traces.

## 13. Deployment Architecture

- **Environments:** Local development plus isolated test, staging, and production. Keep databases, attachment volumes, configuration, and credentials separate; use synthetic or agency-approved test data outside production.
- **Deployment Model:** Docker Compose on one Linux host per deployed environment with the browser-facing web/API services and separately supervised scheduler. Persist SQLite and files on agency-encrypted storage, not in container writable layers. Off-host backups are independent of the application host.
- **Configuration Management:** Version Compose definitions and non-secret settings. Supply secrets and environment-specific values at deployment. Coordinate schema migrations with both API and scheduler so incompatible writers do not run together.
- **Rollback:** Verify a pre-release recovery set for schema or file-layout changes. Revert images only if the prior version can use the current data. Otherwise pause writers, assess changes since backup, and restore the verified pre-release database and files only after approval. Validate the restored service before reopening it to writes.
- **Infrastructure as Code:** Use versioned, host-portable Docker Compose deployment automation. Platform-specific host provisioning, encryption, and storage integration are TBD — ARC-OQ-002.

## 14. Testing Architecture

Required test levels:

- **Unit tests:** Transition and permission matrices, due dates including hold and reopened cases, resident response windows, duplicate policy, and count rules.
- **Integration tests:** SQLite transaction boundaries, session revocation, audit consistency, attachment validation and visibility, relay failure handling, scheduler restart and deduplication, and backup/restore integrity.
- **Contract tests:** REST request, response, error, and retry semantics; email relay handoff and recovery-set verification against approved integrations.
- **End-to-end tests:** Activation, resident and assisted intake, assignment decline and reassignment, private evidence and explicit sharing, resident closure and more-work requests, manual no-response closure, role dashboards, and accessibility of each role's workflows.
- **Security tests:** Unauthenticated, deactivated, and signed-out sessions; cross-resident and unrelated staff access; direct API and file isolation; secret and dependency scans; log redaction.
- **Performance tests, where applicable:** Representative polling and concurrent workflow writes, scheduled alert timing, and replacement-host restore drills. Repeat against agreed measurable limits before go-live.

Minimum quality expectations:

- **Coverage Threshold:** Critical workflows and access rules must have test coverage, including denied actions; no numeric minimum was agreed. Use a traceable checklist linking critical paths and authorization cases to passing tests.
- **Blocking Security Severity:** Unresolved High or Critical findings block release unless agency-approved; release SBOM and dependency and secret scans are required.
- **Required Build/Lint Checks:** Frontend and backend build and lint checks must pass. Exact repository commands and tools are TBD — ARC-OQ-005.

## 15. Architecture Constraints

- ARC-CON-001 — Follow the mandated stack in Section 5: React and TypeScript with CSS or Material UI, Python FastAPI REST, SQLite, JWT sessions, local file storage, and Python scheduled jobs.
- ARC-CON-002 — Launch for one community on a Linux single-host topology managed with Docker Compose. No launch budget or date is committed; sequence after estimation and agency review.
- ARC-CON-003 — Agency approval of accessibility, privacy, records retention, hosting, and operational controls is a launch prerequisite. This includes encrypted persistent storage and backups, the local attachment model without malware scanning, and off-host recoverability. If the approved controls differ from this design, resolve the conflict before processing live resident data.
- ARC-CON-004 — Keep assisted intake in the same queue; provide approved emergency contacts without creating a dispatch or emergency-response workflow.
- ARC-CON-005 — Keep ratings, service feedback, detailed reports, and other deferred features out of launch deployment scope. Preserve the source records needed for later phases under approved retention rules.
- ARC-CON-006 — Deliver account activation and recovery through the approved relay; use in-app complaint notifications rather than introducing an external complaint-notification channel.

## 16. Risks and Trade-offs

| ID | Risk/Trade-off | Impact | Mitigation |
|---|---|---|---|
| ARC-RISK-001 | One host and SQLite serialize writes and share a failure domain. | Contention can slow updates; a host outage interrupts the service. | Validate concurrent writes, keep transactions short, and validate off-host recovery on a replacement host. |
| ARC-RISK-002 | Type and size validation do not detect malware. | An authorized user could receive a harmful file. | Restrict allowed formats and sizes, avoid inline execution of uploaded documents, require agency acceptance, and redesign if scanning is mandated. |
| ARC-RISK-003 | Polling and scheduled checks introduce delay and can mask a stalled scheduler. | Residents or administrators may see updates late. | Measure both timing paths, monitor job freshness, and validate restart and deduplication. |
| ARC-RISK-004 | Files and the database can diverge during backup or an incompatible rollback. | Recovery may yield missing evidence or discard recent writes. | Verify a coordinated recovery set and rehearse restore; assess loss and obtain approval before destructive rollback. |
| ARC-RISK-005 | Agency requirements or relay approval may differ from the proposed controls. | Launch could require security or hosting changes, or activation and recovery could be unavailable. | Review the controls and relay early; verify delivery and approval in staging. Do not process live records before sign-off. |
| ARC-RISK-006 | Manual cutover can omit active requests or misassociate residents with units. | Incomplete queue or privacy exposure. | Reconcile administrator entries against verified occupancy, staff, and approved outstanding work before launch. |

## 17. Open Architecture Questions

| ID | Question | Owner | Status | Decision/Due Date |
|---|---|---|---|---|
| ARC-OQ-001 | Confirm architecture owner, contributors, document update date, and reviewer names and approval dates. | Solution Architect | Open | TBD — before approval |
| ARC-OQ-002 | Confirm applicable agency accessibility, privacy, classification, retention, disposition, security and operations standards and sign-off owners. Select the host, persistent storage encryption and key custody, backup destination and transport, backup cadence and consistency mechanism, recovery objectives, and provisioning and restore responsibilities. | Agency reviewers and infrastructure operations | Open | Hosting and controls before live data; recovery limits before the acceptance retest |
| ARC-OQ-003 | Approve relay owner, provider, transport, and delivery-failure policy. Set account bootstrap and recovery procedures, identity and session settings, token lifetime and transport, and key rotation subject to agency rules. | Engineering and agency identity and email operators | Open | Before account acceptance testing |
| ARC-OQ-004 | Select production telemetry destination, transport, retention, tracing expectations, and alert thresholds, routing, and ownership. | Agency operations | Open | Before operational acceptance |
| ARC-OQ-005 | Confirm repository areas, supported React and FastAPI stack versions, SQLite version, UI library, exact API and integration contracts, release build/lint commands, and SBOM format. Proposed API groups are an assumption until contract review. | Engineering Lead | Open | Before implementation contracts and release checks are finalized |
| ARC-OQ-006 | Confirm representative traffic, polling cadence, scheduler cadence, reminder policy, write-contention handling, and measurable timing and load limits after the initial drills. | Engineering and apartment management | Open | Initial drills before target agreement; repeat tests before go-live |
| ARC-OQ-007 | Resolve workflow rules that drive authorization and read models: priorities and changes, resident response window and disputes, hold/resume/reject and reassignment roles and reasons, staff availability and historical access, resident-visible staff fields, occupancy changes, duplicate warnings, and dashboard status grouping. | Product, apartment management, and agency privacy reviewers | Open | Before affected feature acceptance testing |
| ARC-OQ-008 | Confirm file allowlist, size and count limits, download handling, incomplete-file reconciliation, and agency approval for the launch upload design without malware scanning. | Engineering and agency security reviewers | Open | Limits before attachment acceptance testing; approval before production |
| ARC-OQ-009 | Confirm cutover record owners and verification plan, selection of outstanding complaints, emergency-contact ownership, and baseline measures and rules that affect later reporting. | Apartment management and Product | Open | Baseline rules before baseline tracking; data and contacts before cutover |
| ARC-OQ-010 | Confirm later-phase feedback eligibility, rating scale, staff attribution, report grouping, and formats. | Product and apartment management | Open | Before FEAT-006 specification; not a launch blocker |

## 18. Feature Mapping

| Feature | Relevant Components | Decision IDs | Interface IDs | Security IDs |
|---|---|---|---|---|
| FEAT-001 | COMP-001, COMP-002, COMP-007 | ARD-DEC-001, ARD-DEC-002, ARD-DEC-005 | ARD-API-001, ARD-API-005 | ARD-SEC-001, ARD-SEC-002 |
| FEAT-002 | COMP-001, COMP-002, COMP-003, COMP-004, COMP-007 | ARD-DEC-003, ARD-DEC-004, ARD-DEC-006 | ARD-API-002, ARD-API-003, ARD-API-006 | ARD-SEC-001, ARD-SEC-002, ARD-SEC-003 |
| FEAT-003 | COMP-001, COMP-003, COMP-004, COMP-006, COMP-007 | ARD-DEC-003, ARD-DEC-004, ARD-DEC-005 | ARD-API-002, ARD-API-003 | ARD-SEC-001, ARD-SEC-002 |
| FEAT-004 | COMP-001, COMP-003, COMP-005, COMP-006, COMP-007 | ARD-DEC-001, ARD-DEC-003 | ARD-API-004 | ARD-SEC-001, ARD-SEC-002 |
| FEAT-005 | COMP-001, COMP-005, COMP-007 | ARD-DEC-003, ARD-DEC-006 | ARD-API-004 | ARD-SEC-001, ARD-SEC-003 |
| FEAT-006 (later phase) | COMP-003, COMP-005, COMP-007 | ARD-DEC-005, ARD-DEC-006 | ARD-API-004 (existing read-interface pattern; feedback and report operations TBD — ARC-OQ-010) | ARD-SEC-001, ARD-SEC-002, ARD-SEC-003 |

## 19. Approval

| Role | Name | Decision | Date |
|---|---|---|---|
| Solution Architect | TBD — ARC-OQ-001 | Pending | TBD — ARC-OQ-001 |
| Security Reviewer | TBD — ARC-OQ-001 | Pending | TBD — ARC-OQ-001 |
| Engineering Lead | TBD — ARC-OQ-001 | Pending | TBD — ARC-OQ-001 |