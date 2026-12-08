Feature: FEAT-001 Accounts and Property

  @FEAT-001 @FAC-001
  Scenario: Verify occupancy and activate a resident through the approved relay
    Given an administrator is signed in and Cedar Court's East block has an occupied unit 204 on floor 2
    And the approved test relay is accepting invitations
    When the administrator opens Invite resident using only the keyboard
    Then the dialog has an accessible name and visible focus stays inside it while tabbing
    When the administrator enters a new resident's details, selects East block's unit 204, and confirms verified occupancy
    And the administrator sends the invitation using the keyboard
    Then the administrator sees that the relay accepted the handoff without seeing the activation link
    And the relay receives an activation link addressed to the new resident
    When the resident tries to sign in with the password they intend to set
    Then sign-in is denied and no session is created
    When the resident opens the invitation, sets and confirms a new password, and signs in with it
    Then the resident can open their signed-in workspace
    # Upstream gap: the resident workspace currently shows only a welcome message.
    And the workspace shows Cedar Court's East block, floor 2, unit 204 as the resident's verified unit
    And the association in their current-account API response identifies the same unit selected by the administrator
    When the resident tries to set another password using the same invitation
    Then an accessible alert reports that the link cannot be used
    And the resident can still sign in with the password already set

  @FEAT-001 @FAC-001
  Scenario: Reject expired and superseded invitations without activating the account
    Given Ellis Park has verified occupancy and an invitation that expired before the fixed test time
    And an administrator is signed in and the approved test relay is accepting invitations
    When Ellis tries to set a password with the expired invitation
    Then activation is denied and Ellis cannot sign in
    When the administrator reissues the invitation twice without advancing the test clock
    And Ellis tries to set a password with the first reissued invitation before its original expiry
    Then activation is denied and Ellis cannot sign in
    When Ellis sets a password with the most recently issued invitation
    Then Ellis can sign in

  @FEAT-001 @FAC-001
  Scenario: Reject a previously consumed invitation
    Given Robin Vale has already activated their resident account using an invitation
    When Robin submits that previously consumed link to the activation API with a different password
    Then the API returns an unauthorized response and creates no session
    And Robin's established password still works

  @FEAT-001 @FAC-002
  Scenario: Create an approved staff account and revoke its access on deactivation
    Given an administrator is signed in and the approved test relay is accepting invitations
    When the administrator opens Invite staff account, enters a new staff member's details, and confirms approved onboarding
    And the administrator sends the invitation
    Then the Accounts list shows the new staff member as invited
    When the staff member sets a password through the relayed invitation and signs in
    Then the Accounts list shows the staff account as active after reload
    And the staff member's current-account API request succeeds
    When the administrator deactivates that staff account
    Then the Accounts list shows the staff account as deactivated
    And the next direct current-account API request using the existing staff session returns an unauthorized response
    And a new sign-in with the same staff credentials is denied

  @FEAT-001 @FAC-002
  Scenario: Signing out revokes the current session immediately
    Given Morgan Reed is signed in as staff in two independent sessions
    And both sessions can request their own account directly from the API
    When Morgan signs out from the first session using the keyboard
    Then the first browser returns to sign-in and the sign-out API request succeeds
    And the next direct current-account API request with the signed-out session returns an unauthorized response without waiting for expiry
    And the second session can still request Morgan's account

  @FEAT-001 @FAC-003
  Scenario: Keep recovery responses neutral for known and unknown accounts
    Given the approved test relay is accepting recovery messages
    And recovery uses a controlled server clock with a deadline 3.5 seconds after each request starts, including the 3-second relay timeout
    When a visitor opens Forgot password and requests a reset for Robin Vale's known address using the keyboard
    Then the confirmation is announced as a status update without confirming that the account exists
    When the visitor repeats the request for an unregistered test address
    Then the same confirmation is announced
    And both recovery API responses have the same accepted status and body
    And neither API response completes before its deadline, even after account lookup and any relay handoff have finished
    And both API responses complete when the clock reaches their respective deadlines
    And only the known eligible account results in a relay submission

  @FEAT-001 @FAC-003
  Scenario: Report a failed recovery handoff without disclosing sensitive details
    Given the approved test relay is configured to decline the recovery handoff for Robin Vale
    And recovery uses a controlled server clock with a deadline 3.5 seconds after the request starts, including the 3-second relay timeout
    When Robin requests a password reset
    Then the browser and recovery API give the same neutral acknowledgement as an accepted handoff
    And the API response does not complete before its deadline, even after the relay refusal has been processed
    And the API response completes when the clock reaches the deadline
    And the operational log reports the relay failure without the recipient address, reset link, credentials, or relay response details
    When Robin tries the link captured by the test relay during the failed handoff
    Then the reset API returns an unauthorized response and Robin's existing password still works

  @FEAT-001 @FAC-003
  Scenario: Reject expired and consumed resets and accept a fresh reset once
    Given Robin Vale has an expired reset link and a previously used reset link at the fixed test time
    When Robin tries each old link to set a new password
    Then neither link changes the password and the reset screen announces that the link cannot be used
    When Robin requests a new reset and sets a new password with the fresh relayed link before it expires
    Then Robin can sign in with the new password but not the old password
    When Robin submits the fresh link again with a different password
    Then the reset API returns an unauthorized response and the newly set password still works

  @FEAT-001 @FAC-004
  Scenario: Distinguish identical unit numbers and persist an authorized edit
    Given an administrator is signed in and Cedar Court has unit 204 on floor 2 in both East and West blocks
    When the administrator opens the unit directory and tabs through its unit links
    Then both links have visible focus and accessible names that identify their full property paths
    When the administrator opens East block's unit 204 with the keyboard
    Then the unit detail shows Occupied and lists Ellis Park but not Robin Vale
    When the administrator opens West block's unit 204
    Then the unit detail shows Occupied and lists Robin Vale but not Ellis Park
    When the administrator changes the West unit number to 205 and saves the edit
    And reloads the West unit detail
    Then it shows unit 205 with the same occupancy and resident
    And the East unit is still numbered 204 with its original resident
    When Robin opens the edited unit's admin page and requests the same unit detail directly from the API
    Then the page does not reveal the admin unit detail and the API returns a forbidden response without property or resident data
