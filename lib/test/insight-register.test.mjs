import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerSource, registerAttachment, reconcileSource } from '../source-registry.mjs';
import { ingestPrivateCapture, purgeRaw } from '../privacy.mjs';
import { inspectInboxDuplicates, recordDuplicateDecision } from '../inbox-duplicates.mjs';
import { validateWorkspace } from '../workspace-validation.mjs';
import {
  backfillInsightEntries,
  buildInsightReport,
  correctInsightEntry,
  describeInsight,
  ensureInsightEntry,
  listSavedRevisions,
  monthPeriod,
  normalizeStudy,
  previewInsightRegister,
  readInsightEntry,
  readReportingTimezone,
  readSavedRevision,
  recordCapturedInsight,
  reviseInsightRegister,
  saveInsightRegister
} from '../insight-register.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../cli/mole.mjs');

function fixture(t, { timezone } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mole-insights-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '6-raw/inbox'), { recursive: true });
  if (timezone) fs.writeFileSync(path.join(root, 'mole.instance.yaml'), `instance_name: test\ncascade_version: 0.4.0\nreporting_timezone: ${timezone}\n`);
  return root;
}

/** A CLI-style capture: privacy-managed file, source record, register entry. */
function capture(root, text, { at, study = null } = {}) {
  const captured = ingestPrivateCapture(root, { content: `${text}\n`, now: at });
  registerSource(root, { source_id: captured.record.source_id, path: captured.path, source_type: 'note', captured_at: at, channel: 'cli', original_date: at.slice(0, 10) });
  recordCapturedInsight(root, { sourceId: captured.record.source_id, capturedAt: at, text, study, channel: 'cli', now: at });
  return { sourceId: captured.record.source_id, path: captured.path };
}

/** A legacy file registered later, as `mole source register` does. */
function registerLegacy(root, name, content, { registeredAt = '2026-12-02T10:00:00Z' } = {}) {
  const relative = `6-raw/inbox/${name}`;
  fs.writeFileSync(path.join(root, relative), content);
  const { source_id: sourceId } = registerSource(root, { path: relative, source_type: 'file', now: registeredAt, captured_at: registeredAt });
  return sourceId;
}

test('findings from two studies count separately and share their study reference', (t) => {
  const root = fixture(t);
  for (let index = 0; index < 12; index += 1) capture(root, `Survey finding ${index}`, { at: `2026-11-03T10:${String(index).padStart(2, '0')}:00.000Z`, study: 'Nov onboarding survey' });
  for (let index = 0; index < 12; index += 1) capture(root, `Interview finding ${index}`, { at: `2026-11-20T15:${String(index).padStart(2, '0')}:00.000Z`, study: 'Admin interviews' });
  capture(root, 'A loose observation', { at: '2026-11-25T09:00:00.000Z' });

  const report = buildInsightReport(root, { month: '2026-11', now: '2026-12-05T00:00:00Z' });
  assert.equal(report.total, 25);
  assert.equal(report.entries.length, report.total);
  assert.equal(report.independent_sources, 3);
  assert.deepEqual(report.studies, [{ ref: 'Admin interviews', count: 12 }, { ref: 'Nov onboarding survey', count: 12 }]);
  assert.equal(report.entries[0].study, 'Nov onboarding survey');
  assert.match(report.entries[0].source_record, /^governance\/sources\/records\/src_/);
  assert.equal(report.definition.counting_unit, 'captured_insight');
  assert.equal(report.reporting_timezone, 'UTC');
  assert.equal(buildInsightReport(root, { month: '2026-10', now: '2026-12-05T00:00:00Z' }).total, 0);
});

test('exact duplicates: decided copies are excluded with their target, undecided ones are flagged', (t) => {
  const root = fixture(t);
  // Duplicate checks need live, unexpired raw files, so capture within the TTL.
  const base = Date.now() - 60 * 60 * 1000;
  const at = (minutes) => new Date(base + minutes * 60 * 1000).toISOString();
  const month = at(0).slice(0, 7);
  const original = capture(root, 'Checkout loses the saved address', { at: at(0) });
  const retry = capture(root, 'Checkout loses the saved address', { at: at(5) });
  const syncCopy = capture(root, 'Checkout loses the saved address', { at: at(6) });
  for (const item of [original, retry, syncCopy]) inspectInboxDuplicates(root, item.sourceId, { near: false });
  const options = { month, timezone: 'UTC' };

  let report = buildInsightReport(root, options);
  assert.equal(report.total, 3);
  assert.equal(report.ambiguous_duplicates.length, 3);

  recordDuplicateDecision(root, { sourceId: retry.sourceId, targetId: original.sourceId, status: 'duplicate', actor: 'reviewer', reason: 'retry', confirmHuman: true });
  report = buildInsightReport(root, options);
  assert.equal(report.total, 2);
  assert.deepEqual(report.excluded.map((entry) => [entry.source_id, entry.reason, entry.target_source_id]), [[retry.sourceId, 'duplicate', original.sourceId]]);
  // The sync copy still matches the original and has no decision, so it is counted and flagged.
  assert.deepEqual(report.ambiguous_duplicates.map((item) => item.source_id).sort(), [original.sourceId, syncCopy.sourceId].sort());

  recordDuplicateDecision(root, { sourceId: syncCopy.sourceId, targetId: original.sourceId, status: 'distinct', actor: 'reviewer', reason: 'separate-event', confirmHuman: true });
  report = buildInsightReport(root, options);
  assert.equal(report.total, 2);
  assert.equal(report.ambiguous_duplicates.length, 0);
});

test('archive moves, retries and raw purge keep one entry in its original month', (t) => {
  const root = fixture(t);
  const item = capture(root, 'Teams want SSO before rollout', { at: '2026-10-30T22:00:00.000Z', study: 'Enterprise calls' });
  assert.equal(recordCapturedInsight(root, { sourceId: item.sourceId, capturedAt: '2026-10-30T22:00:00.000Z', text: 'Teams want SSO before rollout', study: 'Enterprise calls', now: '2026-11-15T00:00:00Z' }).created_at, '2026-10-30T22:00:00.000Z');
  assert.throws(() => recordCapturedInsight(root, { sourceId: item.sourceId, capturedAt: '2026-10-30T22:00:00.000Z', text: 'x', study: 'Another study' }), /already exists with a different study/);

  fs.mkdirSync(path.join(root, '6-raw/inbox/archive'), { recursive: true });
  const archived = `6-raw/inbox/archive/${item.sourceId}.md`;
  fs.renameSync(path.join(root, item.path), path.join(root, archived));
  reconcileSource(root, item.sourceId, archived);
  ensureInsightEntry(root, item.sourceId);

  purgeRaw(root, { apply: true, now: new Date('2027-01-01T00:00:00Z') });
  assert.equal(fs.existsSync(path.join(root, archived)), false);

  const october = buildInsightReport(root, { month: '2026-10', now: '2027-01-02T00:00:00Z' });
  assert.equal(october.total, 1);
  assert.equal(october.entries[0].description, 'Teams want SSO before rollout');
  assert.equal(october.entries[0].study, 'Enterprise calls');
  assert.equal(buildInsightReport(root, { month: '2026-11', now: '2027-01-02T00:00:00Z' }).total, 0);
  assert.equal(fs.readdirSync(path.join(root, 'governance/insights/entries')).length, 1);
});

test('late registration recovers the original capture month; unknown dates stay visible and uncounted', (t) => {
  const root = fixture(t);
  const fromFrontmatter = registerLegacy(root, 'call-notes.md', '---\ncreated_at: 2026-10-14T09:00:00Z\nsummary: Buyers ask for usage-based pricing\n---\nNotes\n');
  const fromFilename = registerLegacy(root, '2026-10-31-workshop.md', '# Workshop\n\nPeople wanted clearer roles\n');
  const undated = registerLegacy(root, 'misc.md', 'Undated observation about search\n');
  for (const id of [fromFrontmatter, fromFilename, undated]) ensureInsightEntry(root, id);

  assert.equal(readInsightEntry(root, fromFrontmatter).date_basis, 'file_metadata');
  assert.equal(readInsightEntry(root, fromFilename).date_basis, 'filename_date');
  assert.equal(readInsightEntry(root, undated).date_basis, 'unknown');

  const october = buildInsightReport(root, { month: '2026-10', now: '2026-12-05T00:00:00Z' });
  assert.deepEqual(october.entries.map((entry) => entry.source_id).sort(), [fromFrontmatter, fromFilename].sort());
  assert.equal(october.entries.find((entry) => entry.source_id === fromFrontmatter).description, 'Buyers ask for usage-based pricing');
  assert.equal(october.entries.find((entry) => entry.source_id === fromFrontmatter).description_status, 'recovered');
  assert.deepEqual(october.boundary_uncertain, [fromFilename]);

  const december = buildInsightReport(root, { month: '2026-12', now: '2026-12-05T00:00:00Z' });
  assert.equal(december.total, 0);
  assert.deepEqual(december.undated.map((entry) => entry.source_id), [undated]);

  const fixed = correctInsightEntry(root, undated, { capturedAt: '2026-09-12', reason: 'Date from the meeting calendar', actor: 'Pat', actorType: 'human' });
  assert.equal(fixed.date_basis, 'corrected');
  assert.equal(fixed.corrections[0].previous, null);
  assert.equal(buildInsightReport(root, { month: '2026-09', now: '2026-12-05T00:00:00Z' }).total, 1);
  assert.throws(() => correctInsightEntry(root, undated, { study: 'x', reason: 'r', actor: 'bot', actorType: 'agent' }), /human/);
});

test('backfill derives entries for sources registered before registers existed', (t) => {
  const root = fixture(t);
  const relative = '6-raw/inbox/2026-08-02-note.md';
  fs.writeFileSync(path.join(root, relative), 'An old note\n');
  const { source_id: sourceId } = registerSource(root, { path: relative, source_type: 'file' });
  const preview = backfillInsightEntries(root);
  assert.equal(preview.missing, 1);
  assert.deepEqual(preview.created, []);
  assert.equal(readInsightEntry(root, sourceId), null);
  // A preview already shows the derived entry, and flags it as not stored.
  assert.deepEqual(buildInsightReport(root, { month: '2026-08', now: '2026-12-05T00:00:00Z' }).derived_entries, [sourceId]);
  const applied = backfillInsightEntries(root, { apply: true });
  assert.deepEqual(applied.created, [sourceId]);
  assert.deepEqual(applied.by_date_basis, { filename_date: 1 });
  assert.equal(backfillInsightEntries(root).missing, 0);
});

test('attachments, importer artefacts and synthesis outputs are not insights', (t) => {
  const root = fixture(t);
  const parent = capture(root, 'Screenshot shows the broken export', { at: '2026-11-04T10:00:00.000Z' });
  fs.writeFileSync(path.join(root, '6-raw/inbox/shot.png'), 'png-bytes');
  registerAttachment(root, parent.sourceId, '6-raw/inbox/shot.png');
  fs.mkdirSync(path.join(root, '6-raw/imports'), { recursive: true });
  fs.writeFileSync(path.join(root, '6-raw/imports/release.md'), '# Release 2026-11-05\n');
  registerSource(root, { path: '6-raw/imports/release.md', source_type: 'export', captured_by: 'mole-import' });
  fs.mkdirSync(path.join(root, '5-evidence'), { recursive: true });
  fs.writeFileSync(path.join(root, '5-evidence/2026-11-06-synthesis.md'), 'Synthesis\n');
  registerSource(root, { path: '5-evidence/2026-11-06-synthesis.md', source_type: 'file' });

  const report = buildInsightReport(root, { month: '2026-11', now: '2026-12-05T00:00:00Z' });
  assert.deepEqual(report.entries.map((entry) => entry.source_id), [parent.sourceId]);
  assert.deepEqual(backfillInsightEntries(root).missing, 0);
});

test('reporting timezone decides the month and is recorded', (t) => {
  const root = fixture(t, { timezone: 'Asia/Tokyo' });
  assert.equal(readReportingTimezone(root), 'Asia/Tokyo');
  capture(root, 'Late-night capture in Tokyo', { at: '2026-10-31T16:30:00.000Z' });
  const november = buildInsightReport(root, { month: '2026-11', now: '2026-12-05T00:00:00Z' });
  assert.equal(november.total, 1);
  assert.equal(november.period_start, '2026-10-31T15:00:00.000Z');
  assert.equal(buildInsightReport(root, { month: '2026-10', now: '2026-12-05T00:00:00Z' }).total, 0);
  assert.equal(buildInsightReport(root, { month: '2026-10', timezone: 'UTC', now: '2026-12-05T00:00:00Z' }).total, 1);
  assert.deepEqual(monthPeriod('2026-03', 'Europe/London'), { start: '2026-03-01T00:00:00.000Z', end: '2026-03-31T23:00:00.000Z' });

  fs.writeFileSync(path.join(root, 'mole.instance.yaml'), 'reporting_timezone: Mars/Olympus\n');
  assert.throws(() => readReportingTimezone(root), /Unknown reporting timezone/);
});

test('a saved month is frozen; later changes need an explicit human revision', (t) => {
  const root = fixture(t);
  capture(root, 'First October insight', { at: '2026-10-02T10:00:00.000Z' });
  capture(root, 'Second October insight', { at: '2026-10-09T10:00:00.000Z' });

  assert.throws(() => saveInsightRegister(root, { month: '2026-10', actor: 'Pat', actorType: 'human', now: '2026-10-20T00:00:00Z' }), /has not ended/);
  const r1 = saveInsightRegister(root, { month: '2026-10', actor: 'mole-agent', actorType: 'agent', now: '2026-11-02T09:00:00Z' });
  assert.equal(r1.revision, 1);
  assert.equal(r1.total, 2);
  assert.equal(r1.partial, false);
  assert.throws(() => saveInsightRegister(root, { month: '2026-10', actor: 'Pat', actorType: 'human', now: '2026-11-03T00:00:00Z' }), /already saved/);

  const r1Json = fs.readFileSync(path.join(root, 'governance/insights/registers/2026-10/r1.json'), 'utf8');
  const r1Markdown = fs.readFileSync(path.join(root, 'governance/insights/registers/2026-10/r1.md'), 'utf8');
  assert.match(r1Markdown, /\*\*2 captured insights from 2 independent sources\*\*, October 2026, UTC\./);

  // A capture registered late, dated in October.
  const late = registerLegacy(root, 'late.md', '---\ncreated_at: 2026-10-28T12:00:00Z\nsummary: Found in a shared drive\n---\n', { registeredAt: '2026-11-10T00:00:00Z' });
  ensureInsightEntry(root, late);

  const preview = previewInsightRegister(root, { month: '2026-10', now: '2026-11-11T00:00:00Z' });
  assert.equal(preview.status, 'saved');
  assert.equal(preview.total, 2);
  assert.deepEqual(preview.drift.added, [late]);
  assert.equal(preview.drift.current_total, 3);

  assert.throws(() => reviseInsightRegister(root, { month: '2026-10', actor: 'bot', actorType: 'agent', reason: 'late file', now: '2026-11-11T00:00:00Z' }), /human/);
  assert.throws(() => reviseInsightRegister(root, { month: '2026-10', actor: 'Pat', actorType: 'human', now: '2026-11-11T00:00:00Z' }), /reason/);
  const r2 = reviseInsightRegister(root, { month: '2026-10', actor: 'Pat', actorType: 'human', reason: 'Late registration of a shared-drive note', now: '2026-11-11T00:00:00Z' });
  assert.equal(r2.revision, 2);
  assert.equal(r2.previous_total, 2);
  assert.equal(r2.revised_total, 3);
  assert.deepEqual(r2.added, [late]);
  assert.deepEqual(r2.removed, []);
  assert.equal(r2.reason, 'Late registration of a shared-drive note');
  assert.deepEqual(listSavedRevisions(root, '2026-10'), [1, 2]);
  assert.equal(fs.readFileSync(path.join(root, 'governance/insights/registers/2026-10/r1.json'), 'utf8'), r1Json);
  assert.equal(fs.readFileSync(path.join(root, 'governance/insights/registers/2026-10/r1.md'), 'utf8'), r1Markdown);
  assert.equal(readSavedRevision(root, '2026-10', 1).total, 2);
  assert.match(fs.readFileSync(path.join(root, 'governance/insights/registers/2026-10/current.md'), 'utf8'), /Previous total \(revision 1\): 2/);
  assert.throws(() => reviseInsightRegister(root, { month: '2026-10', actor: 'Pat', actorType: 'human', reason: 'again', now: '2026-11-12T00:00:00Z' }), /nothing to revise/);

  // A timezone change does not touch saved revisions but shows as drift.
  const previewTokyo = previewInsightRegister(root, { month: '2026-10', timezone: 'Asia/Tokyo', now: '2026-11-12T00:00:00Z' });
  assert.equal(previewTokyo.total, 3);
  assert.deepEqual(previewTokyo.drift.definition_changes, [{ field: 'reporting_timezone', from: 'UTC', to: 'Asia/Tokyo' }]);
});

test('saving keeps a register reproducible after the raw files are purged', (t) => {
  const root = fixture(t);
  const relative = '6-raw/inbox/2026-10-05-note.md';
  fs.writeFileSync(path.join(root, relative), 'Old note without metadata\n');
  const { source_id: sourceId } = registerSource(root, { path: relative, source_type: 'file' });
  const saved = saveInsightRegister(root, { month: '2026-10', actor: 'Pat', actorType: 'human', now: '2026-11-02T00:00:00Z' });
  assert.equal(saved.total, 1);
  // Saving stored the derived entry, so deleting the file changes nothing.
  assert.equal(readInsightEntry(root, sourceId).date_basis, 'filename_date');
  fs.rmSync(path.join(root, relative));
  assert.equal(previewInsightRegister(root, { month: '2026-10', now: '2026-11-03T00:00:00Z' }).drift.has_drift, false);
});

test('descriptions and study labels never carry sensitive values', (t) => {
  const root = fixture(t);
  assert.equal(describeInsight('Call me on +44 20 7946 0000 about renewal').description_status, 'withheld_sensitive');
  assert.equal(describeInsight('The admin password policy confuses people').description_status, 'withheld_sensitive');
  assert.equal(describeInsight('Contact [EMAIL] about [CUSTOMER_ID] renewal').description, 'Contact [EMAIL] about [CUSTOMER_ID] renewal');
  assert.equal(describeInsight(`${'a'.repeat(200)}`).description.length, 120);
  assert.throws(() => normalizeStudy('customer_id: 12345'), /sensitive/);
  assert.throws(() => normalizeStudy('x'.repeat(81)), /at most 80/);

  // Legacy files were never privacy-cleaned, so their recovered text is re-scanned.
  const sourceId = registerLegacy(root, '2026-11-04-call.md', 'Renewal blocked on the patient record export\n');
  ensureInsightEntry(root, sourceId);
  const entry = readInsightEntry(root, sourceId);
  assert.equal(entry.description, null);
  assert.equal(entry.description_status, 'withheld_sensitive');
  const saved = saveInsightRegister(root, { month: '2026-11', actor: 'Pat', actorType: 'human', now: '2026-12-02T00:00:00Z' });
  const markdown = fs.readFileSync(path.join(root, 'governance/insights/registers/2026-11/r1.md'), 'utf8');
  assert.doesNotMatch(markdown, /patient/);
  assert.match(markdown, /Description withheld/);
  assert.equal(saved.entries[0].description, null);
});

test('validate reports a tampered total and a stale current.md', (t) => {
  const root = fixture(t);
  capture(root, 'One insight', { at: '2026-10-02T10:00:00.000Z' });
  saveInsightRegister(root, { month: '2026-10', actor: 'Pat', actorType: 'human', now: '2026-11-02T00:00:00Z' });
  const codes = () => validateWorkspace(root).findings.map((finding) => finding.code).filter((code) => code.startsWith('INSIGHT'));
  assert.deepEqual(codes(), []);

  fs.appendFileSync(path.join(root, 'governance/insights/registers/2026-10/current.md'), 'edited\n');
  assert.deepEqual(codes(), ['INSIGHT_REGISTER_CURRENT_STALE']);

  const file = path.join(root, 'governance/insights/registers/2026-10/r1.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...saved, total: 5 }));
  assert.ok(codes().includes('INSIGHT_REGISTER_INVALID'));
});

test('CLI captures with --study, previews, saves and refuses a second save', (t) => {
  const root = fixture(t);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, MOLE_CAPTURED_BY: 'tester' } });
  let result = run('insight', '--study', '2026 pricing survey', 'Buyers compare us with spreadsheets');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Study: 2026 pricing survey/);
  result = run('insight', '--study', 'api_key: abc', 'Another');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Nothing was captured/);

  const month = new Date().toISOString().slice(0, 7);
  result = run('insights', 'report', '--month', month, '--format', 'json');
  assert.equal(result.status, 0, result.stderr);
  const preview = JSON.parse(result.stdout);
  assert.equal(preview.status, 'preview');
  assert.equal(preview.total, 1);
  assert.equal(preview.entries[0].study, '2026 pricing survey');

  result = run('insights', 'report', '--month', month);
  assert.match(result.stdout, /\*\*1 captured insight from 1 independent source\*\*/);

  result = run('insights', 'report', '--month', month, '--save', '--actor', 'Pat', '--actor-type', 'human');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /has not ended/);
  result = run('insights', 'report', '--month', month, '--save', '--actor', 'Pat', '--actor-type', 'human', '--allow-open');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Partial: saved before the month ended/);
  result = run('insights', 'report', '--month', month, '--save', '--actor', 'Pat', '--actor-type', 'human', '--allow-open');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /already saved/);
  result = run('insights', 'report', '--month', 'November');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /YYYY-MM/);
  result = run('insights', 'report', '--month', month, '--revision', '1', '--format', 'json');
  assert.equal(JSON.parse(result.stdout).revision, 1);
});
