import type { RequestHandler } from 'express';
import { ctx, type AuthContext } from '../middleware/context.js';
import { Asset, Case, Employee, Exit, User } from '../models/index.js';
import { assertCanDecide, assertCanView, isHR, isSelf, scopeFilter } from '../services/access.js';
import { audit } from '../services/audit.js';
import { revokeAllSessions } from '../services/auth.js';
import { assertAttachable } from '../services/files.js';
import { nextCode } from '../services/sequence.js';
import { getSettings } from '../services/settings.js';
import { previewSettlement, settle } from '../services/settlement.js';
import { withTxn } from '../services/txn.js';
import { addDays, todayIST } from '../utils/dates.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../utils/errors.js';
import { dateStr, objectId, parse, reqStr, rupeesToPaise, str, z } from '../validators/common.js';

// ---------------- Helpdesk & confidential cases ----------------
// Visible only to the requester and HR users explicitly granted 'cases'. Managers get no access through reporting lines.
const caseReader = (c: AuthContext) => isHR(c) && c.permissions.includes('cases');

function shapeCase(k: any, c: AuthContext) {
  const staff = caseReader(c);
  return { ...k, notes: (k.notes || []).filter((n: any) => staff || !n.private) };
}

/** GET /api/v1/cases */
export const getCases: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const q = parse(z.object({ status: z.enum(['Open', 'In progress', 'Resolved', 'Closed']).optional() }), req.query);
  const f: any = caseReader(c) ? {} : { requesterId: c.employeeId ?? null };
  if (q.status) f.status = q.status;
  const items = await Case.find(f).sort({ createdAt: -1 }).limit(500).populate('requesterId', 'code name').populate('attachmentFileIds', 'filename size').lean();
  res.json({ items: items.map((k) => shapeCase(k, c)), canManage: caseReader(c) });
};

/** POST /api/v1/cases */
export const postCases: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ type: z.enum(['HR query', 'Payroll query', 'IT', 'Facilities', 'Grievance', 'POSH complaint']), subject: reqStr(200), details: reqStr(5000), attachmentFileId: objectId.optional() }), req.body);
  const att = await assertAttachable(b.attachmentFileId, c.userId, 'case');
  const code = await nextCode('case', 'HD-', 4);
  const k = await Case.create(<any>{ code, requesterId: c.employeeId, type: b.type, subject: b.subject, details: b.details, confidential: ['Grievance', 'POSH complaint'].includes(b.type), attachmentFileIds: att ? [att] : [] });
  await audit(req, 'Case opened', 'Case', k._id, { code, type: b.type }); // no case text in audit
  res.status(201).json(k.toObject());
};

/** GET /api/v1/cases/:id */
export const getCasesById: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const k = await Case.findById(parse(objectId, req.params.id)).populate('requesterId', 'code name').populate('attachmentFileIds', 'filename size').lean();
  if (!k || (!caseReader(c) && !isSelf(c, (k.requesterId as any)?._id))) throw notFound('Case');
  res.json(shapeCase(k, c));
};

/** POST /api/v1/cases/:id/notes */
export const postCasesByIdNotes: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ text: reqStr(5000), private: z.boolean().default(false) }), req.body);
  const k = await Case.findById(parse(objectId, req.params.id));
  if (!k) throw notFound('Case');
  const staff = caseReader(c);
  if (!staff && !isSelf(c, k.requesterId)) throw notFound('Case');
  if (b.private && !staff) throw forbidden('Only authorised HR can add private notes.');
  if (k.status === 'Closed') throw unprocessable('This case is closed.');
  k.notes.push({ byUserId: c.userId, byName: c.displayName, text: b.text, private: b.private } as any);
  await k.save();
  await audit(req, 'Case note added', 'Case', k._id, { private: b.private });
  res.json(shapeCase(k.toObject(), c));
};

const CASE_MOVES: Record<string, string[]> = { Open: ['In progress', 'Resolved'], 'In progress': ['Resolved', 'Open'], Resolved: ['Closed', 'In progress'], Closed: [] };

/** POST /api/v1/cases/:id/status */
export const postCasesByIdStatus: RequestHandler = async (req, res) => {
  const c = ctx(req);
  if (!caseReader(c)) throw notFound('Case');
  const b = parse(z.object({ status: z.enum(['Open', 'In progress', 'Resolved', 'Closed']) }), req.body);
  const k = await Case.findById(parse(objectId, req.params.id)).lean();
  if (!k) throw notFound('Case');
  if (isSelf(c, k.requesterId)) throw forbidden('You cannot handle your own case.');
  if (!CASE_MOVES[k.status].includes(b.status)) throw unprocessable(`Cannot move a case from ${k.status} to ${b.status}.`);
  const u = await Case.findOneAndUpdate({ _id: k._id, status: k.status }, { status: b.status, ...(b.status === 'Resolved' ? { resolvedAt: new Date() } : {}) }, { returnDocument: 'after' });
  if (!u) throw conflict('Case changed. Refresh and try again.');
  await audit(req, 'Case status changed', 'Case', k._id, { to: b.status });
  res.json(shapeCase(u.toObject(), c));
};

// ---------------- Assets ----------------
/** GET /api/v1/assets */
export const getAssets: RequestHandler = async (req, res) => {
  const c = ctx(req);
  if (isHR(c)) return res.json({ items: await Asset.find().sort({ code: 1 }).populate('assignedTo', 'code name').lean() });
  res.json({ items: await Asset.find({ assignedTo: c.employeeId ?? null }, { valuePaise: 0 }).lean() });
};

/** POST /api/v1/assets */
export const postAssets: RequestHandler = async (req, res) => {
  const b = parse(z.object({ type: reqStr(60), model: reqStr(120), serial: reqStr(80), purchaseDate: dateStr, value: rupeesToPaise }), req.body);
  if (b.purchaseDate > todayIST()) throw badRequest('Purchase date cannot be in the future.');
  const dup = await Asset.findOne({ serial: b.serial }).collation({ locale: 'en', strength: 2 }).lean();
  if (dup) throw conflict(`Serial ${b.serial} is already registered as ${dup.code}.`);
  const code = await nextCode('asset', 'AST-', 4);
  const a = await Asset.create({ code, type: b.type, model: b.model, serial: b.serial, purchaseDate: b.purchaseDate, valuePaise: b.value, history: [{ action: 'Added to stock', on: todayIST(), byUserId: ctx(req).userId }] });
  await audit(req, 'Asset added', 'Asset', a._id, { code, serial: b.serial });
  res.status(201).json(a.toObject());
};

/** POST /api/v1/assets/:id/:action */
export const postAssetsByIdByAction: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const id = parse(objectId, req.params.id);
  const action = parse(z.enum(['assign', 'return', 'repair', 'repaired', 'retire']), req.params.action);
  const b = parse(z.object({ employeeId: objectId.optional(), condition: z.enum(['Good', 'Damaged', 'Lost']).optional(), note: str(300).optional() }), req.body);
  const today = todayIST();
  let upd;
  if (action === 'assign') {
    if (!b.employeeId) throw badRequest('Choose an employee.');
    const e = await Employee.findById(b.employeeId).lean();
    if (!e || e.status === 'Exited') throw badRequest('Assets can only be assigned to current employees.');
    upd = await Asset.findOneAndUpdate({ _id: id, status: 'In stock', assignedTo: null }, { status: 'Assigned', assignedTo: e._id, assignedOn: today, $push: { history: { action: 'Assigned', employeeId: e._id, on: today, byUserId: c.userId, note: b.note } } }, { returnDocument: 'after' });
    if (!upd) throw conflict('This asset is not in stock (it may already be assigned, under repair or retired).');
  } else if (action === 'return') {
    if (!b.condition) throw badRequest('Record the return condition.');
    const a = await Asset.findById(id).lean();
    if (!a || a.status !== 'Assigned') throw conflict('This asset is not assigned.');
    const next = b.condition === 'Good' ? 'In stock' : b.condition === 'Damaged' ? 'Under repair' : 'Retired';
    upd = await Asset.findOneAndUpdate({ _id: id, status: 'Assigned', assignedTo: a.assignedTo }, { status: next, assignedTo: null, assignedOn: '', $push: { history: { action: 'Returned', employeeId: a.assignedTo, condition: b.condition, on: today, byUserId: c.userId, note: b.note } } }, { returnDocument: 'after' });
    if (!upd) throw conflict('Asset changed. Refresh and try again.');
  } else {
    const from: Record<string, string[]> = { repair: ['In stock'], repaired: ['Under repair'], retire: ['In stock', 'Under repair'] };
    const to: Record<string, string> = { repair: 'Under repair', repaired: 'In stock', retire: 'Retired' };
    upd = await Asset.findOneAndUpdate({ _id: id, status: { $in: from[action] as any } }, { status: to[action], $push: { history: { action: to[action], on: today, byUserId: c.userId, note: b.note } } }, { returnDocument: 'after' });
    if (!upd) throw conflict(`This asset cannot be moved to ${to[action]} from its current state.`);
  }
  await audit(req, `Asset ${action}`, 'Asset', id, { employeeId: b.employeeId, condition: b.condition });
  res.json(upd.toObject());
};

// ---------------- Offboarding ----------------
const EXIT_TASKS = [
  { key: 'handover', title: 'Knowledge transfer and handover', owner: 'Manager' },
  { key: 'assets', title: 'Company assets returned', owner: 'HR' },
  { key: 'nodues', title: 'Finance no-dues: advances, loans, claims', owner: 'HR' },
  { key: 'interview', title: 'Exit interview completed', owner: 'HR' },
  { key: 'access', title: 'System access revoked', owner: 'HR' },
];

/** GET /api/v1/exits */
export const getExits: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const f = await scopeFilter(c);
  const items = await Exit.find(f, { settlement: 0 }).sort({ createdAt: -1 }).limit(300).populate('employeeId', 'code name dept managerId status').lean();
  res.json({ items });
};

/** GET /api/v1/exits/:id */
export const getExitsById: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const x = await Exit.findById(parse(objectId, req.params.id)).populate('employeeId', 'code name dept managerId status').lean();
  if (!x) throw notFound('Exit');
  await assertCanView(c, (x.employeeId as any)._id);
  // Settlement amounts are pay data: HR and the employee only.
  if (!isHR(c) && !isSelf(c, (x.employeeId as any)._id)) delete (x as any).settlement;
  res.json(x);
};

/** POST /api/v1/exits/resign */
export const postExitsResign: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const s = await getSettings();
  const b = parse(z.object({ reason: reqStr(1000), proposedLwd: dateStr }), req.body);
  const today = todayIST();
  if (b.proposedLwd < today) throw badRequest('Last working day cannot be in the past.');
  try {
    const code = await nextCode('exit', 'EX-', 3);
    const x = await Exit.create(<any>{ code, employeeId: c.employeeId, type: 'Resignation', reason: b.reason, initiatedBy: 'Employee', submittedOn: today, proposedLwd: b.proposedLwd, noticeDays: s.noticeDays, tasks: EXIT_TASKS, status: 'Submitted' });
    await audit(req, 'Resignation submitted', 'Exit', x._id, { proposedLwd: b.proposedLwd });
    res.status(201).json({ ...x.toObject(), policyLwd: addDays(today, s.noticeDays) });
  } catch (e: any) {
    if (e?.code === 11000) throw conflict('You already have an open resignation.');
    throw e;
  }
};

/** POST /api/v1/exits */
export const postExits: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const s = await getSettings();
  const b = parse(z.object({ employeeId: objectId, type: z.enum(['Termination', 'Retirement', 'Contract end', 'Resignation', 'Other']), reason: reqStr(1000), lwd: dateStr, noticeWaived: z.boolean().default(false) }), req.body);
  if (isSelf(c, b.employeeId)) throw forbidden('You cannot start your own separation here; use Resign in My workspace.');
  const e = await Employee.findById(b.employeeId).lean();
  if (!e || e.status === 'Exited') throw badRequest('Choose a current employee.');
  try {
    const out = await withTxn(async (session) => {
      const code = await nextCode('exit', 'EX-', 3);
      const [x] = await Exit.create([{ code, employeeId: e._id, type: b.type, reason: b.reason, initiatedBy: 'HR', submittedOn: todayIST(), proposedLwd: b.lwd, lwd: b.lwd, noticeDays: s.noticeDays, noticeWaived: b.noticeWaived, tasks: EXIT_TASKS, status: 'Approved', reviewerId: c.userId, decidedAt: new Date() }], { session });
      await Employee.updateOne({ _id: e._id }, { status: 'Notice', lwd: b.lwd }, { session });
      await audit(req, 'Separation initiated by HR', 'Exit', x._id, { type: b.type, lwd: b.lwd }, session);
      return x;
    });
    res.status(201).json(out.toObject());
  } catch (err: any) {
    if (err?.code === 11000) throw conflict('This employee already has an open separation.');
    throw err;
  }
};

/** POST /api/v1/exits/:id/decide */
export const postExitsByIdDecide: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ decision: z.enum(['approve', 'reject']), lwd: dateStr.optional(), noticeWaived: z.boolean().optional(), reason: str(500).optional() }), req.body);
  const x = await Exit.findById(parse(objectId, req.params.id)).lean();
  if (!x) throw notFound('Exit');
  await assertCanDecide(c, x.employeeId);
  if (b.decision === 'reject' && !b.reason) throw badRequest('Give a reason when rejecting.');
  const lwd = b.lwd || x.proposedLwd!;
  if (b.decision === 'approve' && lwd < x.submittedOn) throw badRequest('Last working day cannot be before the resignation date.');
  if (b.noticeWaived && !isHR(c)) throw forbidden('Only HR can waive the notice period.');
  const out = await withTxn(async (session) => {
    const u = await Exit.findOneAndUpdate({ _id: x._id, status: 'Submitted' }, b.decision === 'approve' ? { status: 'Approved', lwd, noticeWaived: !!b.noticeWaived, reviewerId: c.userId, decidedAt: new Date(), decisionReason: b.reason || '' } : { status: 'Rejected', reviewerId: c.userId, decidedAt: new Date(), decisionReason: b.reason }, { returnDocument: 'after', session });
    if (!u) throw conflict('This resignation has already been decided.');
    if (b.decision === 'approve') await Employee.updateOne({ _id: x.employeeId }, { status: 'Notice', lwd }, { session });
    await audit(req, b.decision === 'approve' ? 'Resignation approved' : 'Resignation rejected', 'Exit', x._id, { lwd, reason: b.reason }, session);
    return u;
  });
  res.json(out.toObject());
};

/** POST /api/v1/exits/:id/withdraw */
export const postExitsByIdWithdraw: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const x = await Exit.findById(parse(objectId, req.params.id)).lean();
  if (!x || !isSelf(c, x.employeeId)) throw notFound('Exit');
  const u = await Exit.findOneAndUpdate({ _id: x._id, status: 'Submitted' }, { status: 'Withdrawn' }, { returnDocument: 'after' });
  if (!u) throw conflict('Only a resignation awaiting a decision can be withdrawn. Contact HR otherwise.');
  await audit(req, 'Resignation withdrawn', 'Exit', x._id, {});
  res.json(u.toObject());
};

/** PATCH /api/v1/exits/:id */
export const patchExitsById: RequestHandler = async (req, res) => {
  const b = parse(z.object({ lwd: dateStr.optional(), noticeWaived: z.boolean().optional(), exitInterview: str(3000).optional() }), req.body);
  const x = await Exit.findById(parse(objectId, req.params.id));
  if (!x || x.status !== 'Approved') throw conflict('Only approved, unsettled separations can be edited.');
  if (isSelf(ctx(req), x.employeeId)) throw forbidden();
  if (b.lwd) {
    x.lwd = b.lwd;
    await Employee.updateOne({ _id: x.employeeId }, { lwd: b.lwd });
  }
  if (b.noticeWaived !== undefined) x.noticeWaived = b.noticeWaived;
  if (b.exitInterview !== undefined) x.exitInterview = { done: true, summary: b.exitInterview, at: new Date() } as any;
  await x.save();
  await audit(req, 'Separation updated', 'Exit', x._id, { lwd: b.lwd, noticeWaived: b.noticeWaived });
  res.json(x.toObject());
};

/** POST /api/v1/exits/:id/tasks/:key */
export const postExitsByIdTasksByKey: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const key = parse(z.enum(['handover', 'assets', 'nodues', 'interview', 'access']), req.params.key);
  const b = parse(z.object({ done: z.boolean(), note: str(500).optional() }), req.body);
  const x = await Exit.findById(parse(objectId, req.params.id));
  if (!x) throw notFound('Exit');
  if (x.status !== 'Approved') throw unprocessable('Clearance applies to approved, unsettled separations.');
  if (isSelf(c, x.employeeId)) throw forbidden('You cannot clear your own exit tasks.');
  const t = x.tasks.find((k) => k.key === key)!;
  if (!isHR(c)) {
    if (key !== 'handover') throw forbidden('Only HR can update this clearance item.');
    await assertCanDecide(c, x.employeeId);
  }
  if (b.done) {
    if (key === 'assets' && (await Asset.exists({ assignedTo: x.employeeId }))) throw unprocessable('Assets are still assigned. Record their return first.');
    if (key === 'interview' && !x.exitInterview?.done) throw unprocessable('Record the exit interview summary first.');
    if (key === 'access') {
      if ((x.lwd || '') > todayIST()) throw unprocessable('Access can be revoked on or after the last working day.');
      const u = await User.findOneAndUpdate({ employeeId: x.employeeId }, { status: 'disabled' }, { returnDocument: 'after' });
      if (u) await revokeAllSessions(u._id);
    }
  } else if (key === 'access') throw unprocessable('Access revocation cannot be undone here; re-enable the account in Accounts if needed.');
  t.doneAt = b.done ? new Date() : (undefined as any);
  t.doneBy = b.done ? c.userId : (undefined as any);
  t.note = b.note || '';
  await x.save();
  await audit(req, b.done ? 'Exit clearance completed' : 'Exit clearance reopened', 'Exit', x._id, { task: key });
  res.json(x.toObject());
};

/** GET /api/v1/exits/:id/settlement */
export const getExitsByIdSettlement: RequestHandler = async (req, res) => {
  const x = await Exit.findById(parse(objectId, req.params.id)).lean();
  if (!x) throw notFound('Exit');
  if (x.status === 'Settled') return res.json({ final: true, ...(x.settlement as any) });
  res.json({ final: false, ...(await previewSettlement(String(x._id))), exit: undefined });
};

/** POST /api/v1/exits/:id/settle */
export const postExitsByIdSettle: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const x = await Exit.findById(parse(objectId, req.params.id)).lean();
  if (!x) throw notFound('Exit');
  if (isSelf(c, x.employeeId)) throw forbidden('You cannot settle your own exit.');
  res.json(await settle(req, String(x._id)));
};
