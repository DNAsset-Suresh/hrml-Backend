import type { RequestHandler } from 'express';
import { ctx } from '../middleware/context.js';
import { AttendanceCorrection, Employee, Exit, Expense, Leave } from '../models/index.js';
import { directReportIds, isHR } from '../services/access.js';
import { parse, z } from '../validators/common.js';

/**
 * Unified inbox across leave, expenses, attendance corrections and resignations.
 * Only items the caller may decide are listed; the caller's own requests are
 * never included. Decisions go through each module's transition endpoint.

 * GET /api/v1/approvals/
 */
export const getRoot: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const q = parse(z.object({ status: z.enum(['Pending', 'Decided']).default('Pending') }), req.query);
  if (c.role === 'employee') return res.json({ items: [] });
  let scope: any;
  if (isHR(c)) scope = c.employeeId ? { $ne: c.employeeId } : { $exists: true };
  else scope = { $in: await directReportIds(c) };
  const pending = q.status === 'Pending';
  const lim = 300;
  const [leaves, expenses, corrections, exits] = await Promise.all([
    Leave.find({ employeeId: scope, status: pending ? 'Pending' : { $in: ['Approved', 'Rejected'] } }).sort({ updatedAt: -1 }).limit(lim).lean(),
    Expense.find({ employeeId: scope, status: pending ? 'Submitted' : { $in: ['Approved', 'Rejected', 'Paid'] } }).sort({ updatedAt: -1 }).limit(lim).lean(),
    AttendanceCorrection.find({ employeeId: scope, status: pending ? 'Pending' : { $in: ['Approved', 'Rejected'] } }).sort({ updatedAt: -1 }).limit(lim).lean(),
    Exit.find({ employeeId: scope, initiatedBy: 'Employee', status: pending ? 'Submitted' : { $in: ['Approved', 'Rejected', 'Settled'] } }).sort({ updatedAt: -1 }).limit(lim).lean(),
  ]);
  const empIds = [...leaves, ...expenses, ...corrections, ...exits].map((x: any) => x.employeeId);
  const emps = new Map((await Employee.find({ _id: { $in: empIds } }, { code: 1, name: 1 }).lean()).map((e) => [String(e._id), e]));
  const who = (id: unknown) => ({ id: String(id), code: emps.get(String(id))?.code, name: emps.get(String(id))?.name });
  const items = [
    ...leaves.map((l) => ({ kind: 'leave', id: String(l._id), requester: who(l.employeeId), summary: `${l.type} · ${l.days} day(s) · ${l.from} to ${l.to}`, detail: l.reason, status: l.status, submittedAt: l.createdAt, decidedAt: l.decidedAt, decisionReason: l.decisionReason })),
    ...expenses.map((x) => ({ kind: 'expense', id: String(x._id), requester: who(x.employeeId), summary: `${x.category} · ₹${(x.amountPaise / 100).toLocaleString('en-IN')} · ${x.date}`, detail: x.description, warnings: x.warnings, status: x.status, submittedAt: x.createdAt, decidedAt: x.decidedAt, decisionReason: x.decisionReason })),
    ...corrections.map((r) => ({ kind: 'correction', id: String(r._id), requester: who(r.employeeId), summary: `${r.date} · ${r.inTime}–${r.outTime} · ${r.mode}`, detail: r.reason, status: r.status, submittedAt: r.createdAt, decidedAt: r.decidedAt, decisionReason: r.decisionReason })),
    ...exits.map((x) => ({ kind: 'resignation', id: String(x._id), requester: who(x.employeeId), summary: `Resignation · proposed last day ${x.proposedLwd}`, detail: x.reason, status: x.status, submittedAt: x.createdAt, decidedAt: x.decidedAt, decisionReason: x.decisionReason })),
  ].sort((a: any, b: any) => +new Date(b.submittedAt) - +new Date(a.submittedAt));
  res.json({ items });
};
