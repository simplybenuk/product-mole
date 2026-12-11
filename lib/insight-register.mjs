import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isSourceId, listSourceRecords, readSourceRecord, toWorkspaceRelativePath } from './source-registry.mjs';
import { readDuplicateLedger } from './inbox-duplicates.mjs';
import { assertSafeMetadata, scanSensitiveText } from './privacy-policy.mjs';

/**
 * Monthly insight registers (issue #75).
 *
 * One entry per captured insight lives in governance/insights/entries/, keyed
 * by source ID and dated by when the insight was captured.  A monthly report
 * lists the entries whose capture date falls in a calendar month in the
 * workspace's reporting timezone.  Saving freezes a month as revision 1; any
 * later change is a new revision that keeps the earlier figure and list.
 *
 * Nothing here reads raw text into a register except the short cleaned
 * description, which is re-scanned and withheld on any match.
 */

export const INSIGHT_ENTRY_SCHEMA_VERSION = 1;
export const INSIGHT_REGISTER_SCHEMA_VERSION = 1;
export const INSIGHT_DEFINITION_VERSION = 'insight-register-1';
export const INSIGHTS_REL_PATH = 'governance/insights';
export const DESCRIPTION_MAX_LENGTH = 120;
export const STUDY_MAX_LENGTH = 80;

const ENTRIES_REL = `${INSIGHTS_REL_PATH}/entries`;
const REGISTERS_REL = `${INSIGHTS_REL_PATH}/registers`;
const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_RECOVERY_BYTES = 2 * 1024 * 1024;

export const DATE_BASES = Object.freeze(['capture_command', 'source_original_date', 'file_metadata', 'filename_date', 'corrected', 'unknown']);
export const DESCRIPTION_STATUSES = Object.freeze(['captured', 'recovered', 'withheld_sensitive', 'unavailable']);
export const ENTRY_CHANNELS = Object.freeze(['cli', 'ui', 'quarantine_release', 'registered', 'migrated']);
export const SAVE_ACTOR_TYPES = Object.freeze(['human', 'agent']);

export const INSIGHT_DEFINITION = Object.freeze({
  version: INSIGHT_DEFINITION_VERSION,
  counting_unit: 'captured_insight',
  counting_unit_label: 'One captured input: a registered raw capture or raw file.',
  inclusion: Object.freeze([
    'Registered sources of type note, file or export whose path is or was under 6-raw/ (not quarantine or staging).',
    'Dated by original capture time, in the reporting timezone. Registration, migration, processing, archiving and purge dates are never used.'
  ]),
  exclusion: Object.freeze([
    'Attachments (sources with a parent source).',
    'Sources a duplicate decision marks duplicate or superseded. Their target is counted instead.',
    'Release and analytics artefacts registered by the managed importers.',
    'Synthesis outputs: evidence, context, summaries, indexes and reports outside 6-raw/.',
    'Sources with no recoverable capture date. They are listed as undated and never counted.'
  ])
});

export const INSIGHT_REGISTER_CAVEAT = 'This register counts captured insights. It does not measure product success, research quality, or workflow activity; see `mole metrics` for processing and review-state counts.';

export class InsightRegisterError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'InsightRegisterError';
    this.code = code;
    Object.assign(this, details);
  }
}

const fail = (message, code, details) => { throw new InsightRegisterError(message, code, details); };

// ---------------------------------------------------------------------------
// Paths and files

/** Resolve a workspace-relative path, refusing any symlinked component. */
function safePath(root, relative) {
  toWorkspaceRelativePath(root, relative);
  let current = path.resolve(root);
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    let stat = null;
    try { stat = fs.lstatSync(current); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat?.isSymbolicLink()) fail(`Refusing to use ${relative}: a link in the path could lead outside the workspace. Replace the link with a folder.`, 'INSIGHT_PATH_LINK', { path: relative });
  }
  return current;
}

function readJson(root, relative) {
  const file = safePath(root, relative);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { fail(`${relative} cannot be read as JSON.`, 'INSIGHT_FILE_INVALID', { path: relative }); }
}

function writeFileAtomic(root, relative, text, { exclusive = false } = {}) {
  const file = safePath(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  safePath(root, relative);
  if (exclusive) {
    fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' });
    return;
  }
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(temporary, file);
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
export const entryRelPath = (sourceId) => `${ENTRIES_REL}/${sourceId}.json`;
export const registerDirRelPath = (month) => `${REGISTERS_REL}/${month}`;
const revisionRel = (month, revision, ext) => `${registerDirRelPath(month)}/r${revision}.${ext}`;
const sourceRecordLink = (sourceId) => `governance/sources/records/${sourceId}.json`;

// ---------------------------------------------------------------------------
// Time

export function assertMonth(month) {
  if (typeof month !== 'string' || !MONTH_PATTERN.test(month)) fail('Give the month as YYYY-MM, such as 2026-11.', 'INVALID_MONTH');
  return month;
}

export function assertTimezone(timezone) {
  if (typeof timezone !== 'string' || !timezone.trim()) fail('The reporting timezone must be an IANA name such as Europe/London.', 'INVALID_TIMEZONE');
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); }
  catch { fail(`Unknown reporting timezone "${timezone}". Use an IANA name such as Europe/London or UTC.`, 'INVALID_TIMEZONE'); }
  return timezone;
}

const formatters = new Map();
function zonedParts(ms, timezone) {
  if (!formatters.has(timezone)) {
    formatters.set(timezone, new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }));
  }
  const parts = Object.fromEntries(formatters.get(timezone).formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute), second: Number(parts.second) };
}

function offsetMs(ms, timezone) {
  const p = zonedParts(ms, timezone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** The UTC instant of local midnight on the first day of a month. */
function monthStartUtc(year, month, timezone) {
  const guess = Date.UTC(year, month - 1, 1);
  let instant = guess - offsetMs(guess, timezone);
  instant = guess - offsetMs(instant, timezone);
  return instant;
}

export function monthPeriod(month, timezone) {
  const [, year, mm] = assertMonth(month).match(MONTH_PATTERN);
  const y = Number(year);
  const m = Number(mm);
  const start = monthStartUtc(y, m, timezone);
  const end = m === 12 ? monthStartUtc(y + 1, 1, timezone) : monthStartUtc(y, m + 1, timezone);
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

export function monthOfInstant(iso, timezone) {
  const p = zonedParts(Date.parse(iso), timezone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}`;
}

function isCalendarDate(value) {
  const match = typeof value === 'string' && value.match(DATE_PATTERN);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.getUTCFullYear() === Number(match[1]) && date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3]);
}

/** An ISO timestamp with an explicit zone; anything else is ambiguous. */
function isZonedInstant(value) {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function lastDayOfMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// ---------------------------------------------------------------------------
// Workspace settings

/** Read `reporting_timezone` from mole.instance.yaml; UTC when unset. */
export function readReportingTimezone(instanceRoot) {
  const root = path.resolve(String(instanceRoot));
  let text = '';
  try { text = fs.readFileSync(safePath(root, 'mole.instance.yaml'), 'utf8'); }
  catch (error) {
    if (error instanceof InsightRegisterError) throw error;
    return 'UTC';
  }
  const match = text.match(/^reporting_timezone[ \t]*:[ \t]*(.*)$/m);
  if (!match) return 'UTC';
  const value = match[1].trim().replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
  if (!value || value === 'null' || value === '~') return 'UTC';
  return assertTimezone(value);
}

// ---------------------------------------------------------------------------
// Descriptions and studies

/** A single cleaned line of at most 120 characters, or a withheld status. */
export function describeInsight(text, { recovered = false } = {}) {
  const line = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!line) return { description: null, description_status: 'unavailable' };
  const description = line.length > DESCRIPTION_MAX_LENGTH ? `${line.slice(0, DESCRIPTION_MAX_LENGTH - 1).trimEnd()}…` : line;
  const scan = scanSensitiveText(description);
  if (scan.outcome !== 'no_rule_match' || scan.cleaned !== description) {
    return { description: null, description_status: 'withheld_sensitive' };
  }
  return { description, description_status: recovered ? 'recovered' : 'captured' };
}

/** Validate a study reference given at capture or correction time. */
export function normalizeStudy(value) {
  if (value === undefined || value === null) return null;
  const ref = String(value).replace(/\s+/g, ' ').trim();
  if (!ref) fail('A study reference cannot be empty.', 'INVALID_STUDY');
  if (ref.length > STUDY_MAX_LENGTH) fail(`A study reference can be at most ${STUDY_MAX_LENGTH} characters.`, 'INVALID_STUDY');
  if (/[\u0000-\u001f\u007f-\u009f]/.test(ref)) fail('A study reference must be a single line of text.', 'INVALID_STUDY');
  try { assertSafeMetadata(ref); }
  catch { fail('The study reference looks like it contains sensitive data. Use a neutral label such as "2026-11 onboarding survey".', 'INVALID_STUDY'); }
  return { ref };
}

// ---------------------------------------------------------------------------
// Entries

export function validateInsightEntry(entry) {
  const errors = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return ['entry must be an object'];
  const allowed = new Set(['schema_version', 'source_id', 'captured_at', 'captured_date', 'date_basis', 'date_precision',
    'description', 'description_status', 'study', 'channel', 'created_at', 'corrections']);
  for (const key of Object.keys(entry)) if (!allowed.has(key)) errors.push(`unknown field ${key}`);
  if (entry.schema_version !== INSIGHT_ENTRY_SCHEMA_VERSION) errors.push('schema_version must be 1');
  if (!isSourceId(entry.source_id)) errors.push('source_id is invalid');
  if (!DATE_BASES.includes(entry.date_basis)) errors.push('date_basis is invalid');
  if (entry.date_precision === 'instant') {
    if (!isZonedInstant(entry.captured_at) || entry.captured_date !== null) errors.push('an instant entry needs captured_at and a null captured_date');
  } else if (entry.date_precision === 'day') {
    if (!isCalendarDate(entry.captured_date) || entry.captured_at !== null) errors.push('a day entry needs captured_date and a null captured_at');
  } else if (entry.date_precision === null) {
    if (entry.captured_at !== null || entry.captured_date !== null || entry.date_basis !== 'unknown') errors.push('an undated entry needs null dates and date_basis unknown');
  } else errors.push('date_precision is invalid');
  if (entry.date_basis === 'unknown' && entry.date_precision !== null) errors.push('date_basis unknown needs null dates');
  if (!DESCRIPTION_STATUSES.includes(entry.description_status)) errors.push('description_status is invalid');
  if (['captured', 'recovered'].includes(entry.description_status)) {
    if (typeof entry.description !== 'string' || !entry.description || entry.description.length > DESCRIPTION_MAX_LENGTH) errors.push('description is invalid');
  } else if (entry.description !== null) errors.push('a withheld or unavailable description must be null');
  if (entry.study !== null && (typeof entry.study !== 'object' || typeof entry.study.ref !== 'string' || Object.keys(entry.study).join() !== 'ref')) errors.push('study is invalid');
  if (!ENTRY_CHANNELS.includes(entry.channel)) errors.push('channel is invalid');
  if (!isZonedInstant(entry.created_at)) errors.push('created_at is invalid');
  if (!Array.isArray(entry.corrections)) errors.push('corrections must be an array');
  return errors;
}

export function readInsightEntry(instanceRoot, sourceId) {
  const root = path.resolve(String(instanceRoot));
  if (!isSourceId(sourceId)) fail(`Invalid source ID: ${sourceId}`, 'INVALID_SOURCE_ID');
  const relative = entryRelPath(sourceId);
  if (!fs.existsSync(safePath(root, relative))) return null;
  const entry = readJson(root, relative);
  const errors = validateInsightEntry(entry);
  if (errors.length || entry.source_id !== sourceId) fail(`Invalid insight entry ${relative}: ${errors.join('; ') || 'source ID does not match the file name'}.`, 'INSIGHT_ENTRY_INVALID', { path: relative, errors });
  return entry;
}

/** Every stored entry, keyed by source ID. Invalid files are returned separately. */
export function listInsightEntries(instanceRoot) {
  const root = path.resolve(String(instanceRoot));
  const dir = safePath(root, ENTRIES_REL);
  const entries = new Map();
  const invalid = [];
  if (!fs.existsSync(dir)) return { entries, invalid };
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const sourceId = name.slice(0, -5);
    try {
      const entry = readInsightEntry(root, sourceId);
      if (entry) entries.set(sourceId, entry);
    } catch (error) {
      invalid.push({ path: `${ENTRIES_REL}/${name}`, error: error.message });
    }
  }
  return { entries, invalid };
}

const SAME_IDENTITY_FIELDS = ['captured_at', 'captured_date', 'date_basis', 'date_precision', 'study'];

function writeEntry(root, entry) {
  const errors = validateInsightEntry(entry);
  if (errors.length) fail(`Refusing to write an invalid insight entry: ${errors.join('; ')}.`, 'INSIGHT_ENTRY_INVALID', { errors });
  assertSafeMetadata(entry.study?.ref ?? null);
  const relative = entryRelPath(entry.source_id);
  try {
    writeFileAtomic(root, relative, json(entry), { exclusive: true });
    return { entry, created: true };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const existing = readInsightEntry(root, entry.source_id);
  const conflicts = SAME_IDENTITY_FIELDS.filter((field) => JSON.stringify(existing[field]) !== JSON.stringify(entry[field]));
  if (conflicts.length) {
    fail(`The insight entry for ${entry.source_id} already exists with a different ${conflicts.join(', ')}. Use "mole insights correct" to change it.`,
      'INSIGHT_ENTRY_CONFLICT', { source_id: entry.source_id, conflicts });
  }
  return { entry: existing, created: false };
}

/**
 * Write the entry for a capture made by the CLI, the UI, or a privacy
 * release.  `text` is the already-cleaned capture text.  A retry with the same
 * source ID returns the existing entry.
 */
export function recordCapturedInsight(instanceRoot, options = {}) {
  const root = path.resolve(String(instanceRoot));
  const { sourceId, capturedAt, text, study = null, channel = 'cli', now = new Date() } = options;
  if (!isSourceId(sourceId)) fail(`Invalid source ID: ${sourceId}`, 'INVALID_SOURCE_ID');
  if (!['cli', 'ui', 'quarantine_release'].includes(channel)) fail(`Unsupported capture channel: ${channel}`, 'INVALID_CHANNEL');
  const captured = new Date(capturedAt);
  if (Number.isNaN(captured.getTime())) fail('A capture time is required.', 'INVALID_TIMESTAMP');
  const normalizedStudy = study && typeof study === 'object' ? normalizeStudy(study.ref) : normalizeStudy(study);
  return writeEntry(root, {
    schema_version: INSIGHT_ENTRY_SCHEMA_VERSION,
    source_id: sourceId,
    captured_at: captured.toISOString(),
    captured_date: null,
    date_basis: 'capture_command',
    date_precision: 'instant',
    ...describeInsight(text),
    study: normalizedStudy,
    channel,
    created_at: new Date(now).toISOString(),
    corrections: []
  }).entry;
}

// ---------------------------------------------------------------------------
// Which sources are insights

const RAW_EXCLUDED_PREFIXES = ['6-raw/quarantine/', '6-raw/staging/'];

function sourcePaths(record) {
  return [record.original_path, record.current_path, ...(record.path_history || []).map((item) => item.path)].filter((value) => typeof value === 'string' && value);
}

/** True when a source record is a captured insight under the register rules. */
export function isInsightSource(record) {
  if (!record || !['note', 'file', 'export'].includes(record.source_type)) return false;
  if (record.parent_source_id) return false;
  if (record.captured_by === 'mole-import') return false;
  return sourcePaths(record).some((item) => item.startsWith('6-raw/') && !RAW_EXCLUDED_PREFIXES.some((prefix) => item.startsWith(prefix)));
}

function channelOf(record) {
  if (record.channel === 'cli') return 'cli';
  if (record.channel === 'ui') return 'ui';
  if (record.channel === 'privacy-review') return 'quarantine_release';
  if (record.channel === 'lifecycle-migration') return 'migrated';
  return 'registered';
}

// ---------------------------------------------------------------------------
// Legacy recovery

function readSmallText(root, relative) {
  if (!relative) return null;
  try {
    const file = safePath(root, relative);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_RECOVERY_BYTES) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
  } catch {
    return null;
  }
}

function frontmatterOf(text) {
  const source = String(text ?? '').replace(/^﻿/, '');
  const opener = source.match(/^---[ \t]*\r?\n/);
  if (!opener) return { fields: {}, body: source };
  const lines = source.slice(opener[0].length).split(/\r?\n/);
  const fields = {};
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) return { fields, body: lines.slice(index + 1).join('\n') };
    const match = line.match(/^([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (/^"(?:[^"\\]|\\.)*"$/.test(value)) { try { value = JSON.parse(value); } catch { /* keep as written */ } }
    else value = value.replace(/\s+#.*$/, '').replace(/^'(.*)'$/, '$1');
    fields[match[1]] = value;
  }
  return { fields: {}, body: source };
}

function descriptionText(text) {
  const { fields, body } = frontmatterOf(text);
  if (fields.summary) return fields.summary;
  const line = body.split(/\r?\n/).map((item) => item.trim()).find((item) => item && !item.startsWith('#') && !/^[-*]\s*$/.test(item) && !/^(?:---|\.\.\.)$/.test(item));
  if (line) return line.replace(/^[-*]\s+/, '');
  return fields.title || '';
}

function recoverDate(root, record, text) {
  if (isCalendarDate(record.original_date)) return { captured_at: null, captured_date: record.original_date, date_basis: 'source_original_date', date_precision: 'day' };
  if (text !== null) {
    const { fields } = frontmatterOf(text);
    for (const key of ['captured_at', 'created_at', 'date']) {
      const value = typeof fields[key] === 'string' ? fields[key].trim() : '';
      if (isZonedInstant(value)) return { captured_at: new Date(value).toISOString(), captured_date: null, date_basis: 'file_metadata', date_precision: 'instant' };
      const day = value.slice(0, 10);
      if (isCalendarDate(day)) return { captured_at: null, captured_date: day, date_basis: 'file_metadata', date_precision: 'day' };
    }
  }
  for (const item of [record.original_path, ...(record.path_history || []).map((entry) => entry.path)]) {
    if (typeof item !== 'string') continue;
    const match = path.posix.basename(item).match(/^(\d{4})-?(\d{2})-?(\d{2})(?=$|[T_.\s-])/);
    if (!match) continue;
    const day = `${match[1]}-${match[2]}-${match[3]}`;
    if (isCalendarDate(day)) return { captured_at: null, captured_date: day, date_basis: 'filename_date', date_precision: 'day' };
  }
  return { captured_at: null, captured_date: null, date_basis: 'unknown', date_precision: null };
}

/**
 * Work out the entry a source would have, without writing it.  Captures keep
 * their exact capture time.  Registered and migrated files never use the
 * registry's captured_at, which defaults to the registration time.
 */
export function deriveInsightEntry(instanceRoot, record, { now = new Date() } = {}) {
  const root = path.resolve(String(instanceRoot));
  const channel = channelOf(record);
  const text = readSmallText(root, record.current_path);
  const date = ['cli', 'ui', 'quarantine_release'].includes(channel) && isZonedInstant(record.captured_at)
    ? { captured_at: new Date(record.captured_at).toISOString(), captured_date: null, date_basis: 'capture_command', date_precision: 'instant' }
    : recoverDate(root, record, text);
  const description = text === null ? { description: null, description_status: 'unavailable' } : describeInsight(descriptionText(text), { recovered: true });
  return {
    schema_version: INSIGHT_ENTRY_SCHEMA_VERSION,
    source_id: record.source_id,
    ...date,
    ...description,
    study: null,
    channel,
    created_at: new Date(now).toISOString(),
    corrections: []
  };
}

/**
 * Write the entry for a newly registered or migrated source if it is an
 * insight and has none yet.  Returns null for sources that are not insights.
 */
export function ensureInsightEntry(instanceRoot, sourceId, options = {}) {
  const root = path.resolve(String(instanceRoot));
  const existing = readInsightEntry(root, sourceId);
  if (existing) return { entry: existing, created: false };
  const record = readSourceRecord(root, sourceId);
  if (!record || !isInsightSource(record)) return null;
  return writeEntry(root, deriveInsightEntry(root, record, options));
}

/** Create missing entries for existing insight sources. Dry run by default. */
export function backfillInsightEntries(instanceRoot, { apply = false, now = new Date() } = {}) {
  const root = path.resolve(String(instanceRoot));
  const { entries, invalid } = listInsightEntries(root);
  const missing = [];
  for (const record of listSourceRecords(root)) {
    if (!isInsightSource(record) || entries.has(record.source_id)) continue;
    missing.push(deriveInsightEntry(root, record, { now }));
  }
  const created = [];
  if (apply) for (const entry of missing) created.push(writeEntry(root, entry).entry.source_id);
  const byBasis = {};
  for (const entry of missing) byBasis[entry.date_basis] = (byBasis[entry.date_basis] || 0) + 1;
  return {
    apply,
    missing: missing.length,
    created,
    by_date_basis: byBasis,
    undated: missing.filter((entry) => entry.date_basis === 'unknown').map((entry) => entry.source_id),
    invalid_entries: invalid
  };
}

// ---------------------------------------------------------------------------
// Actors

function assertActor(actor, actorType, allowed) {
  const name = String(actor ?? '').trim();
  if (!name) fail('An actor is required. Pass --actor "<name>".', 'ACTOR_REQUIRED');
  if (name.length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) fail('The actor must be a single line of at most 80 characters.', 'INVALID_ACTOR');
  try { assertSafeMetadata(name); } catch { fail('The actor name must not contain sensitive data.', 'INVALID_ACTOR'); }
  if (!allowed.includes(actorType)) fail(`The actor type must be ${allowed.join(' or ')}.`, 'INVALID_ACTOR_TYPE');
  return { actor: name, actorType };
}

function assertReason(reason) {
  const text = String(reason ?? '').replace(/\s+/g, ' ').trim();
  if (!text) fail('A reason is required. Pass --reason "<why>".', 'REASON_REQUIRED');
  if (text.length > 500) fail('The reason can be at most 500 characters.', 'INVALID_REASON');
  try { assertSafeMetadata(text); } catch { fail('The reason must not contain sensitive data.', 'INVALID_REASON'); }
  return text;
}

/** Record a human correction to an entry's capture date or study. */
export function correctInsightEntry(instanceRoot, sourceId, options = {}) {
  const root = path.resolve(String(instanceRoot));
  const { actor, actorType } = assertActor(options.actor, options.actorType, ['human']);
  const reason = assertReason(options.reason);
  const now = new Date(options.now ?? Date.now()).toISOString();
  let entry = readInsightEntry(root, sourceId);
  if (!entry) {
    const record = readSourceRecord(root, sourceId);
    if (!record) fail(`No source record exists for ${sourceId}.`, 'SOURCE_NOT_FOUND');
    if (!isInsightSource(record)) fail(`${sourceId} is not a captured insight, so it has no register entry.`, 'NOT_AN_INSIGHT');
    entry = deriveInsightEntry(root, record, { now });
  }
  const changes = [];
  const next = { ...entry };
  if (options.capturedAt !== undefined) {
    const value = String(options.capturedAt).trim();
    let date;
    if (isZonedInstant(value)) date = { captured_at: new Date(value).toISOString(), captured_date: null, date_precision: 'instant' };
    else if (isCalendarDate(value)) date = { captured_at: null, captured_date: value, date_precision: 'day' };
    else fail('Give --captured-at as YYYY-MM-DD or an ISO timestamp with a timezone, such as 2026-11-03T09:30:00Z.', 'INVALID_TIMESTAMP');
    changes.push({ field: 'captured', previous: entry.captured_at ?? entry.captured_date, value: date.captured_at ?? date.captured_date });
    Object.assign(next, date, { date_basis: 'corrected' });
  }
  if (options.study !== undefined) {
    const study = options.study === '' || options.study === null ? null : normalizeStudy(options.study);
    changes.push({ field: 'study', previous: entry.study?.ref ?? null, value: study?.ref ?? null });
    next.study = study;
  }
  if (!changes.length) fail('Nothing to correct. Pass --captured-at or --study.', 'NOTHING_TO_CORRECT');
  next.corrections = [...entry.corrections, ...changes.map((change) => ({ ...change, at: now, actor, actor_type: actorType, reason }))];
  const errors = validateInsightEntry(next);
  if (errors.length) fail(`The corrected entry is invalid: ${errors.join('; ')}.`, 'INSIGHT_ENTRY_INVALID');
  writeFileAtomic(root, entryRelPath(sourceId), json(next));
  return next;
}

// ---------------------------------------------------------------------------
// Building a report

function entryMonth(entry, timezone) {
  if (entry.date_precision === 'instant') return monthOfInstant(entry.captured_at, timezone);
  if (entry.date_precision === 'day') return entry.captured_date.slice(0, 7);
  return null;
}

function originalHash(record) {
  return record.content_history?.[0]?.hash?.value || record.content_hash?.value || null;
}

function registerEntry(entry) {
  return {
    source_id: entry.source_id,
    captured_at: entry.captured_at,
    captured_date: entry.captured_date,
    date_basis: entry.date_basis,
    date_precision: entry.date_precision,
    description: entry.description,
    description_status: entry.description_status,
    study: entry.study?.ref ?? null,
    channel: entry.channel,
    source_record: sourceRecordLink(entry.source_id)
  };
}

const sortKey = (entry) => entry.captured_at || `${entry.captured_date}T12:00:00.000Z`;
const byCapture = (left, right) => sortKey(left).localeCompare(sortKey(right)) || left.source_id.localeCompare(right.source_id);

/**
 * Work out one month's register from the current workspace state.  Read-only.
 */
export function buildInsightReport(instanceRoot, options = {}) {
  const root = path.resolve(String(instanceRoot));
  const month = assertMonth(options.month);
  const timezone = assertTimezone(options.timezone ?? readReportingTimezone(root));
  const now = new Date(options.now ?? Date.now());
  const period = monthPeriod(month, timezone);

  const records = listSourceRecords(root).filter(isInsightSource);
  const recordsById = new Map(records.map((record) => [record.source_id, record]));
  const { entries: stored, invalid } = listInsightEntries(root);
  const entries = new Map();
  const derived = new Set();
  for (const record of records) {
    if (stored.has(record.source_id)) entries.set(record.source_id, stored.get(record.source_id));
    else {
      entries.set(record.source_id, deriveInsightEntry(root, record, { now }));
      derived.add(record.source_id);
    }
  }

  const { records: fingerprints, decisions } = readDuplicateLedger(root);
  const excludedBy = new Map();
  const decided = new Set();
  for (const decision of decisions) {
    decided.add([decision.source_id, decision.target_id].sort().join('|'));
    if (['duplicate', 'superseded'].includes(decision.status)) excludedBy.set(decision.source_id, decision);
  }

  // Exact matches by duplicate fingerprint or by original content hash.
  const groups = new Map();
  const addToGroup = (key, sourceId) => {
    if (!key || !recordsById.has(sourceId) || excludedBy.has(sourceId)) return;
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(sourceId);
  };
  for (const fingerprint of fingerprints) addToGroup(`fingerprint:${fingerprint.fingerprint}`, fingerprint.source_id);
  for (const record of records) addToGroup(`content:${originalHash(record)}`, record.source_id);
  const ambiguousMatches = new Map();
  for (const members of groups.values()) {
    const ids = [...members];
    for (const left of ids) {
      for (const right of ids) {
        if (left === right || decided.has([left, right].sort().join('|'))) continue;
        if (!ambiguousMatches.has(left)) ambiguousMatches.set(left, new Set());
        ambiguousMatches.get(left).add(right);
      }
    }
  }

  const included = [];
  const excluded = [];
  const undated = [];
  for (const entry of entries.values()) {
    const entryMonthKey = entryMonth(entry, timezone);
    if (entryMonthKey === null) {
      const registeredAt = recordsById.get(entry.source_id)?.created_at;
      if (registeredAt && monthOfInstant(registeredAt, timezone) === month) undated.push({ ...registerEntry(entry), registered_month: month });
      continue;
    }
    if (entryMonthKey !== month) continue;
    const decision = excludedBy.get(entry.source_id);
    if (decision) {
      excluded.push({ ...registerEntry(entry), reason: decision.status, target_source_id: decision.target_id });
      continue;
    }
    included.push(registerEntry(entry));
  }
  included.sort(byCapture);
  excluded.sort(byCapture);
  undated.sort((left, right) => left.source_id.localeCompare(right.source_id));

  const [year, mm] = month.split('-').map(Number);
  const lastDay = lastDayOfMonth(year, mm);
  const boundaryUncertain = included
    .filter((entry) => entry.date_precision === 'day' && [1, lastDay].includes(Number(entry.captured_date.slice(8, 10))))
    .map((entry) => entry.source_id);
  const ambiguous = included
    .filter((entry) => ambiguousMatches.has(entry.source_id))
    .map((entry) => ({ source_id: entry.source_id, matches: [...ambiguousMatches.get(entry.source_id)].sort() }));

  const studies = new Map();
  let unstudied = 0;
  for (const entry of included) {
    if (entry.study) studies.set(entry.study, (studies.get(entry.study) || 0) + 1);
    else unstudied += 1;
  }

  return {
    schema_version: INSIGHT_REGISTER_SCHEMA_VERSION,
    kind: 'mole-insight-register',
    month,
    reporting_timezone: timezone,
    period_start: period.start,
    period_end: period.end,
    month_complete: now.getTime() >= Date.parse(period.end),
    generated_at: now.toISOString(),
    definition: INSIGHT_DEFINITION,
    caveat: INSIGHT_REGISTER_CAVEAT,
    total: included.length,
    independent_sources: studies.size + unstudied,
    studies: [...studies].map(([ref, count]) => ({ ref, count })).sort((left, right) => left.ref.localeCompare(right.ref)),
    entries: included,
    excluded,
    ambiguous_duplicates: ambiguous,
    undated,
    boundary_uncertain: boundaryUncertain,
    derived_entries: [...derived].filter((id) => included.some((entry) => entry.source_id === id)
      || excluded.some((entry) => entry.source_id === id) || undated.some((entry) => entry.source_id === id)).sort(),
    invalid_entries: invalid
  };
}

// ---------------------------------------------------------------------------
// Saved revisions

export function listSavedRevisions(instanceRoot, month) {
  const root = path.resolve(String(instanceRoot));
  const dir = safePath(root, registerDirRelPath(assertMonth(month)));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .map((name) => name.match(/^r([1-9]\d*)\.json$/))
    .filter(Boolean)
    .map((match) => Number(match[1]))
    .sort((left, right) => left - right);
}

export function readSavedRevision(instanceRoot, month, revision) {
  const root = path.resolve(String(instanceRoot));
  const relative = revisionRel(assertMonth(month), revision, 'json');
  if (!fs.existsSync(safePath(root, relative))) fail(`${month} has no saved revision ${revision}.`, 'REVISION_NOT_FOUND');
  const saved = readJson(root, relative);
  const errors = validateSavedRevision(saved);
  if (errors.length) fail(`${relative} is not a valid saved register: ${errors.join('; ')}.`, 'INSIGHT_REGISTER_INVALID', { path: relative, errors });
  return saved;
}

export function validateSavedRevision(saved) {
  const errors = [];
  if (!saved || typeof saved !== 'object') return ['register must be an object'];
  if (saved.schema_version !== INSIGHT_REGISTER_SCHEMA_VERSION) errors.push('schema_version must be 1');
  if (saved.kind !== 'mole-insight-register') errors.push('kind must be mole-insight-register');
  if (!MONTH_PATTERN.test(saved.month || '')) errors.push('month is invalid');
  if (!Number.isInteger(saved.revision) || saved.revision < 1) errors.push('revision is invalid');
  if (!Array.isArray(saved.entries)) errors.push('entries must be an array');
  else if (saved.total !== saved.entries.length) errors.push(`total ${saved.total} does not equal the ${saved.entries.length} listed entries`);
  if (typeof saved.reporting_timezone !== 'string') errors.push('reporting_timezone is missing');
  if (!saved.definition?.version) errors.push('definition version is missing');
  return errors;
}

function latestSaved(root, month) {
  const revisions = listSavedRevisions(root, month);
  return revisions.length ? readSavedRevision(root, month, revisions[revisions.length - 1]) : null;
}

/** What a revision would change compared with a saved revision. */
export function compareWithSaved(saved, report) {
  const before = new Set(saved.entries.map((entry) => entry.source_id));
  const after = new Set(report.entries.map((entry) => entry.source_id));
  const added = [...after].filter((id) => !before.has(id)).sort();
  const removed = [...before].filter((id) => !after.has(id)).sort();
  const definitionChanges = [];
  if (saved.reporting_timezone !== report.reporting_timezone) definitionChanges.push({ field: 'reporting_timezone', from: saved.reporting_timezone, to: report.reporting_timezone });
  if (saved.definition?.version !== report.definition.version) definitionChanges.push({ field: 'definition_version', from: saved.definition?.version ?? null, to: report.definition.version });
  return {
    saved_revision: saved.revision,
    saved_total: saved.total,
    current_total: report.total,
    added,
    removed,
    definition_changes: definitionChanges,
    has_drift: added.length > 0 || removed.length > 0 || definitionChanges.length > 0
  };
}

/**
 * Preview a month.  An unsaved month shows the live register.  A saved month
 * shows its latest saved revision and what a revision would change.
 */
export function previewInsightRegister(instanceRoot, options = {}) {
  const root = path.resolve(String(instanceRoot));
  const month = assertMonth(options.month);
  const saved = latestSaved(root, month);
  const timezone = options.timezone ?? readReportingTimezone(root);
  const live = buildInsightReport(root, { ...options, month, timezone });
  if (!saved) return { status: 'preview', ...live };
  return { status: 'saved', ...saved, drift: compareWithSaved(saved, live) };
}

function persistDerived(root, report, now) {
  for (const id of report.derived_entries) {
    const record = readSourceRecord(root, id);
    if (record) writeEntry(root, deriveInsightEntry(root, record, { now }));
  }
}

function writeRevision(root, revision) {
  const markdown = renderInsightRegisterMarkdown(revision);
  writeFileAtomic(root, revisionRel(revision.month, revision.revision, 'json'), json(revision), { exclusive: true });
  writeFileAtomic(root, revisionRel(revision.month, revision.revision, 'md'), markdown, { exclusive: true });
  writeFileAtomic(root, `${registerDirRelPath(revision.month)}/current.md`, markdown);
}

function savedShape(report) {
  const { derived_entries: _derived, invalid_entries: _invalid, generated_at: _generated, month_complete: _complete, ...rest } = report;
  return rest;
}

/** Freeze a month as revision 1. */
export function saveInsightRegister(instanceRoot, options = {}) {
  const root = path.resolve(String(instanceRoot));
  const month = assertMonth(options.month);
  const { actor, actorType } = assertActor(options.actor, options.actorType, SAVE_ACTOR_TYPES);
  const now = new Date(options.now ?? Date.now());
  if (listSavedRevisions(root, month).length) {
    fail(`${month} is already saved. Show it with "mole insights report --month ${month}", or change it with --revise --reason.`, 'ALREADY_SAVED');
  }
  const report = buildInsightReport(root, { ...options, month, now });
  if (report.invalid_entries.length) fail(`Fix the invalid insight entries before saving: ${report.invalid_entries.map((item) => item.path).join(', ')}.`, 'INSIGHT_ENTRY_INVALID');
  if (!report.month_complete && options.allowOpen !== true) {
    fail(`${month} has not ended in ${report.reporting_timezone}. Save it after ${report.period_end}, or pass --allow-open to save a partial register.`, 'MONTH_OPEN');
  }
  persistDerived(root, report, now);
  const revision = {
    ...savedShape(report),
    status: 'saved',
    revision: 1,
    partial: !report.month_complete,
    saved_at: now.toISOString(),
    saved_by: actor,
    actor_type: actorType,
    previous_revision: null,
    previous_total: null,
    revised_total: report.total,
    added: [],
    removed: [],
    definition_changes: [],
    reason: null
  };
  writeRevision(root, revision);
  return revision;
}

/** Record a new revision of a saved month. Requires a human and a reason. */
export function reviseInsightRegister(instanceRoot, options = {}) {
  const root = path.resolve(String(instanceRoot));
  const month = assertMonth(options.month);
  const { actor, actorType } = assertActor(options.actor, options.actorType, ['human']);
  const reason = assertReason(options.reason);
  const now = new Date(options.now ?? Date.now());
  const saved = latestSaved(root, month);
  if (!saved) fail(`${month} has not been saved yet. Save it first with --save.`, 'NOT_SAVED');
  const report = buildInsightReport(root, { ...options, month, now });
  if (report.invalid_entries.length) fail(`Fix the invalid insight entries before revising: ${report.invalid_entries.map((item) => item.path).join(', ')}.`, 'INSIGHT_ENTRY_INVALID');
  const drift = compareWithSaved(saved, report);
  if (!drift.has_drift && options.allowUnchanged !== true) {
    fail(`Nothing has changed since revision ${saved.revision} of ${month}; there is nothing to revise.`, 'NO_CHANGES');
  }
  persistDerived(root, report, now);
  const revision = {
    ...savedShape(report),
    status: 'saved',
    revision: saved.revision + 1,
    partial: !report.month_complete,
    saved_at: now.toISOString(),
    saved_by: actor,
    actor_type: actorType,
    previous_revision: saved.revision,
    previous_total: saved.total,
    revised_total: report.total,
    added: drift.added,
    removed: drift.removed,
    definition_changes: drift.definition_changes,
    reason
  };
  writeRevision(root, revision);
  return revision;
}

// ---------------------------------------------------------------------------
// Rendering

function escapeMarkdown(text) {
  return String(text)
    .replace(/[\\`*_[\]<>|#]/g, (character) => `\\${character}`)
    .replace(/^([-+]|\d+\.)\s/, '\\$1 ');
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function monthLabel(month) {
  const [year, mm] = month.split('-').map(Number);
  return `${MONTH_NAMES[mm - 1]} ${year}`;
}

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

function dateLabel(entry) {
  return entry.captured_at ? entry.captured_at.replace('.000Z', 'Z') : `${entry.captured_date} (day only)`;
}

function describeLabel(entry) {
  if (entry.description) return escapeMarkdown(entry.description);
  return entry.description_status === 'withheld_sensitive' ? '_Description withheld: possible sensitive data._' : '_No description available._';
}

/**
 * Render a register as Markdown.  Links are relative to
 * governance/insights/registers/<month>/.
 */
export function renderInsightRegisterMarkdown(register) {
  const link = (sourceId) => `../../../sources/records/${sourceId}.json`;
  const lines = [];
  const state = register.status === 'saved'
    ? `Revision ${register.revision}, saved ${register.saved_at} by ${escapeMarkdown(register.saved_by)} (${register.actor_type})${register.partial ? '. Partial: saved before the month ended' : ''}.`
    : 'Preview. Not saved.';
  lines.push(`# Insight register: ${monthLabel(register.month)}`, '');
  lines.push(`**${plural(register.total, 'captured insight')} from ${plural(register.independent_sources, 'independent source')}**, ${monthLabel(register.month)}, ${register.reporting_timezone}.`, '');
  lines.push(state, '');
  if (register.status === 'saved' && register.previous_revision) {
    lines.push('## Revision', '');
    lines.push(`- Previous total (revision ${register.previous_revision}): ${register.previous_total}`);
    lines.push(`- Revised total: ${register.revised_total}`);
    lines.push(`- Added: ${register.added.length ? register.added.join(', ') : 'none'}`);
    lines.push(`- Removed: ${register.removed.length ? register.removed.join(', ') : 'none'}`);
    for (const change of register.definition_changes) lines.push(`- ${change.field}: ${change.from} → ${change.to}`);
    lines.push(`- Reason: ${escapeMarkdown(register.reason)}`, '');
  }
  lines.push('## How this is counted', '');
  lines.push(`- Counting unit: ${register.definition.counting_unit_label}`);
  lines.push(`- Period: ${register.period_start} to ${register.period_end} (calendar month in ${register.reporting_timezone}; start inclusive, end exclusive).`);
  lines.push(`- Definition version: ${register.definition.version}`);
  for (const rule of register.definition.inclusion) lines.push(`- Included: ${rule}`);
  for (const rule of register.definition.exclusion) lines.push(`- Excluded: ${rule}`);
  lines.push(`- Independent sources: distinct studies, plus each insight captured without a study.`);
  lines.push(`- ${register.caveat}`, '');

  lines.push(`## Insights (${register.total})`, '');
  if (!register.entries.length) lines.push('No captured insights in this month.', '');
  const groups = new Map();
  for (const entry of register.entries) {
    const key = entry.study ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const ordered = [...groups.keys()].sort((left, right) => (left === '') - (right === '') || left.localeCompare(right));
  for (const key of ordered) {
    const members = groups.get(key);
    lines.push(key ? `### Study: ${escapeMarkdown(key)} (${members.length})` : `### No study (${members.length})`, '');
    for (const entry of members) {
      lines.push(`- ${dateLabel(entry)}: ${describeLabel(entry)} ([${entry.source_id}](${link(entry.source_id)}); ${entry.date_basis.replaceAll('_', ' ')})`);
    }
    lines.push('');
  }

  if (register.ambiguous_duplicates.length) {
    lines.push(`## Possible duplicates (${register.ambiguous_duplicates.length})`, '');
    lines.push('These are counted above. They have the same content as another source and no duplicate decision yet. The total may fall after review with `mole inbox duplicates decide`.', '');
    for (const item of register.ambiguous_duplicates) lines.push(`- ${item.source_id} matches ${item.matches.join(', ')}`);
    lines.push('');
  }
  if (register.boundary_uncertain.length) {
    lines.push(`## Month boundary uncertain (${register.boundary_uncertain.length})`, '');
    lines.push('These are counted above. Only the day is known, and it is the first or last day of the month, so the capture may belong to the neighbouring month in another timezone.', '');
    for (const id of register.boundary_uncertain) lines.push(`- ${id}`);
    lines.push('');
  }
  if (register.excluded.length) {
    lines.push(`## Excluded (${register.excluded.length})`, '');
    for (const entry of register.excluded) lines.push(`- ${entry.source_id}: ${entry.reason} of ${entry.target_source_id} (${dateLabel(entry)})`);
    lines.push('');
  }
  if (register.undated.length) {
    lines.push(`## Undated (${register.undated.length})`, '');
    lines.push('Registered this month, but no capture date could be recovered. Not counted in any month. Set a date with `mole insights correct <source_id> --captured-at <date>`.', '');
    for (const entry of register.undated) lines.push(`- [${entry.source_id}](${link(entry.source_id)}): ${describeLabel(entry)}`);
    lines.push('');
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

// ---------------------------------------------------------------------------
// Validation support

/** Findings for saved registers, for `mole validate`. Read-only. */
export function auditInsightRegisters(instanceRoot) {
  const root = path.resolve(String(instanceRoot));
  const findings = [];
  let dir;
  try { dir = safePath(root, REGISTERS_REL); }
  catch (error) { return [{ code: 'INSIGHT_REGISTER_INVALID', path: REGISTERS_REL, message: error.message }]; }
  if (fs.existsSync(dir)) {
    for (const month of fs.readdirSync(dir).sort()) {
      if (!MONTH_PATTERN.test(month)) continue;
      const relDir = registerDirRelPath(month);
      let revisions;
      try { revisions = listSavedRevisions(root, month); }
      catch (error) { findings.push({ code: 'INSIGHT_REGISTER_INVALID', path: relDir, message: error.message }); continue; }
      revisions.forEach((revision, index) => {
        if (revision !== index + 1) findings.push({ code: 'INSIGHT_REGISTER_REVISION_GAP', path: relDir, message: `Saved revisions for ${month} are not numbered 1, 2, 3 and so on: revision ${index + 1} is missing.` });
      });
      let latest = null;
      for (const revision of revisions) {
        try {
          const saved = readSavedRevision(root, month, revision);
          if (saved.month !== month || saved.revision !== revision) findings.push({ code: 'INSIGHT_REGISTER_INVALID', path: revisionRel(month, revision, 'json'), message: 'The month or revision inside the file does not match its name.' });
          latest = { saved, revision };
        } catch (error) {
          findings.push({ code: 'INSIGHT_REGISTER_INVALID', path: revisionRel(month, revision, 'json'), message: error.message });
        }
      }
      if (latest) {
        const expected = readSmallText(root, revisionRel(month, latest.revision, 'md'));
        const current = readSmallText(root, `${relDir}/current.md`);
        if (expected === null) findings.push({ code: 'INSIGHT_REGISTER_INVALID', path: revisionRel(month, latest.revision, 'md'), message: 'The Markdown file for the latest saved revision is missing.' });
        else if (current !== expected) findings.push({ code: 'INSIGHT_REGISTER_CURRENT_STALE', path: `${relDir}/current.md`, message: `current.md does not match revision ${latest.revision}.` });
      }
    }
  }
  try {
    for (const item of listInsightEntries(root).invalid) findings.push({ code: 'INSIGHT_ENTRY_INVALID', path: item.path, message: item.error });
  } catch (error) {
    findings.push({ code: 'INSIGHT_ENTRY_INVALID', path: ENTRIES_REL, message: error.message });
  }
  return findings;
}
