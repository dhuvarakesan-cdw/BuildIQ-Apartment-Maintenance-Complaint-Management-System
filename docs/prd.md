# Product Requirements Document (PRD)

## Document Metadata

- **Product/Application:** Apartment Maintenance & Complaint Management System
- **Document ID:** PRD-AMCMS
- **Version:** 0.1
- **Status:** Draft
- **Owner:** TBD
- **Contributors:** TBD
- **Last Updated:** TBD

---

## 1. Executive Summary

A web application for one residential apartment community to record, assign, track, and resolve maintenance complaints. Residents can report an issue online or through existing assisted channels, see who is handling it, and follow it through resolution. Management and maintenance staff work from a shared queue with clear ownership, deadlines, and a record of decisions and work performed.

The first release delivers the full complaint workflow, including messaging, in-app notifications, and basic role dashboards. Ratings, service feedback, and detailed reports follow after launch. Public-sector agency review is a prerequisite to going live.

## 2. Problem Statement

Residents report maintenance issues through phone calls, WhatsApp groups, spreadsheets, and manual registers. Because those channels do not share a record, requests can be missed, duplicated, or delayed. Residents lack a consistent way to check progress, management struggles to assign and follow up on work, and staff activity and resolution records are fragmented. No usable historical dataset exists to quantify the problem, so a short pre-launch tracking period will establish the baseline.

## 3. Product Vision

Every maintenance complaint has a reference, a visible status, and a clear next action. Residents can see what has happened without repeatedly contacting management. Administrators can see what needs attention and who is responsible, and staff can document work in the same record that initiated it. Residents who use phone or in-person channels are served through the same workflow as portal users.

## 4. Goals and Success Measures

### 4.1 Goals

- Capture portal and assisted complaints in one queue with traceable ownership and history.
- Reduce missed follow-up and delays while keeping residents informed.
- Give management visibility into overdue work, staff workload, and resolution outcomes.
- Preserve complaint and service records without exposing private work notes or evidence by default.

### 4.2 Success Measures

| ID | Measure | Baseline | Target | Measurement Method |
|---|---|---|---|---|
| KPI-001 | Share of requests lost or left without follow-up | TBD — OQ-001 | TBD — OQ-001; decrease from baseline | Keep a short independent intake log across reporting channels. Reconcile it against complaint records and documented follow-up using the same observation window and definition before and after launch. |
| KPI-002 | Median elapsed time from submission to resolution | TBD — OQ-001 | TBD — OQ-001; decrease from baseline | Record submission and resolution timestamps during baseline tracking and compare with lifecycle timestamps after launch. Apply the same rules to reopened complaints in both periods. |
| KPI-003 | On-time resolution rate by priority | TBD — OQ-001 | TBD — OQ-001; increase from baseline | Compare resolution timestamps with applicable priority deadlines, including elapsed time on hold. Agree before measurement how to treat unresolved, reopened, rejected, and overridden cases. |

## 5. Scope

### 5.1 In Scope

- **First release — Must:** One community with multiple buildings, blocks, floors, and units; administrator-managed staff accounts and verified resident invitations; role-based access and occupancy records.
- **First release — Must:** Resident and assisted complaint intake, attachments, duplicate-submission prevention, configurable categories and priorities, manual assignment and reassignment, lifecycle history, due dates, resolution review, and closure.
- **First release — Must:** Complaint messaging, in-app notifications, and basic administrator, resident, and staff dashboards.
- **Later phase — Should:** Resident ratings and comments, staff performance summaries, and detailed operational reports.

### 5.2 Out of Scope

- Emergency dispatch or a staffed emergency queue. The portal directs immediate hazards to approved emergency contacts and supports a separate follow-up complaint for the maintenance record.
- At launch: multi-community operation, native mobile apps, WhatsApp and SMS notifications, maintenance fees and payments, QR-code intake, AI categorization and priority suggestions, automatic assignment, predictive maintenance, and smart-building or IoT integrations.

## 6. Personas and Users

### PERSONA-001 — Apartment Administrator

- **Description:** Management staff responsible for apartment records, resident and staff accounts, triage, and follow-up.
- **Primary Need:** A single queue that shows ownership, workload, deadlines, and complaints requiring action.
- **Key Pain Point:** Fragmented records make assignment, escalation, and reporting unreliable.

### PERSONA-002 — Resident

- **Description:** A verified occupant who reports maintenance issues online or through phone or in-person assistance.
- **Primary Need:** A reference, visible progress, and a way to request more work when a reported fix is insufficient.
- **Key Pain Point:** Residents must chase updates and may not know whether anyone recorded their request.

### PERSONA-003 — Maintenance Staff

- **Description:** Staff who accept or decline assignments, carry out maintenance, and record progress and results.
- **Primary Need:** A clear work queue and a reliable way to document work and communicate with residents.
- **Key Pain Point:** Informal handoffs obscure which work is assigned and what has already been done.

## 7. Assumptions and Dependencies

### Assumptions

- ASM-001 — Basic launch dashboards use counts, workload summaries, and recent updates from the complaint records; detailed report views are not required at launch (assumption).
- ASM-002 — Retrying the same submission should not create a second record, but a separate, similar complaint should not be blocked solely because its content matches (assumption; OQ-008).

### Dependencies

- DEP-001 — The agency confirms accessibility, privacy, records retention, hosting, and release approval criteria before go-live.
- DEP-002 — Apartment management supplies accurate occupancy and staff records, approved emergency contacts, priority targets, and a resident response window.
- DEP-003 — Apartment management runs short pre-launch tracking across intake channels so the rollout can be compared with a baseline.

## 8. Functional Requirements

### PRD-FR-001 — Accounts and Resident Activation

- **Priority:** Must
- **Feature:** FEAT-001
- **Persona:** PERSONA-001, PERSONA-002, PERSONA-003

**Requirement**

The system shall provide JWT-based login and logout and allow administrators to manage resident and staff accounts. Administrators shall verify occupancy and link a resident to a unit before sending an activation invitation.

**Business Rationale**

Verified occupancy connects complaints to the correct unit and prevents unverified registration from granting resident access.

**Acceptance Criteria**

1. An invited resident activates an account linked to the administrator-selected unit; a resident without activation cannot sign in.
2. An administrator can create a staff account and activate or deactivate accounts. A deactivated account cannot sign in or access protected data.
3. After logout, the signed-out session can no longer access protected views or APIs.

### PRD-FR-002 — Property and Occupancy Records

- **Priority:** Must
- **Feature:** FEAT-001
- **Persona:** PERSONA-001

**Requirement**

The system shall let administrators manage buildings, blocks, floors, units, unit numbers, occupancy details, and resident-to-unit associations within one community.

**Acceptance Criteria**

1. An administrator can distinguish units with identical unit numbers in different blocks or floors.
2. An administrator can open a unit, see its occupancy and associated residents, and verify that saved changes appear on subsequent views.

### PRD-FR-003 — Complaint Intake and History

- **Priority:** Must
- **Feature:** FEAT-002
- **Persona:** PERSONA-001, PERSONA-002

**Requirement**

The system shall accept complaints from residents and let administrators record phone or in-person requests on behalf of verified residents. A complaint shall capture title, description, category, priority, and location, with optional image or document attachments.

**Acceptance Criteria**

1. A valid submission appears in the common queue as Submitted with a unique reference and timestamp. Both portal and assisted complaints appear in the associated resident's history.
2. Submitting without a required field identifies the missing field and creates no complaint. Retrying the same submission does not create a second reference (assumption; OQ-008).
3. An accepted attachment appears on the complaint for authorized users; a rejected upload is identified to the submitter and is not attached.
4. At intake, the portal presents approved emergency contacts for immediate safety risks and distinguishes a follow-up maintenance record from a request for emergency response.

### PRD-FR-004 — Complaint Categories and Priorities

- **Priority:** Must
- **Feature:** FEAT-002
- **Persona:** PERSONA-001

**Requirement**

The system shall let administrators manage complaint categories and priorities. Initial categories shall cover plumbing, electrical, lifts and elevators, water supply, cleaning and housekeeping, security-related maintenance, parking, and general maintenance.

**Acceptance Criteria**

1. Each initial category is selectable during complaint intake.
2. An administrator can create or update a category or priority, and its saved configuration is available to the intake form.

### PRD-FR-005 — Staff Profiles and Assignment

- **Priority:** Must
- **Feature:** FEAT-003
- **Persona:** PERSONA-001, PERSONA-002, PERSONA-003

**Requirement**

The system shall maintain staff profiles, contact information, skills, and responsibilities. Administrators shall assign and reassign complaints using category, staff suitability, and availability information. Staff shall be able to accept or decline assignments, with a reason required for decline.

**Acceptance Criteria**

1. Before assigning a complaint, an administrator can see staff skills, responsibilities, active work, and available information about staff availability.
2. Assignment places the complaint in the selected staff member's active queue and shows the assigned staff identity to the administrator and resident. Reassignment changes the active owner without losing assignment history.
3. Accepting an assignment records the response and moves the complaint to Accepted. A decline without a reason is not saved; a recorded decline is visible to management for reassignment and does not itself reject the complaint.
4. Staff can view their active and completed tasks and their assignment history; administrators can review staff workload and completion history.

### PRD-FR-006 — Status, Work Records, and Resolution

- **Priority:** Must
- **Feature:** FEAT-003
- **Persona:** PERSONA-001, PERSONA-002, PERSONA-003

**Requirement**

The system shall enforce a role-based complaint lifecycle and keep a timestamped history. The normal path is Submitted → Under Review → Assigned → Accepted → In Progress → Resolved → Closed. The workflow shall also support On Hold and Rejected. Staff shall be able to record progress, internal work notes, completion evidence, and a resident-visible resolution summary.

**Acceptance Criteria**

1. A resident submission can be reviewed and assigned by an administrator, accepted and progressed by assigned staff, and marked Resolved by staff after recording the resolution details.
2. An authorized hold or complaint rejection requires a reason. Each successful status change records the previous and new status, actor, and timestamp; a disallowed action leaves the status unchanged.
3. The resident sees status history and the resolution summary, but not internal notes or evidence unless explicitly shared. Staff can save completion images without making them resident-visible by default.

### PRD-FR-007 — Resident Review and Closure

- **Priority:** Must
- **Feature:** FEAT-003
- **Persona:** PERSONA-001, PERSONA-002

**Requirement**

The system shall let a resident confirm closure or request more work on a resolved complaint. Administrators shall handle disputes and no-response cases. Feedback and ratings are not required for closure.

**Acceptance Criteria**

1. Resident confirmation changes Resolved to Closed without requiring a rating or comment.
2. A request for more work records the resident's reason and returns the same reference to Under Review, preserving the prior history and deadline unless an administrator overrides it with a reason.
3. When the configured response window expires without a response, the complaint is flagged for administrator review and remains Resolved. Administrative closure requires a recorded reason.

### PRD-FR-008 — Resolution Deadlines and Overdue Work

- **Priority:** Must
- **Feature:** FEAT-003
- **Persona:** PERSONA-001, PERSONA-003

**Requirement**

The system shall calculate resolution deadlines from submission using configurable priority targets. Time on hold shall count. Administrators shall be able to override deadlines with a recorded reason.

**Acceptance Criteria**

1. For a complaint with a configured priority, the initial deadline equals its submission timestamp plus the priority target. Placing the complaint On Hold does not shift the deadline.
2. An unresolved active complaint past its deadline appears in the overdue queue, including when On Hold.
3. An override without a reason is rejected. A saved override preserves the prior deadline, the new deadline, the reason, and who changed it.

### PRD-FR-009 — Complaint Messages and Notifications

- **Priority:** Must
- **Feature:** FEAT-004
- **Persona:** PERSONA-001, PERSONA-002, PERSONA-003

**Requirement**

The system shall keep a per-complaint communication history and provide in-app notifications for submission, staff assignment, resident-facing status changes, and overdue work.

**Acceptance Criteria**

1. The resident, assigned staff member, and administrator can view their authorized shared complaint thread. A new message appears in the thread with its sender and timestamp.
2. A successful submission produces an in-app confirmation for the resident; assignment notifies the selected staff member; every recorded status change notifies the resident.
3. An overdue active complaint generates an in-app alert for administrators when the scheduled check detects it. Notification latency and reminder cadence are tracked in OQ-006.

### PRD-FR-010 — Role Dashboards

- **Priority:** Must
- **Feature:** FEAT-005
- **Persona:** PERSONA-001, PERSONA-002, PERSONA-003

**Requirement**

The system shall show role-specific summaries drawn from the same complaint records used for day-to-day work.

**Acceptance Criteria**

1. With a known test dataset, the administrator dashboard reflects total, pending, in-progress, resolved, and overdue complaints, staff workload, and category distribution.
2. The resident dashboard reflects only that resident's total submitted, open, in-progress, and resolved complaints and recent updates, including complaints logged on their behalf.
3. The staff dashboard reflects assigned, pending, in-progress, completed, and overdue work for that staff member. The agreed counting rules are verified against the source records (OQ-010).

### PRD-FR-011 — Resident Feedback and Ratings

- **Priority:** Should
- **Feature:** FEAT-006
- **Persona:** PERSONA-001, PERSONA-002

**Requirement**

The system shall let residents rate and comment on completed maintenance after resolution, and let administrators review feedback and staff performance summaries.

**Acceptance Criteria**

1. Residents can save feedback on their own eligible resolved work, but not on another resident's complaint or work not yet eligible under the agreed feedback rules.
2. Administrators can find submitted ratings and comments. Staff summaries reconcile to the underlying ratings under the agreed attribution rules (OQ-009).

### PRD-FR-012 — Detailed Maintenance Reports

- **Priority:** Should
- **Feature:** FEAT-006
- **Persona:** PERSONA-001

**Requirement**

The system shall provide complaint summary, category, block and unit, staff performance, resolution time, pending and overdue, and resident feedback reports.

**Acceptance Criteria**

1. For a known dataset, each report returns the expected complaint counts, work records, timings, or feedback for its stated breakdown.
2. Grouped report results reconcile to the underlying records using the approved counting, timing, and attribution rules (OQ-001, OQ-009, OQ-010).

## 9. Non-Functional Requirements

### PRD-NFR-001 — Role and Record Isolation

- **Category:** Security
- **Priority:** Must

**Requirement**

The system shall enforce role, account status, complaint scope, and attachment visibility on the server, not only in the interface.

**Acceptance Criteria**

1. Access tests show that an unauthenticated or deactivated account cannot retrieve protected content, a resident cannot retrieve another resident's complaint, and staff cannot retrieve unrelated complaints.
2. Direct API and file requests enforce the same permissions as the interface, including the distinction between explicitly shared and private evidence.

### PRD-NFR-002 — Accessibility

- **Category:** Accessibility
- **Priority:** Must

**Requirement**

The launch experience shall meet the accessibility requirements confirmed by the agency (OQ-002).

**Acceptance Criteria**

1. Evidence against the agency-approved criteria covers the resident, administrator, and staff workflows, including forms, validation errors, status updates, and dashboards. The designated reviewer accepts the evidence before go-live.

### PRD-NFR-003 — Privacy and Records Retention

- **Category:** Privacy
- **Priority:** Must

**Requirement**

The system shall handle occupancy information, complaints, messages, histories, and attachments according to the agency-approved privacy and records retention rules (OQ-002).

**Acceptance Criteria**

1. The agency verifies access, retention, and disposition against the approved rules using representative records and attachments before production use.

### PRD-NFR-004 — Hosting Approval

- **Category:** Compliance
- **Priority:** Must

**Requirement**

The production deployment shall follow agency-approved hosting and operational controls (OQ-002).

**Acceptance Criteria**

1. Agency approval covers the intended deployment, including the database, local attachment storage, and scheduled jobs, before live resident records are processed.

### PRD-NFR-005 — Update Timeliness

- **Category:** Performance
- **Priority:** Must

**Requirement**

Complaint status and in-app notifications shall become visible within the agreed delay under representative first-community usage (OQ-006).

**Acceptance Criteria**

1. A representative load test measures elapsed time from a saved status change to resident-visible status and notification, and from an overdue deadline to its alert. The measurements meet the agreed thresholds for each flow.

## 10. User Journeys

### JOURNEY-001 — Report and Track an Issue

1. A verified resident activates an invitation and reports an issue online, or an administrator logs a phone or in-person report on their behalf.
2. The system issues a reference and places the complaint in the shared queue. If the issue poses immediate danger, the resident uses the approved emergency contacts; the portal may record a separate maintenance follow-up.
3. The resident follows the complaint from their history, reads updates, and exchanges messages with authorized participants.

**Related Requirements:** PRD-FR-001, PRD-FR-003, PRD-FR-009, PRD-FR-010, PRD-NFR-002

### JOURNEY-002 — Triage, Assign, and Resolve

1. Management reviews the complaint, checks staff suitability and availability, and assigns it.
2. Staff accept it or decline with a reason. Management can reassign without losing history.
3. Assigned staff record progress, specify a reason if putting the issue on hold, and record the resolution. Management can see overdue work and the resident receives status updates.

**Related Requirements:** PRD-FR-004, PRD-FR-005, PRD-FR-006, PRD-FR-008, PRD-FR-009, PRD-NFR-005

### JOURNEY-003 — Confirm, Dispute, or Close

1. The resident reads the resolution summary and either confirms closure or requests more work with a reason.
2. A request for more work returns the same complaint to administrator review with its history and deadline intact unless the deadline is explicitly overridden.
3. If the resident does not respond in the configured window, management reviews the flagged complaint and documents the reason if closing it.

**Related Requirements:** PRD-FR-006, PRD-FR-007, PRD-FR-008, PRD-NFR-001

## 11. Feature Breakdown

### FEAT-001 — Accounts and Property

- **Summary:** Manage authentication, activation invitations, property hierarchy, and occupancy.
- **Priority:** Must
- **Related Requirements:** PRD-FR-001, PRD-FR-002, PRD-NFR-001, PRD-NFR-003
- **Expected Spec File:** `specs/FEAT-001-accounts-and-property.spec.md`

### FEAT-002 — Complaint Intake

- **Summary:** Capture portal and assisted requests, attachments, category, priority, and location.
- **Priority:** Must
- **Related Requirements:** PRD-FR-003, PRD-FR-004, PRD-NFR-001, PRD-NFR-002
- **Expected Spec File:** `specs/FEAT-002-complaint-intake.spec.md`

### FEAT-003 — Maintenance Workflow

- **Summary:** Manage staff, assignments, status history, deadlines, resolution, and closure.
- **Priority:** Must
- **Related Requirements:** PRD-FR-005, PRD-FR-006, PRD-FR-007, PRD-FR-008, PRD-NFR-001
- **Expected Spec File:** `specs/FEAT-003-maintenance-workflow.spec.md`

### FEAT-004 — Communication and Alerts

- **Summary:** Keep complaint conversations and deliver in-app notifications.
- **Priority:** Must
- **Related Requirements:** PRD-FR-009, PRD-NFR-001, PRD-NFR-004, PRD-NFR-005
- **Expected Spec File:** `specs/FEAT-004-communication-and-alerts.spec.md`

### FEAT-005 — Role Dashboards

- **Summary:** Surface current complaints, workloads, and actions by role.
- **Priority:** Must
- **Related Requirements:** PRD-FR-010, PRD-NFR-001, PRD-NFR-002
- **Expected Spec File:** `specs/FEAT-005-role-dashboards.spec.md`

### FEAT-006 — Feedback and Reports

- **Summary:** Add resident ratings, service feedback, and detailed management reporting after launch.
- **Priority:** Should
- **Related Requirements:** PRD-FR-011, PRD-FR-012, PRD-NFR-003
- **Expected Spec File:** `specs/FEAT-006-feedback-and-reports.spec.md`

## 12. Constraints

- CON-001 — Use React and TypeScript with CSS or Material UI, Python FastAPI REST APIs, SQLite, JWT authentication, local file storage, and Python scheduled jobs for reminders and notifications.
- CON-002 — The first release serves one community. No budget or deadline is committed; plan the launch after scope estimation and agency review.
- CON-003 — Accessibility, privacy, records retention, and hosting approval are public-sector launch gates. Applicable standards are not yet confirmed.
- CON-004 — Existing assisted channels remain available. The portal is not an emergency response channel.

## 13. Risks

| ID | Risk | Impact | Likelihood | Mitigation |
|---|---|---|---|---|
| RISK-001 | Agency controls conflict with the proposed hosting or storage design or delay launch. | High | Not assessed | Start agency review before committing the rollout plan and resolve any conflict before processing live records. |
| RISK-002 | Incomplete assisted-channel capture makes both the baseline and workload misleading. | High | Not assessed | Reconcile the baseline intake log and train administrators to enter phone and in-person requests in the same queue. |
| RISK-003 | Unit details or private evidence become visible to an unauthorized user. | High | Not assessed | Verify occupancy, keep private material restricted by default, and test server-side access for records and files. |
| RISK-004 | Residents mistake urgent complaint submission for emergency dispatch. | High | Not assessed | Show approved contacts and clearly separate emergency response from maintenance follow-up. |
| RISK-005 | Scheduled processing delays overdue alerts or the closure-review queue. | Medium | Not assessed | Validate the scheduled jobs and agree operational monitoring and recovery expectations before launch. |

## 14. Open Questions

| ID | Question | Owner | Status | Decision/Due Date |
|---|---|---|---|---|
| OQ-001 | What baseline period, follow-up definition, KPI calculation rules, observed values, and numeric targets will be used? Include priority mapping, reopened and unresolved cases, deadline overrides, and the post-launch review period. | Product and apartment management | Open | Agree method before baseline tracking; set targets after baseline review |
| OQ-002 | Which accessibility, privacy, retention, hosting, and operational standards apply, and who signs off on the required evidence? Include backup and recovery expectations for SQLite and local files. | Agency reviewers | Open | Before go-live |
| OQ-003 | What are the launch priority levels, resolution targets, rules for priority changes, response-window duration, and dispute handling rules? | Apartment management | Open | Before workflow acceptance testing |
| OQ-004 | Which transition roles and reason fields are permitted for hold, resume, rejection, and reassignment? How is staff availability recorded, and what access remains for formerly assigned staff? | Apartment management | Open | Before workflow acceptance testing |
| OQ-005 | How are activation invitations delivered and recovered, how are account recovery and occupancy changes handled, and which staff details may residents see? | Apartment management and agency privacy reviewers | Open | Before account acceptance testing |
| OQ-006 | What are representative launch volumes and acceptable delays for visible updates, overdue alerts, and no-response flags? What reminder cadence applies? | Product and engineering | Open | Before performance acceptance testing |
| OQ-007 | Which file types, sizes, and counts are allowed, and what file handling controls are required? | Engineering and agency security reviewers | Open | Before attachment acceptance testing |
| OQ-008 | What defines an accidental duplicate beyond retrying the same submission, and when should the portal warn rather than block? | Product and apartment management | Open | Before intake acceptance testing |
| OQ-009 | What rating scale, feedback eligibility rules, staff attribution, and report formats apply in the later phase? | Product and apartment management | Open | Before later-phase specification |
| OQ-010 | How do dashboards and detailed reports group statuses such as On Hold, reopened, Rejected, Resolved, and Closed? | Product and apartment management | Open | Before dashboard acceptance testing |
| OQ-011 | Which approved emergency contacts will the portal display, and who will keep them current? | Apartment management | Open | Before go-live |
| OQ-012 | Are any outstanding requests to be entered at launch, and who verifies the initial unit, occupancy, and staff data? | Apartment management | Open | Before cutover |

## 15. Release and Rollout Considerations

- **Target Release:** First-community launch; scheduling follows scope estimation and agency review.
- **Rollout Approach:** Collect the short pre-launch baseline, confirm agency gates, and validate the end-to-end workflow with all three roles, including assisted intake and closure exceptions. Launch the core workflow first; add feedback and detailed reports in a later phase.
- **Migration Considerations:** Prepare verified property, occupancy, and staff records. Do not rely on historical records for the baseline. Decide whether any outstanding requests need to be entered at cutover (OQ-012).
- **Training/Support Considerations:** Prepare administrators for assisted intake, assignment, overdue follow-up, and documented closure. Show staff how to update work and distinguish private from shared evidence. Tell residents how to activate accounts, get assistance, and contact emergency services through approved channels.

## 16. Definition of Product Success

The product is successful when:

- Portal and assisted complaints use the same tracked workflow. Residents can see progress and review the resolution, and management can identify ownership and overdue work.
- Post-launch measurement shows fewer lost or unaddressed requests, shorter median time to resolution, and better on-time resolution by priority against the numeric targets agreed after baseline collection.
- All Must-priority requirements are accepted.
- Required quality, security, and compliance outcomes are evidenced.

## 17. Approval

| Role | Name | Decision | Date |
|---|---|---|---|
| Product Owner | TBD | Pending | TBD |
| Business Sponsor | TBD | Pending | TBD |