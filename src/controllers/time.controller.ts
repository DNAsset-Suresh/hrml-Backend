import type { RequestHandler } from 'express';
import { ctx } from '../middleware/context.js';
import { Attendance, AttendanceCorrection, Employee, Holiday, Leave } from '../models/index.js';
import { assertCanDecide, assertCanView, isSelf, scopeFilter, visibleEmployeeIds } from '../services/access.js';
import { audit } from '../services/audit.js';
import { loadCalendar } from '../services/calendar.js';
import { dayInfos } from '../services/dayStatus.js';
import { applyLeave, balances, cancelLeave, decideLeave } from '../services/leave.js';
import { getSettings } from '../services/settings.js';
import { withTxn } from '../services/txn.js';
import { minutesBetween, monthEnd, monthStart, timeIST, todayIST } from '../utils/dates.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../utils/errors.js';
import { dateStr, monthStr, objectId, parse, reqStr, str, timeStr, z } from '../validators/common.js';
import { corrSchema, leaveSchema } from '../validators/time.validators.js';

const HALF_DAY_BELOW_MIN = 240;

// under 4 hours worked = half-day

function statusFor(minutes: number) {
  return minutes < HALF_DAY_BELOW_MIN ? 'Half-day' : 'Present';
}

// ---------------- Attendance ----------------
/** POST /api/v1/attendance/punch-in */
export const postAttendancePunchIn: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ mode: z.enum(['Office', 'WFH', 'Client site']).default('Office') }), req.body);
  const now = new Date(); // server time, never the browser's
  const date = todayIST(now);
  const emp = await Employee.findById(c.employeeId).lean();
  if (!emp || emp.status === 'Exited') throw forbidden();
  if (date < emp.doj) throw unprocessable('You cannot punch in before your joining date.');
  const onLeave = await Leave.findOne({ employeeId: c.employeeId, status: 'Approved', from: { $lte: date }, to: { $gte: date }, halfDay: false }).lean();
  if (onLeave) throw unprocessable('You are on approved leave today. Cancel the leave first if you are working.');
  try {
    const a = await Attendance.create(<any>{ employeeId: c.employeeId, date, inAt: now, inTime: timeIST(now), mode: b.mode, status: 'Present', source: 'punch' });
    await audit(req, 'Punched in', 'Attendance', a._id, { date, mode: b.mode });
    res.status(201).json(a.toObject());
  } catch (e: any) {
    if (e?.code === 11000) throw conflict('You have already punched in today.');
    throw e;
  }
};

/** POST /api/v1/attendance/punch-out */
export const postAttendancePunchOut: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const now = new Date();
  const date = todayIST(now);
  const a = await Attendance.findOne({ employeeId: c.employeeId, date });
  if (!a?.inAt) throw unprocessable('Punch in first.');
  if (a.outAt) throw conflict('You have already punched out today.');
  const minutes = Math.round((now.getTime() - a.inAt.getTime()) / 60000);
  const upd = await Attendance.findOneAndUpdate({ _id: a._id, outAt: null }, { outAt: now, outTime: timeIST(now), minutes, status: statusFor(minutes) }, { returnDocument: 'after' });
  if (!upd) throw conflict('You have already punched out today.');
  await audit(req, 'Punched out', 'Attendance', a._id, { date, minutes });
  res.json(upd.toObject());
};

/** GET /api/v1/attendance/today */
export const getAttendanceToday: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const a = await Attendance.findOne({ employeeId: c.employeeId, date: todayIST() }).lean();
  res.json({ date: todayIST(), record: a, serverTime: timeIST(new Date()) });
};

/** Register for one employee and month with per-day status (leave > holiday/weekend > attendance).
 * GET /api/v1/attendance/register
 */
export const getAttendanceRegister: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const q = parse(z.object({ employeeId: objectId.optional(), month: monthStr }), req.query);
  const employeeId = q.employeeId || (c.employeeId ? String(c.employeeId) : null);
  if (!employeeId) throw badRequest('Choose an employee.');
  await assertCanView(c, employeeId);
  const emp = await Employee.findById(employeeId).lean();
  if (!emp) throw notFound('Employee');
  const s = await getSettings();
  const from = monthStart(q.month) > emp.doj ? monthStart(q.month) : emp.doj;
  const to = emp.lwd && emp.lwd < monthEnd(q.month) ? emp.lwd : monthEnd(q.month);
  const today = todayIST();
  const cal = await loadCalendar(monthStart(q.month), monthEnd(q.month), s.weekendDays);
  const days = from <= to ? await dayInfos(emp._id, from, to, cal, today) : [];
  const recs = await Attendance.find({ employeeId, date: { $gte: monthStart(q.month), $lte: monthEnd(q.month) } }).lean();
  const recMap = new Map(recs.map((r) => [r.date, r]));
  const summary = { present: 0, half: 0, absent: 0, leave: 0, lop: 0, missing: 0 };
  for (const d of days) {
    if (d.kind === 'present') summary.present++;
    if (d.kind === 'half') summary.half++;
    if (d.kind === 'absent') summary.absent++;
    if (d.kind === 'leave' || d.kind === 'leave-lop') summary.leave++;
    if (d.kind === 'missing') summary.missing++;
    summary.lop += d.lop;
  }
  res.json({
    employee: { id: String(emp._id), code: emp.code, name: emp.name },
    month: q.month,
    days: days.map((d) => ({ ...d, record: recMap.get(d.date) ? { inTime: recMap.get(d.date)!.inTime, outTime: recMap.get(d.date)!.outTime, mode: recMap.get(d.date)!.mode, minutes: recMap.get(d.date)!.minutes, source: recMap.get(d.date)!.source } : null })),
    summary,
  });
};

/** Team/daily view: everyone visible to the caller on one date.
 * GET /api/v1/attendance/daily
 */
export const getAttendanceDaily: RequestHandler = async (req, res) => {
  const c = ctx(req);
  if (c.role === 'employee') throw forbidden();
  const q = parse(z.object({ date: dateStr.optional() }), req.query);
  const date = q.date || todayIST();
  const ids = await visibleEmployeeIds(c);
  const emps = await Employee.find({ ...(ids ? { _id: { $in: ids } } : {}), doj: { $lte: date }, status: { $ne: 'Exited' } }, { code: 1, name: 1, dept: 1 }).sort({ name: 1 }).lean();
  const recs = await Attendance.find({ date, employeeId: { $in: emps.map((e) => e._id) } }).lean();
  const leaves = await Leave.find({ status: 'Approved', from: { $lte: date }, to: { $gte: date }, employeeId: { $in: emps.map((e) => e._id) } }).lean();
  const s = await getSettings();
  const cal = await loadCalendar(date, date, s.weekendDays);
  const holiday = cal.holidays.has(date) ? (await Holiday.findOne({ date }).lean())?.name : null;
  const weekend = cal.weekend.has(new Date(date + 'T00:00:00Z').getUTCDay());
  res.json({
    date,
    holiday,
    weekend,
    rows: emps.map((e) => {
      const r = recs.find((x) => String(x.employeeId) === String(e._id));
      const l = leaves.find((x) => String(x.employeeId) === String(e._id));
      return { employeeId: String(e._id), code: e.code, name: e.name, dept: e.dept, status: l ? `Leave · ${l.type}` : r ? r.status : holiday ? 'Holiday' : weekend ? 'Weekend' : date < todayIST() ? 'Missing' : 'Not punched', inTime: r?.inTime || '', outTime: r?.outTime || '', mode: r?.mode || '', minutes: r?.minutes || 0 };
    }),
  });
};

/** HR can mark a day Absent/Half-day/Present explicitly (audited).
 * PUT /api/v1/attendance/:employeeId/:date
 */
export const putAttendanceByEmployeeIdByDate: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const employeeId = parse(objectId, req.params.employeeId);
  const date = parse(dateStr, req.params.date);
  const b = parse(z.object({ status: z.enum(['Present', 'Half-day', 'Absent']), inTime: z.union([z.literal(''), timeStr]).optional(), outTime: z.union([z.literal(''), timeStr]).optional(), mode: z.enum(['Office', 'WFH', 'Client site']).default('Office'), reason: reqStr(300) }), req.body);
  if (isSelf(c, employeeId)) throw forbidden('You cannot edit your own attendance; submit a correction instead.');
  if (date > todayIST()) throw badRequest('Attendance cannot be recorded for a future date.');
  if (b.inTime && b.outTime && b.outTime <= b.inTime) throw badRequest('Out time must be after in time.');
  const minutes = b.inTime && b.outTime ? minutesBetween(b.inTime, b.outTime) : 0;
  const a = await Attendance.findOneAndUpdate({ employeeId, date }, { status: b.status, inTime: b.inTime || '', outTime: b.outTime || '', mode: b.mode, minutes, source: 'hr' }, { upsert: true, returnDocument: 'after' });
  await audit(req, 'Attendance set by HR', 'Attendance', a._id, { date, status: b.status, reason: b.reason });
  res.json(a.toObject());
};

/** POST /api/v1/attendance/corrections */
export const postAttendanceCorrections: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(corrSchema, req.body);
  if (b.date > todayIST()) throw badRequest('Corrections can only be requested for today or past dates.');
  if (b.outTime <= b.inTime) throw badRequest('Out time must be after in time.');
  const emp = await Employee.findById(c.employeeId).lean();
  if (!emp || b.date < emp.doj) throw badRequest('The date is before your joining date.');
  try {
    const r = await AttendanceCorrection.create(<any>{ employeeId: c.employeeId, ...b, status: 'Pending' });
    await audit(req, 'Attendance correction requested', 'AttendanceCorrection', r._id, { date: b.date });
    res.status(201).json(r.toObject());
  } catch (e: any) {
    if (e?.code === 11000) throw conflict('You already have a pending correction for this date.');
    throw e;
  }
};

/** GET /api/v1/attendance/corrections */
export const getAttendanceCorrections: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const q = parse(z.object({ status: z.enum(['Pending', 'Approved', 'Rejected', 'Cancelled']).optional(), mine: z.enum(['1', '0']).optional() }), req.query);
  const f: any = q.mine === '1' ? { employeeId: c.employeeId } : await scopeFilter(c);
  if (q.status) f.status = q.status;
  const items = await AttendanceCorrection.find(f).sort({ createdAt: -1 }).limit(500).populate('employeeId', 'code name').lean();
  res.json({ items });
};

/** POST /api/v1/attendance/corrections/:id/:decision */
export const postAttendanceCorrectionsByIdByDecision: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const id = parse(objectId, req.params.id);
  const decision = parse(z.enum(['approve', 'reject', 'cancel']), req.params.decision);
  const b = parse(z.object({ reason: str(500).optional() }), req.body);
  const r = await AttendanceCorrection.findById(id).lean();
  if (!r) throw notFound('Correction');
  if (decision === 'cancel') {
    if (!isSelf(c, r.employeeId)) throw forbidden();
    const u = await AttendanceCorrection.findOneAndUpdate({ _id: id, status: 'Pending' }, { status: 'Cancelled' }, { returnDocument: 'after' });
    if (!u) throw conflict('Only pending corrections can be cancelled.');
    return res.json(u.toObject());
  }
  await assertCanDecide(c, r.employeeId);
  if (decision === 'reject' && !b.reason) throw badRequest('Give a reason when rejecting.');
  const out = await withTxn(async (session) => {
    const u = await AttendanceCorrection.findOneAndUpdate({ _id: id, status: 'Pending' }, { status: decision === 'approve' ? 'Approved' : 'Rejected', reviewerId: c.userId, decidedAt: new Date(), decisionReason: b.reason || '' }, { returnDocument: 'after', session });
    if (!u) throw conflict('This correction has already been decided.');
    if (decision === 'approve') {
      const minutes = minutesBetween(r.inTime, r.outTime);
      await Attendance.findOneAndUpdate(
        { employeeId: r.employeeId, date: r.date },
        { inTime: r.inTime, outTime: r.outTime, mode: r.mode, minutes, status: statusFor(minutes), source: 'correction' },
        { upsert: true, returnDocument: 'after', session },
      );
    }
    await audit(req, decision === 'approve' ? 'Attendance correction approved' : 'Attendance correction rejected', 'AttendanceCorrection', id, { date: r.date, reason: b.reason }, session);
    return u.toObject();
  });
  res.json(out);
};

// ---------------- Leave ----------------
/** GET /api/v1/leave/balances */
export const getLeaveBalances: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const q = parse(z.object({ employeeId: objectId.optional(), year: z.coerce.number().int().min(2000).max(2100).optional() }), req.query);
  const employeeId = q.employeeId || (c.employeeId ? String(c.employeeId) : null);
  if (!employeeId) throw badRequest('Choose an employee.');
  await assertCanView(c, employeeId);
  res.json({ year: q.year || +todayIST().slice(0, 4), balances: await balances(employeeId, q.year || +todayIST().slice(0, 4)) });
};

/** GET /api/v1/leave */
export const getLeave: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const q = parse(z.object({ status: z.enum(['Pending', 'Approved', 'Rejected', 'Cancelled']).optional(), mine: z.enum(['1', '0']).optional(), from: dateStr.optional(), to: dateStr.optional(), employeeId: objectId.optional() }), req.query);
  let f: any = q.mine === '1' ? { employeeId: c.employeeId } : await scopeFilter(c);
  if (q.employeeId) {
    await assertCanView(c, q.employeeId);
    f = { employeeId: q.employeeId };
  }
  if (q.status) f.status = q.status;
  if (q.from) f.to = { $gte: q.from };
  if (q.to) f.from = { $lte: q.to };
  const items = await Leave.find(f).sort({ from: -1 }).limit(500).populate('employeeId', 'code name dept').lean();
  res.json({ items });
};

/** POST /api/v1/leave */
export const postLeave: RequestHandler = async (req, res) => {
  res.status(201).json(await applyLeave(req, parse(leaveSchema, req.body)));
};

/** POST /api/v1/leave/:id/approve */
export const postLeaveByIdApprove: RequestHandler = async (req, res) => res.json(await decideLeave(req, parse(objectId, req.params.id), true, parse(z.object({ reason: str(500).optional() }), req.body).reason));

/** POST /api/v1/leave/:id/reject */
export const postLeaveByIdReject: RequestHandler = async (req, res) => res.json(await decideLeave(req, parse(objectId, req.params.id), false, parse(z.object({ reason: reqStr(500) }), req.body).reason));

/** POST /api/v1/leave/:id/cancel */
export const postLeaveByIdCancel: RequestHandler = async (req, res) => res.json(await cancelLeave(req, parse(objectId, req.params.id)));

/** Calendar: approved/pending leave visible to the caller plus holidays for a month.
 * GET /api/v1/leave/calendar
 */
export const getLeaveCalendar: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const q = parse(z.object({ month: monthStr }), req.query);
  const f: any = { ...(await scopeFilter(c)), status: { $in: ['Pending', 'Approved'] }, from: { $lte: monthEnd(q.month) }, to: { $gte: monthStart(q.month) } };
  const [leaves, holidays] = await Promise.all([Leave.find(f).populate('employeeId', 'code name').lean(), Holiday.find({ date: { $gte: monthStart(q.month), $lte: monthEnd(q.month) } }).lean()]);
  res.json({ leaves, holidays });
};

// ---------------- Holidays ----------------
/** GET /api/v1/holidays */
export const getHolidays: RequestHandler = async (req, res) => {
  const q = parse(z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }), req.query);
  const y = q.year || +todayIST().slice(0, 4);
  res.json({ items: await Holiday.find({ date: { $gte: `${y}-01-01`, $lte: `${y}-12-31` } }).sort({ date: 1 }).lean() });
};

/** POST /api/v1/holidays */
export const postHolidays: RequestHandler = async (req, res) => {
  const b = parse(z.object({ date: dateStr, name: reqStr(120), optional: z.boolean().optional() }), req.body);
  const h = await Holiday.create(b);
  await audit(req, 'Holiday added', 'Holiday', h._id, b);
  res.status(201).json(h.toObject());
};

/** DELETE /api/v1/holidays/:id */
export const deleteHolidaysById: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const h = await Holiday.findByIdAndDelete(id).lean();
  if (!h) throw notFound('Holiday');
  await audit(req, 'Holiday removed', 'Holiday', id, { date: h.date, name: h.name });
  res.json({ ok: true });
};
