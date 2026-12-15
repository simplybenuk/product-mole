# Monthly insight registers

A monthly insight register answers two questions together: how many insights
were captured in a calendar month, and which ones. Each register lists one
line per insight, and its total is always the number of lines.

```bash
mole insights report --month 2026-11                  # live preview, Markdown
mole insights report --month 2026-11 --format json
mole insights report --month 2026-11 --save --actor "Pat" --actor-type human
mole insights report --month 2026-11 --revise --reason "Late file from the shared drive" --actor "Pat" --actor-type human
mole insights report --month 2026-11 --revision 1      # show a saved revision
mole insights backfill [--apply]
mole insights correct <source_id> --captured-at 2026-11-03 --reason "From the calendar" --actor "Pat" --actor-type human
```

Registers are separate from [Molehill Metrics](molehill-metrics.md).
`mole metrics` counts workflow events, such as registrations and processing
runs, over rolling windows. A register counts captured insights by the
calendar month they were captured in. Neither one measures product success or
research quality.

## What counts

The counting unit is **one captured insight**: one registered raw capture or
raw file. That covers:

- `mole insight` captures and UI captures;
- quarantined captures released after privacy review;
- files under `6-raw/` registered with `mole source register` or
  `mole lifecycle migrate --apply`.

These are not counted:

- attachments, which belong to their parent capture;
- sources that a [duplicate decision](inbox-duplicates.md) marks `duplicate`
  or `superseded` (their target is counted instead);
- release and analytics files registered by the managed importers;
- synthesis outputs: evidence, context, summaries, indexes and reports;
- sources with no recoverable capture date. These are listed as undated.

Twelve findings from one survey, captured separately, count as 12. A survey
stored as a single file counts as 1.

### Studies and independent sources

Give captures from one exercise the same study reference:

```bash
mole insight --study "2026-11 onboarding survey" "Admins could not find the invite link"
```

The UI capture form has a matching Study field. A study reference is a short
label of at most 80 characters. It goes through the same sensitivity check as
other capture metadata, so name the exercise, not the participant.

The register reports both numbers: for example, "24 captured insights from 2
independent sources". Independent sources are the distinct studies plus each
insight captured without one. Study labels must match exactly. Fix a mistyped
one with `mole insights correct <source_id> --study "<label>"`.

## Which month

An insight belongs to the calendar month that contains its capture time, in
the workspace's reporting timezone. Set the timezone in `mole.instance.yaml`:

```yaml
reporting_timezone: Europe/London
```

If the setting is empty or missing, the timezone is UTC. Months run from local
midnight on the 1st up to, but not including, local midnight on the 1st of the
next month. Every register records the timezone and the UTC start and end it
used.

Registration, migration, processing, archiving and purge dates never move an
insight to another month.

### Date basis

Every entry records how its date was established:

| `date_basis` | Where the date comes from | Precision |
| --- | --- | --- |
| `capture_command` | The time of the CLI, UI or privacy-release capture. | Exact |
| `source_original_date` | The source record's `original_date`. | Day |
| `file_metadata` | `captured_at`, `created_at` or `date` in the file's frontmatter. A timestamp needs an explicit zone (such as `Z` or `+01:00`) to count as exact; otherwise only its day is used. | Exact or day |
| `filename_date` | A leading `YYYY-MM-DD` or `YYYYMMDD` in the file's original name. | Day |
| `corrected` | A person set it with `mole insights correct`. | Exact or day |
| `unknown` | Nothing above was found. | None |

Mole tries these in order. For a registered or migrated file it never uses the
registry's `captured_at`, because that field defaults to the registration
time.

A day-only date is placed in the month that contains the day. When the day is
the first or last of the month, the report lists the insight under **Month
boundary uncertain**, because the capture might fall in the neighbouring
month in another timezone. It is still counted.

An entry with an `unknown` date is not counted in any month. It is listed
under **Undated** in the report for the month it was registered in. Give it a
date with `mole insights correct`.

## Entries

Each insight has one entry at `governance/insights/entries/<source_id>.json`.
The entry is keyed by source ID, so retries, archive moves, re-registration
and migration cannot create a second one. The structure is defined in
[`schemas/insight-entry-v1.schema.json`](../schemas/insight-entry-v1.schema.json).

Entries are written:

- by `mole insight`, the UI and `mole privacy release --apply` at capture
  time;
- by `mole source register` and `mole lifecycle migrate --apply` when the
  registered file is a raw insight;
- by `mole insights backfill --apply` for sources registered before this
  feature existed;
- when a month is saved, for any insight in it that still has no entry.

An existing entry is never overwritten with a different date or study. A
change goes through `mole insights correct`, which needs a human actor and a
reason and appends to the entry's `corrections` list.

After upgrading, run `mole insights backfill` to see what it would create, then
`mole insights backfill --apply`. Do this before saving any earlier month, and
before raw files are purged, because recovery reads each file's frontmatter
and first line.

### Descriptions

Each entry keeps a one-line description of at most 120 characters. For a
capture, it comes from the already-cleaned capture text. For a registered file,
it comes from the frontmatter `summary`, or else the first line of text.

The description is scanned again with the capture rules. If the scan matches
anything, or finds an uncertainty cue such as "password" or "patient", the
description is withheld and the entry records `withheld_sensitive`. A
description that is kept is deliberately retained after the raw file is
purged, so the register can still say what each insight was. See
[Raw inbox privacy](raw-inbox-privacy.md).

## Duplicates

Registers use the stored decisions from `mole inbox duplicates decide`:

- `duplicate` or `superseded`: the source is excluded and listed under
  **Excluded** with the source it duplicates.
- `linked` or `distinct`: both are counted.

When two counted insights have the same content (the same duplicate
fingerprint or the same original file hash) and no decision, both are counted
and listed under **Possible duplicates**. The total may fall after a person
reviews them. Mole never excludes a source without a decision.

## Saving and revising

A month is a live preview until someone saves it:

```bash
mole insights report --month 2026-11 --save --actor "Pat" --actor-type human
```

Saving writes revision 1 to `governance/insights/registers/2026-11/` as
`r1.json` and `r1.md`, and copies the Markdown to `current.md`. The saved files
contain everything needed to read the register again, without the raw files.
The JSON structure is defined in
[`schemas/insight-register-v1.schema.json`](../schemas/insight-register-v1.schema.json).

- A person or an agent can save (`--actor-type human` or `agent`).
- A month that has not ended in the reporting timezone is refused unless you
  pass `--allow-open`. A register saved early is marked partial.
- A month that has already been saved is refused.

After saving, `mole insights report --month 2026-11` shows the saved revision
and a drift section: insights a revision would add or remove, and any change
to the timezone or definition version. Nothing changes until someone revises
the month:

```bash
mole insights report --month 2026-11 --revise --reason "Late file from the shared drive" --actor "Pat" --actor-type human
```

A revision needs a human actor and a reason. It writes `r2.json` and `r2.md`
with the previous total, the revised total, the added and removed source IDs,
any definition changes and the reason, and updates `current.md`. Earlier
revisions are never changed. A revision with nothing to change is refused.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success. |
| 1 | Invalid arguments or a refusal, such as an open or already-saved month. |
| 2 | Workspace state that cannot be read or is invalid, such as a malformed entry or a link leading outside the workspace. |

## Validation

`mole validate` checks every saved month:

| Code | Severity | Meaning |
| --- | --- | --- |
| `INSIGHT_REGISTER_INVALID` | error | A revision cannot be read, its total does not equal its entries, or its month or revision does not match its file name. |
| `INSIGHT_REGISTER_REVISION_GAP` | error | Revisions are not numbered 1, 2, 3 with no gaps. |
| `INSIGHT_REGISTER_CURRENT_STALE` | warning | `current.md` does not match the latest revision. |
| `INSIGHT_ENTRY_INVALID` | error | An entry file is malformed. |

## Files and ownership

`governance/insights/` is instance-owned. Upgrade automation never overwrites
it. Writes are refused when any part of the path is a link.

## Library

```js
import { buildInsightReport, saveInsightRegister } from 'product-mole/lib/insight-register.mjs';

const report = buildInsightReport(root, { month: '2026-11' });
```

## Limits

- Study labels are compared exactly. "Nov survey" and "November survey" are two
  studies.
- Possible duplicates are found only by identical content. Near matches are
  left to `mole inbox duplicates check`.
- A description can be withheld unnecessarily, because the scanner prefers
  false positives.
- One stored file is one insight. Mole does not split a file into several
  findings.
