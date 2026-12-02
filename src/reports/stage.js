import { record, integer, array, digest, canonical, fail, sign, matches, page, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as coverage from './coverage.js';
import { CHANNELS, GRACE } from '../registry/schedule.js';
import * as queue from '../ingest/queue.js';

const SEAL_REASON = 'interim-confirmed';

const asConfirmed = entry => entry.status === 'open' && entry.high === entry.expected ?
  { ...entry, status: 'sealed' } : entry;

function grants(db) {
  return new Map(db.prepare('SELECT assignment,until,granted,note FROM extensions').all()
    .map(row => [row.assignment, row]));
}

function decorate(entry, grant) {
  const decision = entry.reasons.length === 0 ? 'confirmed' : entry.state === 'sealed' ? 'final-gap' : 'waiting';
  const permitUntil = entry.bounds.ends + GRACE;
  const waitsUntil = decision === 'waiting' ? (grant?.until ?? permitUntil) : null;
  return { ...entry, decision, waitsUntil, permitUntil };
}

function aggregate(entries) {
  return CHANNELS.map(channel => {
    const participating = entries.flatMap(one => one.channels.filter(item => item.channel === channel));
    const usable = participating.length > 0 && participating.every(one => one.value !== null);
    const totals = participating.map(one => one.value).filter(Boolean);
    return { channel, contributors: participating.length, usable, value: usable ? {
      count: totals.reduce((sum, one) => sum + one.count, 0),
      sum: totals.reduce((sum, one) => sum + one.sum, 0),
      min: Math.min(...totals.map(one => one.min)), max: Math.max(...totals.map(one => one.max))
    } : null };
  });
}

function document(db, cut, at, summary) {
  const approvals = grants(db);
  const assignments = summary.assignments.map(entry => decorate(entry, approvals.get(entry.assignment)));
  const confirmed = assignments.filter(one => one.decision === 'confirmed');
  const waiting = assignments.filter(one => one.decision === 'waiting');
  return {
    format: 1, scope: cut, released: at, state: summary.state, assignments, metrics: summary.metrics,
    confirmed: confirmed.map(one => one.assignment),
    waiting: waiting.map(one => ({ assignment: one.assignment, source: one.source,
      accepted: one.accepted, expected: one.expected, waitsUntil: one.waitsUntil,
      permitUntil: one.permitUntil, approval: approvals.get(one.assignment)?.note ?? null })),
    finalGaps: assignments.filter(one => one.decision === 'final-gap').map(one => one.assignment),
    confirmedMetrics: aggregate(confirmed)
  };
}

function sealConfirmed(db, cut, at, journal) {
  for (const entry of coverage.units(db, cut)) {
    if (entry.status === 'open' && entry.high === entry.expected) queue.close(db, at, entry, journal, SEAL_REASON);
  }
}

function settled(db, cut) {
  return db.prepare('SELECT number FROM settlements WHERE plot=? AND starts=? AND ends=?')
    .get(cut.plot, cut.starts, cut.ends);
}

export function previewInterim(db, at, raw) {
  const cut = coverage.scope(db, raw);
  const summary = coverage.collect(db, cut, asConfirmed);
  const doc = document(db, cut, at, summary);
  return { summary: doc, checksum: digest(doc) };
}

export function previewSettlement(db, raw) {
  const cut = coverage.scope(db, raw);
  const summary = coverage.collect(db, cut, asConfirmed);
  return { summary, checksum: digest(summary) };
}

function interimDescriptorOf(doc, number, released) {
  return { number, ...doc.scope, released, checksum: digest(doc), state: doc.state,
    confirmed: doc.confirmed, waiting: doc.waiting, finalGaps: doc.finalGaps };
}

export function publishInterim(db, at, raw, journal) {
  record(raw, ['plot', 'starts', 'ends', 'expectChecksum']);
  const cut = coverage.scope(db, { plot: raw.plot, starts: raw.starts, ends: raw.ends });
  if (cut.ends > at) fail('time', '报告区间尚未结束');
  if (settled(db, cut)) fail('exists', '该范围已经办结');
  sealConfirmed(db, cut, at, journal);
  const doc = document(db, cut, at, coverage.collect(db, cut));
  const checksum = digest(doc);
  if (checksum !== raw.expectChecksum) fail('stale', '观测证据或复核记录已改变，请重新预览');
  const before = db.prepare('SELECT * FROM interims WHERE plot=? AND starts=? AND ends=? ORDER BY number DESC LIMIT 1')
    .get(cut.plot, cut.starts, cut.ends);
  if (before && before.checksum === checksum) return interimDescriptorOf(doc, before.number, before.created);
  const inserted = db.prepare('INSERT INTO interims(plot,starts,ends,summary,checksum,created) VALUES (?,?,?,?,?,?)')
    .run(cut.plot, cut.starts, cut.ends, canonical(doc), checksum, at);
  const number = Number(inserted.lastInsertRowid);
  journal.append(db, at, 'interim-published', String(number), { ...cut, checksum,
    confirmed: doc.confirmed, waiting: doc.waiting.map(one => one.assignment) });
  return interimDescriptorOf(doc, number, at);
}

function interimRow(db, number) {
  return missing(db.prepare('SELECT * FROM interims WHERE number=?').get(integer(number, '阶段报告号', 1)),
    '没有对应阶段报告');
}

function interimDescriptor(row) {
  return { number: row.number, plot: row.plot, starts: row.starts, ends: row.ends,
    checksum: row.checksum, released: row.created };
}

export function viewInterim(db, raw) {
  record(raw, ['interim']);
  const row = interimRow(db, raw.interim);
  return { ...interimDescriptor(row), summary: JSON.parse(row.summary) };
}

export function listInterims(db, raw) {
  record(raw, [], ['plot', 'after', 'limit']);
  const { after, limit } = page(raw);
  const plot = raw.plot ?? null;
  const rows = db.prepare('SELECT * FROM interims WHERE number>? AND (? IS NULL OR plot=?) ORDER BY number LIMIT ?')
    .all(after, plot, plot, limit + 1);
  return selectPage(rows.map(interimDescriptor), limit, 'number');
}

export function interimProof(db, raw, journal) {
  record(raw, ['interim']);
  const row = interimRow(db, raw.interim);
  const value = { format: 1, number: row.number, plot: row.plot, starts: row.starts,
    ends: row.ends, released: row.created, checksum: row.checksum };
  return { value, proof: sign(journal.secret, 'interim', value) };
}

export function verifyInterim(db, raw, journal) {
  record(raw, ['value', 'proof']);
  if (!matches(sign(journal.secret, 'interim', raw.value), raw.proof)) return { valid: false, reason: 'signature' };
  const expected = interimProof(db, { interim: raw.value.number }, journal).value;
  const row = interimRow(db, raw.value.number);
  return { valid: canonical(expected) === canonical(raw.value) && digest(JSON.parse(row.summary)) === row.checksum };
}

function loadInterims(db, refs) {
  return refs.map(number => {
    const row = missing(db.prepare('SELECT * FROM interims WHERE number=?').get(number), '阶段报告缺失');
    return { row, doc: JSON.parse(row.summary) };
  });
}

function buildResolution(db, summary, docs) {
  const latest = docs.at(-1).doc;
  const stagedBy = new Map(latest.assignments.map(one => [one.assignment, one]));
  const sealReasons = new Map();
  for (const row of db.prepare("SELECT subject,details FROM journal WHERE kind='lane-sealed'").all()) {
    sealReasons.set(row.subject, JSON.parse(row.details).reason);
  }
  const approvals = grants(db);
  const entries = summary.assignments.map(one => {
    const staged = stagedBy.get(one.assignment);
    const grant = approvals.get(one.assignment) ?? null;
    const priorEvidence = new Set((staged?.evidence ?? []).map(frame => frame.seq));
    return {
      assignment: one.assignment, source: one.source,
      staged: staged?.decision ?? 'unstaged',
      final: one.reasons.length === 0 ? 'confirmed' : 'final-gap',
      reasons: one.reasons,
      supplementary: one.evidence.filter(frame => !priorEvidence.has(frame.seq)).map(frame => frame.seq),
      evidence: one.evidence,
      grant: grant ? { until: grant.until, granted: grant.granted, note: grant.note } : null,
      permitUntil: one.bounds.ends + GRACE,
      sealed: sealReasons.get(one.assignment) ?? null
    };
  });
  return {
    interims: docs.map(({ row, doc }) => ({ number: row.number, released: row.created, checksum: row.checksum,
      confirmed: doc.confirmed, waiting: doc.waiting.map(one => one.assignment), finalGaps: doc.finalGaps })),
    assignments: entries,
    completed: entries.filter(one => one.staged === 'waiting' && one.final === 'confirmed').map(one => one.assignment),
    gaps: entries.filter(one => one.final === 'final-gap').map(one => one.assignment),
    unchanged: entries.filter(one => one.staged === 'confirmed' && one.final === 'confirmed').map(one => one.assignment)
  };
}

export function settle(db, at, raw, journal) {
  record(raw, ['plot', 'starts', 'ends', 'expectChecksum', 'interims']);
  const cut = coverage.scope(db, { plot: raw.plot, starts: raw.starts, ends: raw.ends });
  if (cut.ends > at) fail('time', '报告区间尚未结束');
  if (settled(db, cut)) fail('exists', '该范围已经办结');
  const refs = array(raw.interims, one => integer(one, '阶段报告号', 1), 100);
  if (new Set(refs).size !== refs.length) fail('value', '阶段报告引用重复');
  refs.sort((a, b) => a - b);
  const summary = coverage.collect(db, cut, asConfirmed);
  const checksum = digest(summary);
  if (checksum !== raw.expectChecksum) fail('stale', '观测证据或复核记录已改变，请重新预览');
  if (!summary.assignments.length) fail('scope', '范围内没有观测试段');
  if (summary.assignments.some(one => one.state !== 'sealed')) fail('pending', '仍有来源处于补收等待期');
  const stored = db.prepare('SELECT number FROM interims WHERE plot=? AND starts=? AND ends=? ORDER BY number')
    .all(cut.plot, cut.starts, cut.ends).map(one => one.number);
  if (!stored.length || canonical(stored) !== canonical(refs)) fail('scope', '阶段报告引用与已发布记录不符');
  const docs = loadInterims(db, refs);
  const finalByAssignment = new Map(summary.assignments.map(one => [one.assignment, one]));
  for (const { doc } of docs) {
    for (const staged of doc.assignments) {
      if (staged.decision === 'waiting') continue;
      const current = finalByAssignment.get(staged.assignment);
      if (!current || canonical(current.evidence) !== canonical(staged.evidence) ||
          (staged.decision === 'confirmed' && current.reasons.length > 0)) {
        fail('integrity', '阶段报告确权结果与最终证据不符');
      }
    }
  }
  sealConfirmed(db, cut, at, journal);
  const resolution = buildResolution(db, summary, docs);
  const kind = summary.state === 'complete' ? 'complete' : 'deficient';
  const inserted = db.prepare(`
    INSERT INTO settlements(plot,starts,ends,kind,summary,checksum,created,interims,resolution)
      VALUES (?,?,?,?,?,?,?,?,?)
  `).run(cut.plot, cut.starts, cut.ends, kind, canonical(summary), checksum, at,
    canonical(refs), canonical(resolution));
  const number = Number(inserted.lastInsertRowid);
  journal.append(db, at, 'scope-settled', String(number), { ...cut, kind, checksum, interims: refs });
  return { number, ...cut, kind, checksum, created: at, interims: refs };
}

function settlementRow(db, number) {
  return missing(db.prepare('SELECT * FROM settlements WHERE number=?').get(integer(number, '结算号', 1)),
    '没有对应结算');
}

function settlementDescriptor(row) {
  return { number: row.number, plot: row.plot, starts: row.starts, ends: row.ends, kind: row.kind,
    checksum: row.checksum, created: row.created, interims: JSON.parse(row.interims) };
}

export function viewSettlement(db, raw) {
  record(raw, ['settlement']);
  const row = settlementRow(db, raw.settlement);
  return { ...settlementDescriptor(row), summary: JSON.parse(row.summary), resolution: JSON.parse(row.resolution) };
}

export function listSettlements(db, raw) {
  record(raw, [], ['plot', 'after', 'limit']);
  const { after, limit } = page(raw);
  const plot = raw.plot ?? null;
  const rows = db.prepare('SELECT * FROM settlements WHERE number>? AND (? IS NULL OR plot=?) ORDER BY number LIMIT ?')
    .all(after, plot, plot, limit + 1);
  return selectPage(rows.map(settlementDescriptor), limit, 'number');
}

export function settlementProof(db, raw, journal) {
  record(raw, ['settlement']);
  const row = settlementRow(db, raw.settlement);
  const value = { format: 1, number: row.number, kind: row.kind, plot: row.plot, starts: row.starts,
    ends: row.ends, created: row.created, checksum: row.checksum };
  return { value, proof: sign(journal.secret, 'settlement', value) };
}

export function verifySettlement(db, raw, journal) {
  record(raw, ['value', 'proof']);
  if (!matches(sign(journal.secret, 'settlement', raw.value), raw.proof)) return { valid: false, reason: 'signature' };
  const expected = settlementProof(db, { settlement: raw.value.number }, journal).value;
  const row = settlementRow(db, raw.value.number);
  const summary = JSON.parse(row.summary);
  const resolution = buildResolution(db, summary, loadInterims(db, JSON.parse(row.interims)));
  return { valid: canonical(expected) === canonical(raw.value) && digest(summary) === row.checksum &&
    canonical(resolution) === row.resolution, kind: row.kind };
}
