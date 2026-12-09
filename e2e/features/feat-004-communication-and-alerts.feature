Feature: FEAT-004 Communication and Alerts

  @FEAT-004 @FAC-001
  Scenario: Authorized participants share one complaint conversation
    Given Ellis owns the Laundry tap complaint and Morgan is its current assignee
    And Ellis, Morgan, and administrator Avery have the conversation open in separate sessions
    When Ellis uses the keyboard to reach the labeled message field and send a new message
    Then each participant sees the same new message once, with Ellis as sender and the same sent time

  @FEAT-004 @FAC-001
  Scenario: A rejected message does not appear in the conversation
    Given Ellis and Morgan have the Laundry tap conversation open with the seeded messages
    When Ellis sends a message while the test service is set to reject the next post before saving it
    Then Ellis is told that the message was not sent through an accessible error announcement
    And the conversation still contains only the original messages for both participants after reload

  @FEAT-004 @FAC-001
  Scenario: People outside the complaint cannot read or write its conversation
    Given Robin does not own the Laundry tap complaint and Casey's former assignment has ended
    When each requests the message list and submits a new message directly through the API
    Then the API returns not found for each request without revealing the conversation
    And authorized participants still see only the original messages

  @FEAT-004 @FAC-002
  Scenario: Complaint actions leave durable notifications in the appropriate inboxes
    Given Ellis, Morgan, and Avery can use separate signed-in sessions
    When Ellis successfully submits a new complaint
    And Avery assigns that complaint to Morgan
    And Morgan accepts it and starts work, changing its visible status to In Progress
    Then Ellis receives the submission and resident-facing status notifications for the new complaint
    And Morgan receives the assignment notification for that complaint
    And Avery, Robin, and Casey receive none of those notifications
    And the notifications remain in the recipients' inboxes after the application restarts and they sign in again

  @FEAT-004 @FAC-002
  Scenario: Opening a notification by keyboard updates its read state
    Given Ellis has one read notification and one unread notification for the Laundry tap complaint
    When Ellis opens Notifications and activates the unread notification using only the keyboard
    Then the Laundry tap complaint opens
    And the unread count decreases by one and the change is announced without relying on color
    And reopening the inbox after reload shows the item as read with no further decrease

  @FEAT-004 @FAC-002
  Scenario: A saved notification link does not preserve access after reassignment
    Given Morgan has saved the complaint link from the Laundry tap assignment notification
    When Avery reassigns the complaint from Morgan to Casey
    And Morgan follows the old link and refreshes the inbox
    Then the complaint detail request is refused without returning complaint data
    And Morgan no longer sees that assignment notification or counts it as unread

  @FEAT-004 @FAC-003
  Scenario: Scheduled checks alert management for overdue active work and flag expired resolutions
    Given the test clock places the Courtyard drain On Hold past its due time and the Laundry tap before its due time
    And the reopened Basement pipe complaint is Resolved again with its current response window expired
    When the scheduler checks deadlines without a user opening any complaint or inbox
    Then Avery and Jules each see one overdue alert for the Courtyard drain and none for the Laundry tap
    And each sees one review flag for the Basement pipe's current expired response window, not its retired window
    And neither sees an overdue-work alert for the Resolved Basement pipe
    And the Courtyard drain is still On Hold and the Basement pipe is still Resolved
    And residents and assigned staff do not receive the management alerts or review flags

  @FEAT-004 @FAC-003
  Scenario: Work in progress triggers an overdue alert after its due time
    Given the Laundry tap complaint is In Progress and has not yet reached its due time
    When the test clock advances beyond its due time and the scheduler checks deadlines
    Then Avery and Jules each see one overdue alert for the Laundry tap
    And the Laundry tap remains In Progress

  @FEAT-004 @FAC-003
  Scenario: Scheduled occurrences remain unique across runs and restarts
    Given the scheduler has already raised the Courtyard drain overdue alert and the current Basement pipe review flag
    When the scheduler runs again and then runs after a restart against the same saved data and deadlines
    Then the operational record still contains exactly one event for each of those occurrences
    And each administrator's inbox still shows exactly one alert or flag for each of those occurrences

  @FEAT-004 @FAC-004 @blocked-oq-006
  Scenario: Visibility and scheduled actions meet the agreed timing limits under load
    Given the representative workload and timing limits must be approved through the open performance decision
    When the agreed workload is run with status changes and inbox events committed while complaint due times and response windows pass
    Then measure commit to visible status and commit to visible inbox notification separately without a manual refresh
    And measure due time to management alert and response expiry to review flag separately
    And compare each measurement at the agreed percentile against its own approved limit
    But leave timing acceptance blocked if the workload or any limit is not yet approved
