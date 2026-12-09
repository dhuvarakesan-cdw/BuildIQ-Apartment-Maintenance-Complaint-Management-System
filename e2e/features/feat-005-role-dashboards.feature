Feature: FEAT-005 Role Dashboards

  @FEAT-005 @FAC-001
  Scenario: Management totals reconcile with the complaint queue
    Given Avery is signed in as administrator with the seeded complaint queue at the fixed dashboard time
    When Avery opens the Maintenance dashboard and compares it with the complaint queue
    Then the dashboard shows 9 total complaints, 4 pending, 2 in progress, 2 resolved, and 1 overdue
    And the overdue queue contains only the On Hold Courtyard drain complaint
    And the category breakdown shows 4 Plumbing and 4 Electrical complaints, with no rejected complaint counted
    And Parking is listed with zero complaints
    And the workload shows 2 active complaints each for Morgan and Casey, excluding completed and former assignments
    And the preview shows Hallway lights, Kitchen tap, Garage lighting, Courtyard drain, and Stairwell switch in newest submission order
    When Avery opens each preview link and returns to the dashboard
    Then each link opens the matching complaint detail

  @FEAT-005 @FAC-002
  Scenario: Resident totals and recent updates include only their own complaints
    Given Ellis and Robin share a unit and each has portal and assisted complaints
    When they open their maintenance dashboards in separate signed-in sessions
    Then Ellis sees 5 total submitted, 3 open, 1 in progress, and 1 resolved
    And Ellis sees Courtyard drain, Hallway lights, Entry buzzer, and Laundry tap in most recent visible update order
    And the Courtyard drain update time reflects its shared note and not the later internal note
    And the rejected Spare tap complaint counts only toward Ellis's total and is absent from recent updates
    And Robin sees 4 total submitted, 3 open, 1 in progress, and 1 resolved
    And Robin sees Basement pipe, Kitchen tap, Garage lighting, and Stairwell switch in most recent visible update order
    And the reopened Basement pipe counts as open rather than resolved
    And neither resident sees the other's complaints in their totals or recent updates

  @FEAT-005 @FAC-003
  Scenario: Staff metrics follow current ownership rather than assignment history
    Given Morgan and Casey have current assignments as well as assignments that have ended
    When they open their maintenance work dashboards and compare them with their own assignment queues
    Then Morgan sees 3 assigned, 1 pending, 1 in progress, 1 completed, and 1 overdue
    And Morgan sees Courtyard drain, Hallway lights, and Entry buzzer in recent assignments but not the reassigned Stairwell switch
    And Casey sees 3 assigned, 1 pending, 1 in progress, 1 completed, and 0 overdue
    And Casey sees Kitchen tap, Garage lighting, and Stairwell switch in recent assignments but not the reopened Basement pipe
    And neither staff member sees complaints that are currently owned only by the other

  @FEAT-005 @FAC-003
  Scenario: Active work becomes overdue only after its deadline passes
    Given Casey's Garage lighting complaint is In Progress and the fixed dashboard time is exactly at its deadline
    When Casey opens the dashboard and checks the overdue assignment queue
    Then neither shows overdue work for Casey
    When the dashboard clock advances by one second and Casey refreshes the dashboard and queue
    Then Casey sees 1 overdue complaint and the overdue queue contains only Garage lighting
    And the assigned, pending, in-progress, and completed totals are unchanged

  @FEAT-005 @FAC-004
  Scenario: Each workspace can be identified and navigated on a narrow screen
    Given Avery, Ellis, and Morgan open their own dashboards on a screen 320 CSS pixels wide
    When each person navigates with Tab and Shift+Tab without using a pointer
    Then the dashboard identifies the active workspace in text and the navigation announces the current page
    And their dashboard heading, totals, and recent complaint links remain readable without scrolling the whole page sideways
    And focus is visible and moves in a logical order without becoming trapped in the recent complaints table
    When each person presses Enter on a recent complaint link
    Then the matching complaint detail opens in their workspace

  @FEAT-005 @FAC-004
  Scenario: Each workspace distinguishes a slow load, no records, and a failed refresh
    Given Avery, Ellis, and Morgan use fresh signed-in sessions with no complaints in the system
    And the first dashboard response for each session is delayed
    When each person opens their dashboard before the response is released
    Then loading is announced without presenting zero totals, an empty queue, or an error
    When the successful empty responses are released
    Then each workspace announces its no-records message and shows zero complaint totals
    When the next automatic refresh after 30 seconds encounters a temporary service failure in each workspace
    Then each workspace announces a refresh error distinct from the no-records message
    And the last successful totals remain visible while Retry is available by keyboard
    When each person retries successfully using the keyboard
    Then the refresh error clears and the no-records message returns
