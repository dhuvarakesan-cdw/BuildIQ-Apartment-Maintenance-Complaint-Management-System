Feature: FEAT-000 Application Foundation

  @FEAT-000 @FAC-001
  Scenario: Start and check each application independently
    Given the API and scheduler are stopped
    When an operator starts the frontend with its npm dev script from the frontend directory
    Then the public workspace opens in a signed-out state without showing maintenance records
    When the operator stops the frontend and starts the FastAPI application backend.api.main:app on its own
    And makes an unauthenticated GET request to /api/health
    Then the response is HTTP 200 with only an ok status in the JSON body
    And the response exposes no credentials, resident data, or private storage details

  @FEAT-000 @FAC-002
  Scenario: Reach main content and its headings using the keyboard
    Given a signed-out visitor opens the workspace
    When the visitor presses Tab from the start of the page
    Then Skip to main content is the first focused link and its focus is visible
    When the visitor activates the skip link
    Then keyboard focus moves to the main content landmark
    And assistive technology can navigate from Maintenance workspace to Workspace access and its subordinate headings in order
    When the visitor uses the keyboard to activate Overview in Workspace navigation
    Then focus moves to the Maintenance workspace heading and remains visible

  @FEAT-000 @FAC-002
  Scenario: Return focus to the control that opened the access dialog
    Given a signed-out visitor has tabbed to Access information
    When the visitor opens the dialog using the keyboard
    Then the dialog is named Access information and focus is visibly on Cancel
    And tabbing does not move keyboard focus into the background workspace
    When the visitor dismisses the dialog with Escape
    Then the dialog closes and visible focus returns to the Access information button
    When the visitor reopens the dialog and activates Cancel using the keyboard
    Then the dialog closes and visible focus returns to the same button

  @FEAT-000 @FAC-002
  Scenario: Use a form and a wide table on a compact screen
    Given a test-only workspace presents the shared form fields and a wide table without business records
    When a visitor uses the workspace in a 320-pixel-wide viewport
    Then the page has no horizontal overflow and the form labels and controls remain readable and usable
    When the visitor tabs to the table and scrolls it horizontally with the keyboard
    Then focus is visible and the farthest column is reachable without scrolling the page sideways

  @FEAT-000 @FAC-003
  Scenario: Keep the independently supervised worker running without request traffic
    Given the migration has completed and the API and scheduler are healthy on a test deployment
    And the scheduler has a configured test tick interval
    When no user requests are sent during consecutive scheduler intervals
    Then the scheduler emits successful ticks without relying on HTTP request traffic
    When the scheduler process exits unexpectedly
    Then the supervisor starts a replacement worker and successful ticks resume
    And the API still returns HTTP 200 from GET /api/health without restarting

  @FEAT-000 @FAC-003
  Scenario: Restore a verified database and its referenced file to replacement storage
    Given a test operator retrieves the synthetic recovery set into private read-only staging
    And the matching release, isolated replacement storage, and fixed drill clock are available
    When the operator records the simulated loss time, verifies the database and file inventory, and restores the set
    Then both the database and its referenced file are published together in the new storage root
    And the restored database has the expected schema revision and points to the file with the verified checksum
    And the source set is unchanged
    When the replacement API passes its health check and the replacement worker resumes ticking
    Then the operator records when service is ready and calculates recovered data age and time to usable service
    And no release approval is inferred without comparing the timings with agency-approved objectives
    And operational telemetry contains only safe metadata such as event, outcome, duration, and generated correlation identifier
    And operational telemetry excludes secrets, database rows, attachment keys and contents, and private storage paths

  @FEAT-000 @FAC-003
  Scenario: Reject an incomplete recovery set without publishing partial storage
    Given a disposable copy of the synthetic recovery set is missing its referenced file
    When the operator attempts verification and restore using the matching release
    Then both operations fail and no replacement storage is published
    And the original verified set remains unchanged
    And operational telemetry reports failure without exposing secrets, file information, or private storage paths
