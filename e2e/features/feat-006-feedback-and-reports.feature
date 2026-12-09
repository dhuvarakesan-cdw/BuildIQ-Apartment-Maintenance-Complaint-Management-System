Feature: FEAT-006 Feedback and Reports
  These scenarios are for the later phase only. Do not execute them against the launch release.
  Before executing, reconcile the synthetic expectations with the signed-off feedback,
  access, grouping, timing, and privacy policies and the implemented later-phase contract.

  @FEAT-006 @FAC-001
  Scenario: A resident saves feedback for eligible work using the keyboard
    Given Ellis is signed in as a resident and Kitchen tap is eligible for feedback at the fixed test time
    And Kitchen tap has no saved feedback
    When Ellis uses only the keyboard to reach the feedback form, choose a rating, enter a comment, and submit it
    Then the rating and comment controls have accessible names and the focused control is visibly indicated
    And the save confirmation is announced to assistive technology
    And reopening Kitchen tap shows the same saved rating and comment

  @FEAT-006 @FAC-001
  Scenario: The feedback API rejects work the resident cannot rate
    Given Ellis is signed in as a resident at the fixed test time
    And Robin owns the otherwise eligible Hallway light complaint
    And Ellis owns Shower valve, which is resolved but outside the approved eligibility window
    When Ellis sends a valid feedback submission to the API for each complaint
    Then both responses deny the submission without disclosing another resident's feedback
    And neither complaint gains a feedback record from Ellis

  @FEAT-006 @FAC-001
  Scenario: A resident can confirm closure without leaving feedback
    Given Ellis has an eligible Kitchen tap resolution awaiting confirmation with no saved feedback
    When Ellis confirms the resolution without entering a rating or comment
    Then Kitchen tap is closed and still has no feedback record

  @FEAT-006 @FAC-002
  Scenario: Management can trace saved feedback and staff attribution to the work
    Given Avery is signed in as an administrator and the saved feedback set has been loaded
    And Morgan was assigned Kitchen tap before Casey took over and resolved it
    When Avery opens management reports by keyboard and finds the feedback for Kitchen tap and Hallway light
    Then the report has accessible headings and the rating and comment can be read together for each complaint
    And the saved ratings and comments match the feedback records for the two complaints
    And the staff summary credits each rating only to the staff member eligible under the approved attribution rule
    And the former Kitchen tap assignment does not duplicate the rating in the summary

  @FEAT-006 @FAC-002
  Scenario: Residents and maintenance staff cannot read management reports
    Given Ellis is signed in as a resident and Morgan has a separate staff session
    When each user opens management reports directly and requests each management report from the API
    Then neither user sees a report in the workspace
    And the API denies each request without returning report data or resident comments

  @FEAT-006 @FAC-003
  Scenario: All seven reports reconcile to a single synthetic dataset
    Given Avery is signed in as an administrator with the full synthetic dataset and saved feedback at the fixed test time
    When Avery reads the seven management reports for that dataset
    Then each breakdown matches its source records under the approved rules:
      | Report            | Source reconciliation                                                        |
      | Complaint summary | Each complaint is counted once in its approved status group                   |
      | Category          | Complaint counts reconcile by recorded maintenance category                   |
      | Block and unit    | Complaint counts reconcile by block and unit recorded at intake               |
      | Staff performance | Completed work and ratings reconcile through the qualifying assignments       |
      | Resolution time   | Durations use the qualifying resolution and approved start time for each case |
      | Pending and overdue | Open work and overdue totals use approved status groups and effective deadlines |
      | Resident feedback | The saved ratings and comments reconcile to the eligible completed work       |
    And the reopened Laundry pipe is not counted as currently resolved or as a completed duration

  @FEAT-006 @FAC-003
  Scenario: The overdue count changes at the effective deadline boundary
    Given Avery is signed in as an administrator and Courtyard drain is on hold with an overridden deadline
    When Avery requests the pending and overdue report at the original deadline
    Then Courtyard drain is pending but not overdue
    When Avery requests the same report at the overridden deadline using the fixed test clock
    Then Courtyard drain is still pending and is not yet overdue
    When Avery advances the test clock by one second and requests the report again
    Then Courtyard drain is overdue and the pending count is unchanged
