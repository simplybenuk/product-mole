# Monthly insight registers

Status: READY FOR HUMAN TESTING

Approved for development by the maintainer on 2026-12-11. Implemented in
`lib/insight-register.mjs`; user documentation is in
[`docs/insight-registers.md`](../../docs/insight-registers.md).

Source issue: GitHub issue #75, "Add stable monthly insight counts backed by itemised registers"

Follows: GitHub issue #19 (Molehill Metrics workflow activity and review state)

## Purpose

Give a PM a stable, explainable answer to "how many insights did we capture in
November, and what were they?" The answer is a saved, itemised register per
calendar month. The register's total equals its number of entries, and it
states the counting rule that produced it. Once saved, a month's figure changes
only through an explicit revision that keeps the previous figure and
membership.

The workflow metrics from #19 stay as they are. This adds a separate reporting
view and does not redefine `captured_inputs` or any other metric.

## Problem

`mole metrics` counts events by registration or processing time over rolling
windows. That is correct for workflow activity, but it cannot produce a
calendar-month list of insights:

- `captured_inputs` is dated by when the review record was registered. A file
  registered or migrated in December counts in December even if it was
  captured in October.
- Nothing lists which insights make up a number, so two people reconstructing
  the same month from inbox files, archives, source records and receipts get
  different totals.
- Nothing groups findings that came from one study. Twelve survey findings and
  twelve interview findings are 24 insights from 2 sources, and Mole records
  neither grouping.
- Nothing freezes a reported figure. A later registration, duplicate decision
  or purge silently changes any reconstruction.
- Raw captures are purged after the privacy TTL (7 days by default), so by
  month end most raw files behind the month are gone. A register built at month
  end from raw files cannot describe them.

## Actors

- A **PM** who captures insights and reports monthly totals.
- A **maintainer** who registers or migrates legacy files and runs reports.
- **Agents** that capture insights through `mole insight` or the UI, and may run
  the report command. Agents may preview and save. Only a declared human actor
  may revise a saved month.

## Confirmed decisions

These were decided by the maintainer on 2026-12-11.

1. **Counting unit: one captured input.** One register entry per registered
   raw capture: a `mole insight` capture, a UI capture, a released quarantine
   derivative, or a registered or migrated raw file. Attachments, duplicate and
   superseded copies, and synthesis outputs (evidence, context, summaries,
   travel-log reports) are excluded. Twelve findings captured separately count
   as 12. A survey stored as a single file counts as 1.
2. **Study grouping.** Captures may carry an optional `study` reference. Entries
   with the same reference share a parent, and the report lists independent
   studies or sources separately from captured insights.
3. **Explicit freeze.** A month is a live preview until someone runs
   `mole insights report --month YYYY-MM --save`. After that, changing its
   membership, definition or timezone requires `--revise --reason`.
4. **Reporting timezone.** `mole.instance.yaml` gains an optional IANA
   `reporting_timezone`. If it is missing, the timezone is `UTC`. Each saved
   register records the zone it used.
5. **Durable cleaned descriptions.** At capture time, Mole stores a one-line
   description of at most 120 characters, taken from the already-redacted
   capture summary. It is re-scanned with the capture rules; any match or
   uncertainty withholds it. This description deliberately outlives raw
   retention. `docs/raw-inbox-privacy.md` must say so.

## Goals

- Produce a monthly insight register as Markdown and JSON in which the displayed
  total equals the number of included entries.
- Date every entry by its original capture time, never by registration,
  migration, processing, archiving or purge time.
- Keep each entry's identity stable through archive moves, capture retries,
  re-registration, migration and raw purge.
- Make legacy date recovery and ambiguous duplicates visible instead of
  guessed.
- Freeze a saved month and record every later change as a revision.

## Non-goals

- Changing #19 metric categories, windows or their JSON contract.
- Treating insight volume as a measure of product success or research quality.
  The report states this caveat.
- Counting evidence findings or synthesis outputs. These may be a later, separate
  view.
- Splitting one stored file into several insights automatically.
- Automatic month-end saving, scheduling, or a hosted service.
- Rewriting existing source records, lifecycle history, duplicate decisions or
  privacy tombstones.
- Semantic duplicate detection beyond what `lib/inbox-duplicates.mjs` already
  provides.

## Definitions

| Term | Meaning |
| --- | --- |
| Captured insight | A registered raw source of type `note`, `file` or `export`, excluding `attachment` records and sources that a duplicate decision marks `duplicate` or `superseded`. The counting unit. |
| Study | An optional caller-supplied reference shared by captures from one survey, interview, workshop or other exercise. A capture with no study counts as its own independent source. |
| Independent source | A distinct study reference, or a captured insight with none. Reported alongside the count, never instead of it. |
| Workflow event | A #19 metric event. Not part of the register. |
| Capture time | The moment the insight was first captured. See "Date basis". |
| Reporting month | The calendar month containing the capture time, in the reporting timezone. Boundaries are `[first day 00:00, next month first day 00:00)` local time. |
| Saved register | A frozen revision of one month's register. |

## Proposed design

### Insight entries

A new instance-owned directory holds one JSON file per captured insight:

```text
governance/insights/entries/<source_id>.json
governance/insights/registers/<YYYY-MM>/r<N>.json
governance/insights/registers/<YYYY-MM>/r<N>.md
governance/insights/registers/<YYYY-MM>/current.md   # copy of the latest revision
schemas/insight-entry-v1.schema.json                 # Mole-owned
schemas/insight-register-v1.schema.json              # Mole-owned
```

An entry is keyed by `source_id`. The file name equals the ID, so a retry or
re-registration of the same source updates the same entry and cannot create a
second one. Entry fields:

| Field | Meaning |
| --- | --- |
| `schema_version` | `1`. |
| `source_id` | Stable identity, from the source registry. |
| `captured_at` | Exact capture time, ISO 8601 UTC, when `date_precision` is `instant`; otherwise `null`. |
| `captured_date` | Capture day (`YYYY-MM-DD`) when only the day is known; otherwise `null`. |
| `date_basis` | How the date was established. See below. |
| `date_precision` | `instant`, `day`, or `null` when the date is unknown. |
| `description` | Cleaned one-liner, at most 120 characters, or `null` with `description_status`. |
| `description_status` | `captured`, `recovered`, `withheld_sensitive`, or `unavailable`. |
| `corrections` | Append-only list of human corrections. |
| `study` | `{ "ref": "<label or source_id>", "label": "<optional display>" }` or `null`. |
| `channel` | `cli`, `ui`, `quarantine_release`, `registered`, or `migrated`. |
| `created_at` | When this entry file was written. Never used for month assignment. |

The entry holds no raw text beyond the cleaned description, no path, and no
content hash.

### Writing entries

- `mole insight` and the UI capture write the entry in the same operation that
  registers the source and opens the `raw` lifecycle record, with
  `date_basis: capture_command`. `mole insight --study <ref>` and the UI's
  matching field set `study`. The study value passes the same metadata
  sensitivity check as other capture fields.
- `mole privacy release --apply` writes the entry with the original capture
  time.
- Source registration and `mole lifecycle migrate --apply` write an entry
  through the legacy date recovery policy below.
- `mole insights backfill` creates missing entries for existing source records
  and writes nothing else. A dry run is the default.
- An existing entry is never overwritten with a different `captured_at` or
  `study`. A conflicting write is reported and refused. Correcting one uses
  `mole insights correct <source_id> --captured-at|--study ... --reason`, which
  appends to a `corrections` array in the entry.

### Date basis and legacy recovery

`date_basis` is one of the following, in order of preference:

1. `capture_command`: captured through the CLI, UI or quarantine release. The
   source record's `captured_at` is exact.
2. `source_original_date`: the source record has `original_date`. The entry
   stores the day as `captured_date` with `date_precision: day`.
3. `file_metadata`: frontmatter `created_at` or `captured_at` in the file, read
   during registration or backfill while the file still exists.
4. `filename_date`: a leading `YYYY-MM-DD` in the original path, with
   `date_precision: day`.
5. `unknown`: none of the above. `captured_at` is `null`.

The source record's `captured_at` is never used for a registered or migrated
file, because the registry defaults it to the registration time. A
day-precision entry belongs to the month containing its day in every
timezone. One dated on the first or last day of a month is flagged
`boundary_uncertain`, because the real capture instant could fall in the
neighbouring month. A person can fix a date with `mole insights correct`,
which sets `date_basis: corrected`.

`unknown` entries appear in an `undated` section of every report that covers
their registration month. They are never counted in a month total.

### Duplicate handling

Exclusion uses only stored decisions in `governance/inbox-duplicates/`:

- `duplicate` or `superseded`: the source is excluded and the entry lists the
  target `source_id` it duplicates.
- `linked` or `distinct`: both count.
- An exact fingerprint match with no decision is counted and listed under
  `ambiguous_duplicates`, with both IDs. The report says the total may fall by
  that many after review. It is never silently excluded.

Archive moves, purge and re-registration do not change `source_id`, so they
cannot create a second entry.

### The report command

```bash
mole insights report --month 2026-11                 # live preview, Markdown
mole insights report --month 2026-11 --format json
mole insights report --month 2026-11 --save --actor "<name>" --actor-type human|agent
mole insights report --month 2026-11 --revise --reason "<text>" --actor "<name>" --actor-type human
mole insights report --month 2026-11 --revision 1     # show a saved revision
mole insights backfill [--apply]
mole insights correct <source_id> ... --reason "<text>" --actor "<name>" --actor-type human
```

- Previewing an unsaved month shows `status: preview`. Previewing a saved month
  shows the saved revision and a `drift` section listing what a revision would
  add or remove, without changing anything.
- `--save` refuses a month that has already been saved, and refuses an open
  month (one that has not ended in the reporting timezone) unless `--allow-open`
  is given. A saved open month is labelled `partial`.
- `--revise` requires a human actor and a reason. It writes `r<N+1>` with
  `previous_total`, `revised_total`, `added`, `removed`, `definition_changes`,
  and the reason. Earlier revisions are never modified.
- Exit codes follow existing commands: `0` success, `1` usage or refusal, `2`
  unreadable or invalid workspace state.

### Register contents

Each revision records:

- `month`, `reporting_timezone`, `period_start`, `period_end` (UTC instants)
- `definition_version` (`insight-register-1`), counting unit, inclusion and
  exclusion rules (as text in the Markdown, as keys in the JSON)
- `total`, which is always `entries.length`
- `independent_sources`, the count of distinct studies plus unstudied entries
- `entries`: `source_id`, `captured_at`, `date_basis`, `date_precision`,
  `description` or its withheld status, `study`, and a link to
  `governance/sources/records/<source_id>.json`
- `excluded`: duplicates and superseded copies with their targets
- `ambiguous_duplicates`, `undated`, `boundary_uncertain`
- `revision`, `saved_at`, `saved_by`, `actor_type`, and revision deltas
- the caveat that the register counts captured insights, not outcomes or
  research quality, and does not replace the #19 workflow metrics

The Markdown file opens with the total and the counting statement. For
example: "24 captured insights from 2 independent sources, November 2026,
Europe/London." It then lists one line per entry grouped by study, and then the
excluded, ambiguous and undated sections.

Saved files are written atomically. Writes through a link that leaves the
workspace are refused, as in the #49 metrics fix. `mole validate` gains checks
that each saved revision's total equals its entry count, that its revision
chain is contiguous, and that `current.md` matches the latest revision.

## Requirements

- R1. Month assignment uses capture time in the recorded reporting timezone
  and nothing else.
- R2. A source contributes at most one entry to any register.
- R3. Saved revisions are immutable and reproducible from their own file,
  without reading raw content.
- R4. Raw purge, archive moves, retries, re-registration and migration do not
  change a saved revision or an entry's month.
- R5. Unknown dates and unresolved duplicates are listed, never guessed or
  silently dropped.
- R6. Register files and entries contain no raw text other than the cleaned,
  re-scanned description, and no paths beyond the source-record link.
- R7. #19 metric outputs and their JSON schema are unchanged.
- R8. Everything works offline from local files.

## Acceptance criteria

- AC1. `mole insights report --month M` produces Markdown and JSON. In both,
  `total` equals the number of entries listed.
- AC2. Each entry has a `source_id`, capture date, one-line description or
  withheld status, and source-record link. Entries captured with the same
  `--study` share that reference, and the report shows both the insight count
  and the independent-source count.
- AC3. The report states the counting unit, inclusion rules, calendar period,
  reporting timezone and definition version, and distinguishes captured
  insights, independent sources and workflow events.
- AC4. Archiving, purging, retrying a capture, re-registering or migrating a
  source creates no second entry and does not change its month.
- AC5. A file registered in December with a recoverable October capture date
  appears in October. One with no recoverable date appears under `undated` and
  in no total.
- AC6. An exact duplicate with a `duplicate` decision is excluded and listed
  with its target. One without a decision is counted and listed as ambiguous.
- AC7. `--save` freezes a month. A later capture dated in that month appears
  only under the preview's `drift` section until `--revise`. The revision
  records the previous total, the revised total, added and removed IDs, the
  reason and the actor, and r1 stays unchanged.
- AC8. A sensitive or uncertain description is withheld, and no register or
  entry file contains a value the capture scanner would redact.
- AC9. Changing `reporting_timezone` does not alter saved revisions. Previews
  for a saved month report the timezone difference as drift.
- AC10. Tests cover: 12 findings sharing one study plus 12 from another (24
  insights, 2 sources); exact duplicate copies with and without a decision;
  archive moves; raw purge before saving; late registration and late
  processing of an earlier-month capture; a boundary capture in a non-UTC
  zone; and an explicitly revised completed month.

## Task outline

1. **Entry store and schema.** Add `lib/insight-register.mjs` with entry
   read/write, the two JSON schemas, path guards and ownership entries in
   `upgrade-ownership.json`. Depends on nothing.
2. **Capture integration.** Write entries from `mole insight`, the UI capture
   and `mole privacy release`. Add `--study` and the description scan. Depends
   on 1.
3. **Legacy recovery and backfill.** Implement the date-basis policy for
   registration, lifecycle migration and `mole insights backfill`. Depends
   on 1.
4. **Report builder.** Compute month membership, exclusions, ambiguity,
   undated entries, the timezone and the Markdown/JSON renderers. Depends on
   1 and 3.
5. **Save, revise and drift.** Immutable revisions, actor rules, the drift
   preview and `mole insights correct`. Depends on 4.
6. **Validation and docs.** Add `mole validate` checks, `docs/insight-registers.md`,
   updates to `docs/molehill-metrics.md` (pointer and distinction) and
   `docs/raw-inbox-privacy.md` (the durable description), CLI help, CHANGELOG
   and the `reporting_timezone` template key. Depends on 5.

Each task lands with its own tests. Tasks 2 and 3 can run in parallel.

## Affected areas

`cli/mole.mjs`, `ui/server.mjs` (capture field), `lib/source-registry.mjs`
(registration hook only), `lib/review-lifecycle.mjs` (migration hook only),
`lib/privacy.mjs` (release hook and description scan), `lib/workspace-validation.mjs`,
new `lib/insight-register.mjs`, `schemas/`, `mole.instance-template.yaml`,
`upgrade-ownership.json`, `docs/`, `cli/skills/mole-insight/SKILL.md` (study
option).

## Assumptions

- A1. Attachments are never counted on their own. If a PM wants each
  attachment counted, they capture it as its own insight. Affects AC2.
- A2. Day-precision dates are stored as calendar days rather than converted to
  an instant, so a timezone change never moves them. `boundary_uncertain`
  flags the first and last day of the month. Affects AC5 and AC9.
- A3. Agents may save a month, but revisions require a human actor. A
  first save records facts, and a revision changes a reported figure. Affects
  AC7.
- A4. Release and analytics artefacts registered by the managed importers
  (`lib/import-privacy.mjs` registers them as `source_type: export` with
  `captured_by: mole-import`) are inputs, not insights, and are excluded from
  registers. Other `export` sources count. Affects AC1 and AC3.

## Risks

- **Durable descriptions widen the privacy boundary.** Mitigated by the
  120-character cap, re-scan, withholding on uncertainty, and documentation.
  The scanner is not a certification, which the docs already state.
- **Legacy recovery can be wrong.** A frontmatter date can be a copy date.
  Every recovered entry records its `date_basis`, so the uncertainty stays
  visible, and `mole insights correct` fixes individual cases.
- **Study labels drift.** "Nov survey" and "November survey" are different
  studies. The report lists study labels so a PM can spot this, and
  `correct --study` fixes it. Label normalisation is deferred.

## Security

The new files are local and instance-owned. Writes reuse the existing
workspace-confinement and link checks. Descriptions and study labels pass the
capture scanner and the metadata sensitivity check. Actor fields follow the
lifecycle rules, so they record a declared identity and do not prove it.

## Rollout

The change ships in a minor release. Existing workspaces get the new
directories on first write. After upgrade, `mole insights backfill --apply`
creates entries for existing sources. Upgrade guidance should tell adopters to
run backfill before saving any month that predates the upgrade.

## Validation plan

- Unit tests for date-basis resolution, month assignment across timezones,
  duplicate exclusion and revision deltas.
- CLI tests for preview, save, refusal to re-save, revise, drift and backfill
  dry-run and apply.
- One end-to-end fixture workspace covering the AC10 scenarios, extending
  `docs/operational-acceptance.md`.
- `npm test`, `mole validate` on the fixture, and the existing link and
  privacy checks.

## Open questions

None blocking. Study label normalisation and an optional evidence-finding view
are deferred until there is usage evidence.
