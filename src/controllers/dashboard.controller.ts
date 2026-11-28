import type { RequestHandler } from 'express';
import { ctx } from '../middleware/context.js';
import { Asset, Attendance, AttendanceCorrection, Candidate, Course, Employee, Enrollment, Exit, Expense, Leave, PayrollLine, PayrollRun, Requisition } from '../models/index.js';
import { directReportIds, isHR, visibleEmployeeIds } from '../services/access.js';
import { isWorkingDay, loadCalendar } from '../services/calendar.js';
import { ctcAt, revisionsByEmployee } from '../services/compensation.js';
import { getSettings } from '../services/settings.js';
import { addDays, diffDays, shiftMonth, todayIST } from '../utils/dates.js';

const mmdd = (d?: string | null) => (d ? d.slice(5) : '');

/** Role-specific dashboard. Every figure is computed from records the caller may see.
 * GET /api/v1/dashboard
 */
export const getDashboard: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const today = todayIST();
  const ids = await visibleEmployeeIds(c);
  const scope = ids === null ? {} : { _id: { $in: ids } };
  const team = c.role === 'manager' ? await directReportIds(c) : [];
  const current = await Employee.find({ ...scope, status: { $ne: 'Exited' }, doj: { $lte: today } }, { name: 1, code: 1, dob: 1, doj: 1, status: 1, lwd: 1, dept: 1 }).lean();
  const peopleIds = c.role === 'employee' ? [c.employeeId] : c.role === 'manager' ? team : current.map((e) => e._id);
  const [present, onLeave] = await Promise.all([
    Attendance.countDocuments({ date: today, employeeId: { $in: peopleIds } }),
    Leave.find({ status: 'Approved', from: { $lte: today }, to: { $gte: today }, employeeId: { $in: peopleIds } }).populate('employeeId', 'name code').lean(),
  ]);
  let pendingApprovals = 0;
  if (c.role !== 'employee') {
    const decidable = isHR(c) ? (c.employeeId ? { $ne: c.employeeId } : { $exists: true }) : { $in: team };
    const counts = await Promise.all([Leave.countDocuments({ employeeId: decidable, status: 'Pending' }), Expense.countDocuments({ employeeId: decidable, status: 'Submitted' }), AttendanceCorrection.countDocuments({ employeeId: decidable, status: 'Pending' }), Exit.countDocuments({ employeeId: decidable, status: 'Submitted' })]);
    pendingApprovals = counts.reduce((a, b) => a + b, 0);
  }
  const in30 = addDays(today, 30);
  const upcoming = (field: 'dob' | 'doj') =>
    current
      .filter((e) => e[field])
      .map((e) => {
        let next = `${today.slice(0, 4)}-${mmdd(e[field])}`;
        if (mmdd(e[field]) === '02-29' && !/^\d{4}-02-29$/.test(next)) next = `${today.slice(0, 4)}-02-28`;
        if (next < today) next = `${+today.slice(0, 4) + 1}-${mmdd(e[field])}`;
        return { name: e.name, code: e.code, date: next, years: +next.slice(0, 4) - +String(e[field]).slice(0, 4) };
      })
      .filter((x) => x.date <= in30 && (field === 'dob' || x.years > 0))
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(0, 8);
  const out: any = {
    role: c.role,
    asOf: today,
    headcount: c.role === 'employee' ? undefined : (c.role === 'manager' ? team.length : current.length),
    noticePeriod: c.role === 'employee' ? undefined : current.filter((e) => e.status === 'Notice' && (isHR(c) || team.some((t) => String(t) === String(e._id)))).map((e) => ({ name: e.name, code: e.code, lwd: e.lwd })),
    attendanceToday: { punchedIn: present, of: peopleIds.length },
    onLeaveToday: onLeave.map((l: any) => ({ name: l.employeeId?.name, type: l.type })),
    pendingApprovals,
    birthdays: c.role === 'employee' ? [] : upcoming('dob').map(({ years: _y, ...x }) => x),
    anniversaries: c.role === 'employee' ? [] : upcoming('doj'),
    definitions: { headcount: 'Active + notice-period employees who have joined (HR: company; manager: direct reports)', attendanceToday: 'Employees with an attendance record today / people in scope' },
  };
  if (isHR(c)) {
    const monthStart = today.slice(0, 7) + '-01';
    const [openReqs, joiners, exits, lastRun, mandatory] = await Promise.all([
      Requisition.find({ status: 'Open' }).lean(),
      Employee.countDocuments({ doj: { $gte: monthStart, $lte: today } }),
      Employee.countDocuments({ status: 'Exited', lwd: { $gte: monthStart, $lte: today } }),
      PayrollRun.findOne({ status: 'Locked' }).sort({ period: -1 }).lean(),
      Course.find({ mandatory: true, active: true }, { _id: 1 }).lean(),
    ]);
    const enr = await Enrollment.aggregate([{ $match: { courseId: { $in: mandatory.map((m) => m._id) }, employeeId: { $in: current.map((e) => e._id) } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
    out.openPositions = openReqs.reduce((n, r) => n + r.openings - r.filled, 0);
    out.joinersThisMonth = joiners;
    out.exitsThisMonth = exits;
    out.payroll = lastRun ? { period: lastRun.period, ...(lastRun.totals as any) } : null;
    const required = mandatory.length * current.length;
    out.mandatoryTraining = { completed: enr.find((x: any) => x._id === 'Completed')?.n || 0, required, pct: required ? Math.round(((enr.find((x: any) => x._id === 'Completed')?.n || 0) / required) * 100) : 100 };
    out.assets = { assigned: await Asset.countDocuments({ status: 'Assigned' }), inStock: await Asset.countDocuments({ status: 'In stock' }) };
  }
  if (c.employeeId) {
    const [myToday, lastSlip] = await Promise.all([Attendance.findOne({ employeeId: c.employeeId, date: today }).lean(), PayrollLine.findOne({ employeeId: c.employeeId, status: 'Locked' }).sort({ period: -1 }).lean()]);
    out.me = { attendance: myToday, lastPayslip: lastSlip ? { id: String(lastSlip._id), period: lastSlip.period, netPaise: lastSlip.netPaise } : null };
  }
  res.json(out);
};

/** HR analytics: breakdowns, trends and funnel. Case data is never included.
 * GET /api/v1/analytics
 */
export const getAnalytics: RequestHandler = async (_req, res) => {
  const today = todayIST();
  const s = await getSettings();
  const emps = await Employee.find({ status: { $ne: 'Exited' }, doj: { $lte: today } }, { dept: 1, state: 1, doj: 1, ctcPaise: 1, gender: 1 }).lean();
  const revs = await revisionsByEmployee(emps.map((e) => e._id));
  const by = (k: (e: any) => string) => Object.entries(emps.reduce((m: Record<string, number>, e) => ((m[k(e)] = (m[k(e)] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1]);
  const tenure = (e: any) => { const y = diffDays(e.doj, today) / 365.25; return y < 1 ? '< 1 year' : y < 3 ? '1–3 years' : y < 5 ? '3–5 years' : '5+ years'; };
  const costByDept = Object.entries(emps.reduce((m: Record<string, number>, e) => ((m[e.dept] = (m[e.dept] || 0) + ctcAt(e.ctcPaise, revs.get(String(e._id)) || [], today)), m), {}));
  // Attendance trend: last 14 working days, present+half / employed headcount that day.
  const cal = await loadCalendar(addDays(today, -30), today, s.weekendDays);
  const days: string[] = [];
  for (let d = addDays(today, -1); days.length < 14 && d > addDays(today, -40); d = addDays(d, -1)) if (isWorkingDay(cal, d)) days.unshift(d);
  const att = await Attendance.aggregate([{ $match: { date: { $in: days }, status: { $in: ['Present', 'Half-day'] } } }, { $group: { _id: '$date', n: { $sum: 1 } } }]);
  const trend = days.map((d) => ({ date: d, present: att.find((a: any) => a._id === d)?.n || 0, headcount: emps.filter((e) => e.doj <= d).length }));
  const funnel = await Candidate.aggregate([{ $group: { _id: '$stage', n: { $sum: 1 } } }]);
  const runs = await PayrollRun.find({ status: 'Locked' }).sort({ period: -1 }).limit(6).lean();
  const months = Array.from({ length: 6 }, (_, i) => shiftMonth(today.slice(0, 7), i - 5));
  const joinExit = await Promise.all(months.map(async (m) => ({ month: m, joiners: await Employee.countDocuments({ doj: { $gte: `${m}-01`, $lte: `${m}-31` } }), exits: await Employee.countDocuments({ status: 'Exited', lwd: { $gte: `${m}-01`, $lte: `${m}-31` } }) })));
  res.json({
    asOf: today,
    headcount: emps.length,
    byDept: by((e) => e.dept),
    byState: by((e) => e.state),
    byTenure: by(tenure),
    byGender: by((e) => e.gender || 'Not stated'),
    costByDept,
    attendanceTrend: trend,
    funnel: ['Applied', 'Screening', 'Interview', 'Offer', 'Hired', 'Rejected'].map((st) => ({ stage: st, count: funnel.find((f: any) => f._id === st)?.n || 0 })),
    payrollTrend: runs.reverse().map((r) => ({ period: r.period, gross: (r.totals as any)?.gross || 0, net: (r.totals as any)?.net || 0 })),
    joinExit,
    definitions: { headcount: 'Active + notice-period employees with joining date on or before today', attendanceTrend: 'Present or half-day records / employees joined by that date, last 14 working days', cost: 'Annual CTC effective today' },
  });
};
