import type { RequestHandler } from 'express';
import { ctx } from '../middleware/context.js';
import { ComplianceFiling, Employee, PayrollAdjustment, PayrollLine, PayrollRun, StatutoryRuleSet } from '../models/index.js';
import { isHR, isSelf } from '../services/access.js';
import { audit } from '../services/audit.js';
import { calculateRun, lockRun } from '../services/payroll.js';
import { DEFAULT_RULES, DEFAULT_RULES_SOURCE, rulesFor } from '../services/statutory.js';
import { monthEnd, shiftMonth, todayIST } from '../utils/dates.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { mask } from '../utils/mask.js';
import { dateStr, monthStr, objectId, parse, reqStr, str, z } from '../validators/common.js';

/** GET /api/v1/payroll/runs */
export const getRuns: RequestHandler = async (_req, res) => {
  res.json({ items: await PayrollRun.find({}, { ruleSnapshot: 0 }).sort({ period: -1 }).limit(60).lean() });
};

/** POST /api/v1/payroll/runs */
export const postRuns: RequestHandler = async (req, res) => {
  const b = parse(z.object({ period: monthStr }), req.body);
  if (b.period > todayIST().slice(0, 7)) throw badRequest('Payroll cannot be calculated for a future month.');
  res.json(await calculateRun(req, b.period));
};

/** GET /api/v1/payroll/runs/:id */
export const getRunsById: RequestHandler = async (req, res) => {
  const run = await PayrollRun.findById(parse(objectId, req.params.id)).lean();
  if (!run) throw notFound('Payroll run');
  const lines = await PayrollLine.find({ runId: run._id }).sort({ 'snapshot.code': 1 }).lean();
  res.json({
    run,
    lines: lines.map((l) => ({ ...l, snapshot: { ...(l.snapshot as any), pan: mask((l.snapshot as any)?.pan), uan: mask((l.snapshot as any)?.uan), bankAccount: mask((l.snapshot as any)?.bankAccount), esic: mask((l.snapshot as any)?.esic) } })),
  });
};

/** Recalculate is the same POST; it is refused for locked runs.
 * POST /api/v1/payroll/runs/:id/recalculate
 */
export const postRunsByIdRecalculate: RequestHandler = async (req, res) => {
  const run = await PayrollRun.findById(parse(objectId, req.params.id)).lean();
  if (!run) throw notFound('Payroll run');
  res.json(await calculateRun(req, run.period));
};

/** POST /api/v1/payroll/runs/:id/lock */
export const postRunsByIdLock: RequestHandler = async (req, res) => {
  res.json(await lockRun(req, parse(objectId, req.params.id)));
};

/** DELETE /api/v1/payroll/runs/:id */
export const deleteRunsById: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const run = await PayrollRun.findOneAndDelete({ _id: id, status: 'Draft' }).lean();
  if (!run) throw conflict('Only draft runs can be discarded.');
  await PayrollLine.deleteMany({ runId: id, status: 'Draft' });
  const { Expense } = await import('../models/index.js');
  await Expense.updateMany({ reservedByRunId: id }, { reservedByRunId: null });
  await audit(req, 'Payroll draft discarded', 'PayrollRun', id, { period: run.period });
  res.json({ ok: true });
};

// ---- Adjustments (the only way to correct locked payroll) ----
/** GET /api/v1/payroll/adjustments */
export const getAdjustments: RequestHandler = async (_req, res) => {
  res.json({ items: await PayrollAdjustment.find().sort({ createdAt: -1 }).limit(300).populate('employeeId', 'code name').lean() });
};

/** POST /api/v1/payroll/adjustments */
export const postAdjustments: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ employeeId: objectId, sourcePeriod: monthStr, amount: z.coerce.number().finite().refine((n) => n !== 0, 'Amount cannot be zero.'), reason: reqStr(300) }), req.body);
  if (isSelf(c, b.employeeId)) throw badRequest('You cannot create a payroll adjustment for yourself.');
  const locked = await PayrollRun.findOne({ period: b.sourcePeriod, status: 'Locked' }).lean();
  if (!locked) throw badRequest('Adjustments correct locked periods. That period is not locked; recalculate it instead.');
  const a = await PayrollAdjustment.create({ employeeId: b.employeeId, sourcePeriod: b.sourcePeriod, amountPaise: Math.round(b.amount * 100), reason: b.reason, createdBy: c.userId });
  await audit(req, 'Payroll adjustment created', 'PayrollAdjustment', a._id, { sourcePeriod: b.sourcePeriod, amountPaise: a.amountPaise });
  res.status(201).json(a.toObject());
};

/** POST /api/v1/payroll/adjustments/:id/cancel */
export const postAdjustmentsByIdCancel: RequestHandler = async (req, res) => {
  const a = await PayrollAdjustment.findOneAndUpdate({ _id: parse(objectId, req.params.id), status: 'Pending' }, { status: 'Cancelled' }, { returnDocument: 'after' });
  if (!a) throw conflict('Only pending adjustments can be cancelled.');
  await audit(req, 'Payroll adjustment cancelled', 'PayrollAdjustment', a._id, {});
  res.json(a.toObject());
};

// ---- Payslips: employees see only their own locked lines ----
/** GET /api/v1/payroll/payslips */
export const getPayslips: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const lines = await PayrollLine.find({ employeeId: c.employeeId, status: 'Locked' }, { period: 1, grossPaise: 1, netPaise: 1, paidDays: 1 }).sort({ period: -1 }).lean();
  res.json({ items: lines });
};

/** GET /api/v1/payroll/payslips/:lineId */
export const getPayslipsByLineId: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const l = await PayrollLine.findById(parse(objectId, req.params.lineId)).lean();
  if (!l || l.status !== 'Locked' || (!isHR(c) && !isSelf(c, l.employeeId))) throw notFound('Payslip');
  const snap = l.snapshot as any;
  await audit(req, 'Payslip viewed', 'PayrollLine', l._id, { period: l.period });
  res.json({ ...l, snapshot: { ...snap, pan: mask(snap.pan), uan: mask(snap.uan), bankAccount: mask(snap.bankAccount), esic: mask(snap.esic) } });
};

// ---- Statutory rule sets (effective-dated) ----
/** GET /api/v1/payroll/rules */
export const getRules: RequestHandler = async (_req, res) => {
  const sets = await StatutoryRuleSet.find().sort({ effectiveFrom: -1 }).lean();
  res.json({ items: sets, defaults: { rules: DEFAULT_RULES, source: DEFAULT_RULES_SOURCE }, current: await rulesFor(todayIST()) });
};

/** POST /api/v1/payroll/rules */
export const postRules: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ effectiveFrom: dateStr, rules: z.record(z.string(), z.any()), source: reqStr(500), notes: str(2000).optional(), verified: z.boolean().default(false) }), req.body);
  const lockedAfter = await PayrollRun.findOne({ status: 'Locked', period: { $gte: b.effectiveFrom.slice(0, 7) } }).lean();
  if (lockedAfter) throw badRequest(`Payroll ${lockedAfter.period} is already locked; new rules must take effect after it.`);
  const merged = { ...DEFAULT_RULES, ...(b.rules as any) };
  for (const k of ['pf', 'esi', 'pt', 'tds', 'gratuity', 'filing']) if (typeof merged[k] !== 'object') throw badRequest(`Rule section "${k}" is missing.`);
  const r = await StatutoryRuleSet.create({ ...b, rules: merged, createdBy: c.userId });
  await audit(req, 'Statutory rules added', 'StatutoryRuleSet', r._id, { effectiveFrom: b.effectiveFrom, verified: b.verified });
  res.status(201).json(r.toObject());
};

// ---- Compliance (reads locked payroll only) ----
function dueList(period: string, filing: any) {
  const n = shiftMonth(period, 1);
  const mm = period.slice(5);
  const out = [
    { kind: 'pf', label: 'PF ECR and challan (EPFO)', dueDate: `${n}-${String(filing.pfDay).padStart(2, '0')}` },
    { kind: 'esi', label: 'ESI contribution (ESIC)', dueDate: `${n}-${String(filing.esiDay).padStart(2, '0')}` },
    { kind: 'tds', label: 'TDS deposit (challan ITNS 281)', dueDate: mm === '03' ? `${n.slice(0, 4)}-${filing.tdsMarchDue}` : `${n}-${String(filing.tdsDay).padStart(2, '0')}` },
    { kind: 'pt', label: 'Professional tax (state returns)', dueDate: monthEnd(n) },
  ];
  const q: Record<string, string> = { '06': '07-31', '09': '10-31', '12': '01-31', '03': '05-31' };
  if (q[mm]) out.push({ kind: '24q', label: 'Form 24Q quarterly TDS return', dueDate: `${mm === '12' ? +period.slice(0, 4) + 1 : period.slice(0, 4)}-${q[mm]}` });
  return out;
}

/** GET /api/v1/payroll/compliance */
export const getCompliance: RequestHandler = async (req, res) => {
  const q = parse(z.object({ period: monthStr }), req.query);
  const run = await PayrollRun.findOne({ period: q.period, kind: 'Regular' }).lean();
  const rules = await rulesFor(monthEnd(q.period));
  const filings = await ComplianceFiling.find({ period: q.period }).lean();
  const calendar = dueList(q.period, rules.rules.filing).map((d) => {
    const f = filings.find((x) => x.kind === d.kind);
    return { ...d, status: f?.status || 'Pending', reference: f?.reference || '', filedOn: f?.filedOn || '', overdue: !f?.status || f.status !== 'Filed' ? d.dueDate < todayIST() : false };
  });
  if (!run || run.status !== 'Locked') return res.json({ period: q.period, locked: false, calendar, rules: { verified: rules.verified, source: rules.source, effectiveFrom: rules.effectiveFrom }, message: 'Compliance reports use locked payroll only. Lock this period first.' });
  const lines = await PayrollLine.find({ runId: run._id }).lean();
  const emps = await Employee.find({ _id: { $in: lines.map((l) => l.employeeId) } }, { status: 1 }).lean();
  const pf = lines.filter((l: any) => l.deductions.pf > 0).map((l: any) => ({ code: l.snapshot.code, name: l.snapshot.name, uan: l.snapshot.uan, pfWage: l.employer.pfWage, employee: l.deductions.pf, eps: l.employer.eps, epf: l.employer.epf }));
  const esi = lines.filter((l: any) => l.deductions.esi > 0 || l.employer.esi > 0).map((l: any) => ({ code: l.snapshot.code, name: l.snapshot.name, esic: l.snapshot.esic, gross: l.grossPaise, paidDays: l.paidDays, employee: l.deductions.esi, employer: l.employer.esi }));
  const ptByState: Record<string, { count: number; amount: number }> = {};
  for (const l of lines as any[]) if (l.deductions.pt > 0) { const s = (ptByState[l.snapshot.state] ??= { count: 0, amount: 0 }); s.count++; s.amount += l.deductions.pt; }
  const tds = lines.filter((l: any) => l.deductions.tds > 0).map((l: any) => ({ code: l.snapshot.code, name: l.snapshot.name, pan: l.snapshot.pan, gross: l.grossPaise, tds: l.deductions.tds }));
  const checks: { code: string; name: string; issue: string }[] = [];
  for (const l of lines as any[]) for (const w of l.warnings || []) if (!w.includes('attendance')) checks.push({ code: l.snapshot.code, name: l.snapshot.name, issue: w });
  void emps;
  res.json({ period: q.period, locked: true, calendar, totals: run.totals, pf, esi, pt: ptByState, tds, checks, rules: { verified: rules.verified, source: rules.source, effectiveFrom: rules.effectiveFrom } });
};

/** POST /api/v1/payroll/compliance/:period/:kind/filed */
export const postComplianceByPeriodByKindFiled: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const period = parse(monthStr, req.params.period);
  const kind = parse(z.enum(['pf', 'esi', 'tds', 'pt', '24q']), req.params.kind);
  const b = parse(z.object({ reference: reqStr(100), filedOn: dateStr }), req.body);
  const run = await PayrollRun.findOne({ period, status: 'Locked' }).lean();
  if (!run) throw badRequest('Lock payroll for this period before recording filings.');
  if (b.filedOn > todayIST()) throw badRequest('Filing date cannot be in the future.');
  const f = await ComplianceFiling.findOneAndUpdate({ period, kind }, { status: 'Filed', reference: b.reference, filedOn: b.filedOn, byUserId: c.userId }, { upsert: true, returnDocument: 'after' });
  await audit(req, 'Statutory filing recorded', 'ComplianceFiling', f._id, { period, kind, filedOn: b.filedOn });
  res.json({ ...f.toObject(), note: 'Recorded in DNAsset HRMS only. No filing or payment was submitted to any government portal.' });
};

/** CSV exports from locked payroll (HR only). Full identifiers are needed by the portals and are audited.
 * GET /api/v1/payroll/compliance/:period/export/:kind
 */
export const getComplianceByPeriodExportByKind: RequestHandler = async (req, res) => {
  const period = parse(monthStr, req.params.period);
  const kind = parse(z.enum(['pf', 'esi', 'tds', 'register']), req.params.kind);
  const run = await PayrollRun.findOne({ period, status: 'Locked' }).lean();
  if (!run) throw badRequest('Exports are available for locked payroll only.');
  const lines = (await PayrollLine.find({ runId: run._id }).sort({ 'snapshot.code': 1 }).lean()) as any[];
  const r = (p: number) => (p / 100).toFixed(2);
  let rows: (string | number)[][] = [];
  if (kind === 'pf') rows = [['Employee code', 'Name', 'UAN', 'EPF wages', 'EE share', 'EPS', 'ER EPF'], ...lines.filter((l) => l.deductions.pf > 0).map((l) => [l.snapshot.code, l.snapshot.name, l.snapshot.uan, r(l.employer.pfWage), r(l.deductions.pf), r(l.employer.eps), r(l.employer.epf)])];
  if (kind === 'esi') rows = [['Employee code', 'Name', 'IP number', 'Paid days', 'Gross', 'EE', 'ER'], ...lines.filter((l) => l.deductions.esi > 0).map((l) => [l.snapshot.code, l.snapshot.name, l.snapshot.esic, l.paidDays, r(l.grossPaise), r(l.deductions.esi), r(l.employer.esi)])];
  if (kind === 'tds') rows = [['Employee code', 'Name', 'PAN', 'Gross', 'TDS'], ...lines.filter((l) => l.deductions.tds > 0).map((l) => [l.snapshot.code, l.snapshot.name, l.snapshot.pan, r(l.grossPaise), r(l.deductions.tds)])];
  if (kind === 'register') rows = [['Employee code', 'Name', 'Department', 'Paid days', 'LOP', 'Basic', 'HRA', 'Special', 'Gross', 'Reimbursement', 'Adjustment', 'PF', 'ESI', 'PT', 'TDS', 'Net'], ...lines.map((l) => [l.snapshot.code, l.snapshot.name, l.snapshot.dept, l.paidDays, l.lopDays, r(l.earnings.basic), r(l.earnings.hra), r(l.earnings.special), r(l.grossPaise), r(l.reimbursementPaise), r(l.earnings.adjustment || 0), r(l.deductions.pf), r(l.deductions.esi), r(l.deductions.pt), r(l.deductions.tds), r(l.netPaise)])];
  const csv = rows.map((row) => row.map((v) => { const s = String(v ?? ''); const safe = /^[=+\-@]/.test(s) ? `'${s}` : s; return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; }).join(',')).join('\r\n');
  await audit(req, 'Compliance export downloaded', 'PayrollRun', run._id, { period, kind });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${kind}-${period}.csv"`);
  res.send('﻿' + csv);
};
