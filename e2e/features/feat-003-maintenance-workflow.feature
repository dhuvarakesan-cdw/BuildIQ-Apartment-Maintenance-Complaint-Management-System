Feature: FEAT-003 Maintenance Workflow

  @FEAT-003 @FAC-001
  Scenario: Review a complaint and recover from a declined assignment
    Given Ellis Park's "Dripping laundry tap" complaint is Submitted
    And Casey Reed and Morgan Lee are active and available for assignment
    When the administrator reviews the complaint and opens the assignment form using only the keyboard
    Then the complaint is Under Review
    And the administrator can move through the candidate controls in a logical order with visible focus
    And the candidate names, skills, responsibilities, availability and active workloads are available to a screen reader before assignment
    And the reported workload includes Casey's existing assigned work, while unavailable staff are not offered for assignment
    When the administrator assigns Casey using only the keyboard
    And Casey opens the assigned complaint and declines with the reason "I cannot cover the laundry room this week"
    Then the complaint stays Assigned rather than becoming Rejected
    And management follow-up flags the decline and the administrator can open the complaint to read the reason
    When the administrator reassigns the complaint to Morgan with the reason "Morgan can cover the laundry room"
    Then assignment history retains both the ended assignment to Casey and the new assignment to Morgan
    And an assignment notification is recorded for Morgan
    And the decline no longer appears in management follow-up
    When Morgan accepts the assignment and starts work
    Then the complaint is In Progress under Morgan's ownership

  @FEAT-003 @FAC-002
  Scenario: Resolve a complaint without disclosing internal work
    Given Morgan Lee is working on Ellis Park's "Radiator not heating" complaint
    And Riley Soto has never been assigned to the complaint
    When Morgan records a private progress note and resolves the complaint with a resident-visible repair summary and a completion image
    Then Ellis sees Resolved, the repair summary and timestamped status history in the complaint detail
    And Ellis's complaint list and detail responses omit internal notes and private evidence metadata
    And a request from Ellis to download the private completion image returns Not Found without any file bytes
    And neither Riley nor Casey, a former assignee, can open the complaint or download its evidence
    When Morgan explicitly shares only the completion image
    Then Ellis can see and download the shared image
    And the private notes remain absent from Ellis's responses
    When Morgan explicitly shares just the new progress note
    Then Ellis can read that note but not the previously recorded private note
    When Ellis confirms closure through the complaint API
    Then the response includes only the shared note and evidence, not the remaining private note

  @FEAT-003 @FAC-002
  Scenario: Enforce item visibility and resident ownership on existing evidence
    Given Ellis Park's "Recurring sink leak" has a private completion image
    And Robin Vale's "Hallway light flickers" has a completion image explicitly shared with the resident
    When Ellis and Robin each request the detail and image download for their own complaint
    Then Ellis receives no private attachment metadata and the image download returns Not Found without file bytes
    And Robin receives metadata and the downloadable file for the shared image
    When Ellis requests the image shared with Robin
    Then the download returns Not Found without file bytes
    When Ellis requests more work through the complaint API with the reason "Water is still dripping into the cabinet"
    Then the response omits the private completion image metadata

  @FEAT-003 @FAC-003
  Scenario: Reject invalid commands without changing state or sending notifications
    Given the administrator has a current view of Ellis Park's Submitted "Dripping laundry tap" complaint
    And Morgan Lee has a current view of Ellis's In Progress "Radiator not heating" complaint
    When the administrator requests rejection without a reason and Morgan requests a hold without a reason through the complaint API
    Then both requests return a validation error for the missing reason
    And both complaints retain their status, revision, history and notifications
    When Morgan sends an otherwise valid hold request from a view saved before the last progress note
    And Ellis sends a deadline change request for the same complaint with a reason and a current view
    Then the API rejects the stale hold as a conflict and the resident's deadline change as forbidden
    And status, revision, deadline, history and notifications are unchanged

  @FEAT-003 @FAC-003
  Scenario: Time on hold counts toward the deadline and overrides are attributable
    Given Robin Vale's "Blocked courtyard drain" is On Hold awaiting a replacement grate
    And its deadline is the submission time plus the configured priority target
    And the test clock is set to one second before that deadline
    When the test clock reaches the complaint's deadline
    Then the complaint is not yet listed as overdue
    When the test clock advances one second beyond that deadline
    Then the complaint appears in the overdue queue while remaining On Hold with the same deadline
    When the administrator requests a deadline one day later through the complaint API without a reason
    Then the API rejects the override and the complaint, its history and notifications remain unchanged
    When the administrator retries with the reason "The replacement grate arrives tomorrow"
    Then the complaint keeps its On Hold status and shows the revised deadline
    And the audit record retains the previous deadline, revised deadline, reason and administrator attribution

  @FEAT-003 @FAC-004
  Scenario: Request more work on the same complaint and close after a second resolution
    Given Ellis Park's "Recurring sink leak" is Resolved within the response window and has a previously overridden deadline
    When Ellis requests more work with the reason "The sink still leaks when it is full"
    Then the complaint returns to Under Review under its original reference
    And the resident's reason is recorded for management
    And the original submission, status history, prior resolution and current deadline are preserved
    When the administrator assigns the complaint again and the assignee accepts, starts and resolves the additional repair
    And Ellis confirms closure without a rating or comment
    Then the same complaint becomes Closed with both resolution summaries in its history

  @FEAT-003 @FAC-005
  Scenario: Flag a response expiry for management without automatically closing the complaint
    Given Robin Vale's "Hallway light flickers" is Resolved and has no resident response one second before its response window expires
    When the administrator checks management follow-up and requests closure with a reason
    Then the complaint is not listed for follow-up and the early closure request returns a conflict
    When the test clock reaches the configured response expiry
    Then management follow-up flags the expired response window and the complaint remains Resolved
    When the administrator requests closure without a reason through the complaint API
    Then the API returns a validation error and leaves the complaint Resolved and flagged
    When the administrator closes it with the reason "No response before the window expired"
    Then the complaint becomes Closed and the closure reason and administrator attribution are recorded
    And the complaint no longer appears in management follow-up

  @FEAT-003 @FAC-005
  Scenario: Commit only one of two competing decisions on an expired resolution
    Given the administrator and Robin Vale have both opened the same current version of the expired "Hallway light flickers" resolution
    When the administrator requests closure for "No response before the window expired" while Robin simultaneously requests more work for "The light flickers again" through the complaint API
    Then exactly one request succeeds and the other returns a conflict
    And the complaint retains the winning outcome, Closed for administrative closure or Under Review for more work
    And only the winning decision adds a status event and resident notification
