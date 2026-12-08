Feature: FEAT-002 Complaint Intake

  @FEAT-002 @FAC-001
  Scenario: Portal, phone and in-person reports reach the same queue and history
    Given Ellis Park is a verified resident with no complaints in the test workspace
    And the complaint submission clock is fixed
    When Ellis submits the Dripping kitchen tap report through the portal
    And the administrator logs the Loose kitchen faucet phone report for Ellis
    And the administrator logs the Wet hallway floor in-person report for Ellis
    Then the administrator's complaint queue shows three distinct Submitted complaints for Ellis
    And Ellis's complaint history shows the same three Submitted complaints with their respective channels
    And each complaint shows its own reference and the submission time from the fixed clock
    When the saved submission confirmations for Ellis are checked after the queue is reloaded
    Then exactly one durable confirmation exists for each of the three references

  @FEAT-002 @FAC-002
  Scenario: Reject an incomplete request without creating a complaint
    Given Ellis Park is authenticated and has no complaints in the test workspace
    When Ellis sends a complaint creation request for the dripping kitchen tap without a Description
    Then the API returns HTTP 422 and identifies Description as required
    And a fresh read of Ellis's complaint history finds no new complaint

  @FEAT-002 @FAC-002
  Scenario: Recover a committed submission without suppressing an intentional second report
    Given Ellis Park is authenticated and has no complaints in the test workspace
    When Ellis sends the dripping kitchen tap request with a fresh retry key and the server commits it but the response is lost
    And Ellis resends the same request with the same retry key
    Then the API returns HTTP 200 with the original complaint reference
    And a fresh complaint history read shows only one complaint and the saved confirmations contain one event for it
    When Ellis sends the similar report with a changed description but keeps the original retry key
    Then the API returns HTTP 409 without changing the original complaint or adding another complaint or confirmation
    When Ellis intentionally sends that changed report with a different retry key
    Then the API returns HTTP 201 with a different complaint reference
    And Ellis's complaint history shows both Submitted complaints

  @FEAT-002 @FAC-003
  Scenario: Select every launch category and see saved edits on the next intake read
    Given Ellis Park is a verified resident and the launch maintenance options are available
    When Ellis opens the complaint intake form
    Then each of these categories can be selected:
      | Category                     |
      | Plumbing                     |
      | Electrical                   |
      | Lifts and elevators          |
      | Water supply                 |
      | Cleaning and housekeeping    |
      | Security-related maintenance |
      | Parking                      |
      | General maintenance          |
    When the administrator saves Plumbing repairs as the new name for Plumbing
    And the administrator saves Routine with a 48-hour target in place of Normal with its 72-hour target
    And Ellis makes the next request for intake options after those saves
    Then the API returns Plumbing repairs in place of Plumbing
    And it returns Routine with the 48-hour target in place of Normal

  @FEAT-002 @FAC-004
  Scenario: Download an approved attachment only within the complaint's access scope
    Given the administrator has logged the loose kitchen faucet phone report for Ellis Park
    And Robin Vale is a verified resident of a different unit
    When Ellis uploads the approved small PNG to the phone complaint through the attachment API
    Then the API returns HTTP 201 and the complaint detail lists the uploaded file
    When Ellis and the administrator each request the attachment download
    Then both responses contain the original file bytes as a download
    When Robin requests that same download
    Then the API returns HTTP 404 without file contents
    When a signed-out visitor requests that same download
    Then the API returns HTTP 401 without file contents

  @FEAT-002 @FAC-004
  Scenario: Reject unsupported and oversized attachments without adding either file
    Given the administrator has logged the loose kitchen faucet phone report for Ellis Park without attachments
    And the test upload policy allows PNG files up to 128 bytes
    When Ellis requests an upload for the unsupported GIF and separately requests an upload for the oversized PNG
    Then each upload returns HTTP 422 and identifies the rejected file field
    And a fresh read of the complaint detail shows that neither file was attached

  @FEAT-002 @FAC-005
  Scenario: Find emergency guidance and recover from a missing field using the keyboard
    Given Ellis Park is a verified resident and approved test-only emergency contact guidance is configured
    When Ellis navigates to complaint intake with the keyboard and reads the page in order
    Then the emergency contacts and the notice that intake does not request emergency response are available to assistive technology before the form
    And the guidance distinguishes emergency help from a maintenance follow-up
    When Ellis completes the dripping kitchen tap follow-up except for Description and activates Submit complaint using the keyboard
    Then visible focus moves to the validation summary and it explains that Description is required
    When Ellis activates the Description error link using the keyboard
    Then focus moves to the Description field and assistive technology can read its associated error
    When Ellis supplies the description and submits the maintenance follow-up with the keyboard
    Then the complaint detail shows a Submitted complaint with a confirmation reference
