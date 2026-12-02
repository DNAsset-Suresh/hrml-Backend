import type { RequestHandler } from 'express';
import { ctx } from '../middleware/context.js';
import { Employee, User } from '../models/index.js';
import { assertCanView, isHR, isSelf, serializeEmployee, visibleEmployeeIds } from '../services/access.js';
import { audit } from '../services/audit.js';
import { createInvite, verifyPassword } from '../services/auth.js';
import { ctcAt, revisionsByEmployee } from '../services/compensation.js';
import { createEmployeeRecords, deleteEmployeeRecords, validateEmployeeRules } from '../services/employees.js';
import { withTxn } from '../services/txn.js';
import { todayIST } from '../utils/dates.js';
import { badRequest, forbidden, notFound } from '../utils/errors.js';
import { BANK_RE, IFSC_RE, objectId, pageQuery, parse, str, z } from '../validators/common.js';
import { baseFields, createSchema, updateSchema } from '../validators/employees.validators.js';

async function withCurrentCtc(items: any[]) {
  const revs = await revisionsByEmployee(items.map((e) => e._id));
  const t = todayIST();
  for (const e of items) e.ctcPaise = ctcAt(e.ctcPaise, revs.get(String(e._id)) || [], t);
  return items;
}

const SORTS: Record<string, any> = { name: { name: 1 }, code: { code: 1 }, doj: { doj: -1 }, dept: { dept: 1, name: 1 } };

/** GET /api/v1/employees/ */
export const getRoot: RequestHandler = async (req, res) => {
  const c = ctx(req);
  if (c.role === 'employee') throw forbidden('The employee directory is available to HR and managers.');
  const q = parse(pageQuery.extend({ q: str(80).optional(), dept: str(80).optional(), status: z.enum(['Active', 'Notice', 'Exited', 'Current', 'All']).optional(), sort: z.enum(['name', 'code', 'doj', 'dept']).optional() }), req.query);
  const ids = await visibleEmployeeIds(c);
  const f: any = ids === null ? {} : { _id: { $in: ids } };
  if (q.dept) f.dept = q.dept;
  if (q.status === 'Current' || !q.status) f.status = { $ne: 'Exited' };
  else if (q.status !== 'All') f.status = q.status;
  if (q.q) {
    const rx = new RegExp(q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ name: rx }, { email: rx }, { code: rx }, { designation: rx }];
  }
  const [items, total] = await Promise.all([
    Employee.find(f).sort(SORTS[q.sort || 'code']).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    Employee.countDocuments(f),
  ]);
  await withCurrentCtc(items);
  res.json({ items: items.map((e) => serializeEmployee(e, c)), total, page: q.page, limit: q.limit });
};

/** Minimal list for pickers. Managers see their team; HR sees everyone.
 * GET /api/v1/employees/options
 */
export const getOptions: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const ids = await visibleEmployeeIds(c);
  const f: any = { status: { $ne: 'Exited' }, ...(ids === null ? {} : { _id: { $in: ids } }) };
  const items = await Employee.find(f, { code: 1, name: 1, dept: 1, managerId: 1, role: 1 }).sort({ name: 1 }).limit(2000).lean();
  res.json({ items: items.map((e) => ({ id: String(e._id), code: e.code, name: e.name, dept: e.dept, role: e.role, managerId: e.managerId ? String(e.managerId) : null })) });
};

/** GET /api/v1/employees/me */
export const getMe: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const e = await Employee.findById(c.employeeId).lean();
  if (!e) throw notFound('Employee');
  await withCurrentCtc([e]);
  const mgr = e.managerId ? await Employee.findById(e.managerId, { name: 1, code: 1 }).lean() : null;
  res.json({ ...serializeEmployee(e, c), manager: mgr ? { id: String(mgr._id), name: mgr.name, code: mgr.code } : null });
};

/** PATCH /api/v1/employees/me/profile */
export const patchMeProfile: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ phone: baseFields.phone, address: str(500).optional() }), req.body);
  const e = await Employee.findById(c.employeeId);
  if (!e) throw notFound('Employee');
  if (b.phone !== undefined) e.phone = b.phone;
  if (b.address !== undefined) e.address = b.address;
  await e.save();
  await audit(req, 'Profile updated', 'Employee', e._id, { fields: Object.keys(b) });
  res.json(serializeEmployee(e.toObject(), c));
};

/** Bank details change requires re-entering the password; the change is audited without values.
 * PUT /api/v1/employees/me/bank
 */
export const putMeBank: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ bankAccount: z.string().trim().regex(BANK_RE, 'Bank account number must be 9 to 18 digits.'), ifsc: z.string().trim().toUpperCase().regex(IFSC_RE, 'IFSC must look like HDFC0001234.'), password: z.string().max(200) }), req.body);
  const u = await User.findById(c.userId);
  if (!u?.passwordHash || !(await verifyPassword(u.passwordHash, b.password))) throw badRequest('Password is incorrect.');
  await Employee.updateOne({ _id: c.employeeId }, { bankAccount: b.bankAccount, ifsc: b.ifsc });
  await audit(req, 'Bank details changed', 'Employee', c.employeeId, {});
  res.json({ ok: true, message: 'Bank details updated. Payroll uses them from the next calculation.' });
};

/** GET /api/v1/employees/:id */
export const getById: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const id = parse(objectId, req.params.id);
  await assertCanView(c, id);
  const e = await Employee.findById(id).lean();
  if (!e) throw notFound('Employee');
  await withCurrentCtc([e]);
  const mgr = e.managerId ? await Employee.findById(e.managerId, { name: 1, code: 1 }).lean() : null;
  const user = isHR(c) ? await User.findOne({ employeeId: e._id }, { status: 1, email: 1 }).lean() : null;
  res.json({ ...serializeEmployee(e, c), manager: mgr ? { id: String(mgr._id), name: mgr.name, code: mgr.code } : null, account: user ? { id: String(user._id), status: user.status } : undefined });
};

/** Full identifiers for HR or the employee themself. Every reveal is audited.
 * POST /api/v1/employees/:id/reveal
 */
export const postByIdReveal: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const id = parse(objectId, req.params.id);
  if (!isHR(c) && !isSelf(c, id)) throw notFound('Employee');
  const e = await Employee.findById(id).lean();
  if (!e) throw notFound('Employee');
  await audit(req, 'Sensitive identifiers viewed', 'Employee', id, {});
  const s = serializeEmployee(e, c, { reveal: true }) as any;
  res.json({ pan: s.pan, uan: s.uan, esic: s.esic, bankAccount: s.bankAccount, ifsc: s.ifsc });
};

/** POST /api/v1/employees/ */
export const postRoot: RequestHandler = async (req, res) => {
  const b = parse(createSchema, req.body);
  const { ctc, ...rest } = b;
  const { emp, user } = await withTxn((session) => createEmployeeRecords(req, { ...(rest as any), ctcPaise: ctc, managerId: rest.managerId || null }, session));
  const inv = await createInvite(user._id);
  res.status(201).json({ employee: serializeEmployee(emp.toObject(), ctx(req)), setupUrl: inv.url, delivery: 'Not emailed. Share the one-time setup link with the employee through a trusted channel.' });
};

/** PATCH /api/v1/employees/:id */
export const patchById: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const b = parse(updateSchema.extend({ version: z.number().int().optional() }), req.body);
  const e = await Employee.findById(id);
  if (!e) throw notFound('Employee');
  if (e.status === 'Exited') throw badRequest('Exited employee records are read-only.');
  if (b.version !== undefined && b.version !== (e as any).version) throw badRequest('This record changed since you opened it. Reload and try again.');
  await validateEmployeeRules({ ...b, doj: e.doj, dob: b.dob ?? e.dob ?? undefined, managerId: b.managerId || undefined } as any, id);
  const { version: _v, ...fields } = b;
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) (e as any)[k] = k === 'managerId' ? v || null : v;
  await e.save();
  if (b.role || b.email || b.name) await User.updateOne({ employeeId: e._id }, { ...(b.role ? { role: b.role } : {}), ...(b.email ? { email: b.email } : {}), ...(b.name ? { displayName: b.name } : {}) });
  await audit(req, 'Employee updated', 'Employee', e._id, { fields: Object.keys(fields) });
  res.json(serializeEmployee(e.toObject(), ctx(req)));
};

/** DELETE /api/v1/employees/:id */
export const deleteById: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const id = parse(objectId, req.params.id);
  if (isSelf(c, id)) throw badRequest('You cannot delete your own employee record.');
  const result = await withTxn((session) => deleteEmployeeRecords(req, id, session));
  res.json(result);
};
