# Notification and scheduler timing checklist

TASK-004 / AC-004 · Initial drill: December 9, 2026 (UTC).

## Initial concurrent drill

This is a baseline, not an operational acceptance run. The workload covers
resident reads, administrator writes, staff workflow, and the independent
scheduler on one local Linux x86-64 host. It is not an approved workload or a
capacity claim. Use only synthetic data and private scratch storage.

- Run `python -m api.operations migrate`, then `python -m api.operations serve`
  and `python -m api.scheduler` from `backend/`, and `npm run dev` from
  `frontend/`. Use the same SQLite file for the API and scheduler. The drill
  used Vite 7.3.8, Chromium 141 headless, the built-in 30-second browser poll,
  `APP_SCHEDULER_INTERVAL_SECONDS=2`, and
  `APP_WORKFLOW_RESPONSE_WINDOW_SECONDS=8`. These overrides are drill inputs,
  not policy recommendations. Use disposable signed-in accounts with valid
  email syntax and a test signing key.
- Use three independent resident sessions. For each, leave a complaint detail
  and an inbox page visible after their initial snapshot. Review the observed
  complaints as an administrator about 2, 11, and 21 seconds after all pages are
  ready, respectively. Do not focus, reload, navigate, or click to force a poll.
  Measure from receipt of the successful write response headers (a post-commit
  proxy) to first DOM observation of the status badge and, separately, the inbox
  entry. Browser locator detection can trail the actual render.
- While pages poll, use a separate resident for background traffic. Make three
  active complaints due via overrides and bring three other complaints through
  assignment, start and resolution, with deadlines staggered by about a second.
  Measure the two scheduled outcomes from persisted `trigger_deadline_at` to
  `created_at` on their event rows. These whole-second values are sampled by the
  writer before commit; they are not time-to-browser measurements. Overdue means
  strictly past due; the response review flag is eligible at expiry.
- Send 12 bursts about two seconds apart, each with four simultaneous review
  requests at the same initial revision of a new complaint. Time each request
  through response body receipt; keep successful writes, stale-revision
  conflicts, and unexpected errors separate. Compare history and notification
  counts to successful writes. Count SQLite contention events separately from
  expected HTTP 409s. This exercises writer serialization, not lock exhaustion.
- Use successful `scheduler_job` records for job `1` to measure freshness;
  scheduler ticks alone do not certify a successful check. Capture gaps between
  success timestamps across restarts at the collector; an in-process
  `previous_success_age_seconds` value resets on restart. See the monitoring
  section of `docs/runbook.md` for telemetry boundaries.

## Recorded baseline

| Measure | Samples and observations | Acceptance limit |
| --- | --- | --- |
| Browser status visibility | 27.874, 18.564, 7.988 s at the 2/11/21 s phases | Unapproved (OQ-006 / ARC-OQ-006) |
| Browser inbox visibility | 27.871, 18.562, 8.508 s at the same phases | Unapproved (OQ-006 / ARC-OQ-006) |
| Due time to overdue alert | 3 samples: 3, 1, 2 s in deadline order | Unapproved (OQ-006 / ARC-OQ-006) |
| Response expiry to review flag | 3 samples: 2, 0, 0 s in deadline order | Unapproved (OQ-006 / ARC-OQ-006) |
| Concurrent write responses | 12 commits: 439 / 522 / 777 ms; 36 expected 409s: 538 / 773 / 1,521 ms (min / median / max); 0 unexpected responses | Unapproved (OQ-006 / ARC-OQ-006) |
| Scheduler freshness | 23 successful checks, 0 failed; 22 gaps of 2.160 / 2.250 / 3.615 s (min / median / max) | Unapproved (ARC-OQ-004) |

The 12 committed reviews produced 12 transition history rows and 12 status
notifications. No API SQLite lock errors were logged, so the run does not
characterize retry exhaustion. Browser samples are paired by phase, not pooled;
the observed maxima and medians are descriptive, not acceptance percentiles.

## Go-live blockers and repeat run

- [ ] Engineering and apartment management approve OQ-006 / ARC-OQ-006:
  representative roles, load, data size and mix; polling and scheduler cadences;
  reminder policy and cadence; contention handling and failure rate; sample
  size, percentile and limits for each measured path. No browser or
  scheduled-delay limit is approved, and no write-latency or contention-error
  limit is approved.
- [ ] Agency operations approves ARC-OQ-004: scheduler freshness threshold,
  telemetry collection, alert routing, and response ownership. Drill cadence is
  not a freshness threshold.
- [ ] Repeat on a deployment-like host with the agreed workload. Include
  independent writes, intentional revision conflicts, lock pressure, and a
  supervised scheduler restart while triggers become due. Verify that job
  freshness alarms route as agreed, there is no duplicate open occurrence or
  lost committed history, and response expiry does not close a complaint.
- [ ] Record the revision, environment, concurrency, settings, duration, sample
  counts, raw timing distribution, agreed percentile/limits, and lock errors.
  Compare each metric and its error rate independently with the approved
  limits. Investigate failures and rerun after changes; do not mark an unagreed
  limit or missing evidence as a pass.

Scope, unread receipts, producer rollback, and both orderings of scheduling
races are regression cases in `backend/tests/test_communication.py` and
`backend/tests/test_scheduled_complaints.py`. The harness runs these fixed-clock
cases separately; the initial drill does not substitute for them.
