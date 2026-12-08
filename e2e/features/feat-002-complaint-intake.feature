
@FEAT-002
Feature: Complaint Intake

  @FAC-001
  Scenario: Submit complaints through multiple channels
    Given Ellis Park is a registered resident
    When Ellis submits a complaint through the portal
    And the administrator records complaints received by phone and in person
    Then all complaints should appear in the administrator's queue and Ellis's history
    And each complaint should have a unique reference, submission date, and channel

  @FAC-002
  Scenario: Validate mandatory complaint fields
    Given Ellis Park opens the complaint form
    When Ellis submits a complaint without a description
    Then the application should display a required-field message
    And the complaint should not be created

  @FAC-003
  Scenario: Prevent duplicate complaints
    Given Ellis has submitted a complaint
    When the same complaint is submitted again
    Then the application should prevent duplicate creation
    When Ellis submits a similar complaint with different details
    Then the application should create a separate complaint

  @FAC-004
  Scenario: Manage complaint categories and priorities
    Given the administrator manages intake options
    When the administrator updates a category or priority
    Then the updated options should appear in the resident complaint form

  @FAC-005
  Scenario: Upload and access complaint attachments
    Given Ellis has submitted a complaint
    When Ellis uploads a supported attachment
    Then the attachment should appear in complaint details
    And authorized users should be able to view or download it
    And unauthorized users should not have access

  @FAC-006
  Scenario: Validate complaint attachments
    Given Ellis is submitting a complaint
    When Ellis uploads an unsupported or oversized file
    Then the application should display a validation message
    And the file should not be attached
