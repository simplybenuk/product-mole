---
name: mole-insight
description: Capture a raw product insight into the current Mole instance inbox when the user gives a short note, signal, or insight to save.
---

# Mole Insight

Use this skill inside a Mole instance.

## Goal

Interpret the user input as a short raw product insight and capture it before analysing it.

## Workflow

1. Confirm the current workspace is a Mole instance by looking for `mole.instance.yaml`.
2. Create a new markdown file directly in `6-raw/inbox/`.
3. Use today's date in the filename plus a short slug from the insight.
4. Write minimal frontmatter with `title`, `capture_type`, `source`, `created_at`, `summary`, and `tags`.
5. Put the exact insight text under `## Insight`.
6. Leave `## Context / why it matters` blank unless the user included extra context.
7. Prefer `mole insight "<text>"` when the CLI is available. It writes the file, registers the source, opens a `raw` lifecycle record, and adds the insight to its month's register.
   - When the insight is one finding from a larger exercise, such as a survey, interview or workshop, add `--study "<label>"` with the same label for every finding from that exercise, for example `--study "2026-11 onboarding survey"`. Use a neutral label, not a participant's name.
8. End by telling the user where it was saved and suggest synthesising the inbox next.

Do not over-analyse the insight unless asked.
