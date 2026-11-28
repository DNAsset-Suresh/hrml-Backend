import type { Request } from 'express';
import type { ClientSession, Types } from 'mongoose';
import { BenefitEnrollment, BenefitPlan, Course, Employee, Enrollment, Onboarding, User } from '../models/index.js';
import { nextCode } from './sequence.js';
import { getSettings } from './settings.js';
import { audit } from './audit.js';
import { createInvite } from './auth.js';
import { badRequest, unprocessable } from '../utils/errors.js';
import { addDays, ageOn, todayIST } from '../utils/dates.js';

export const ONBOARDING_TASKS: [string, 'HR' | 'Employee' | 'Manager' | 'IT', number][] = [
  ['Offer letter signed and returned', 'HR', -3],
  ['PAN and Aadhaar copies submitted', 'Employee', 0],
  ['Bank account details updated', 'Employee', 3],
  ['UAN linked and PF nomination (Form 2) filed', 'Employee', 7],
  ['Laptop and ID card issued', 'IT', 0],
  ['Email and system access created', 'IT', 0],
  ['Buddy assigned and team introduction', 'Manager', 1],
  ['Induction session attended', 'HR', 3],
  ['Code of conduct and POSH policy acknowledged', 'Employee', 7],
  ['30-day check-in completed', 'Manager', 30],
];

export type NewEmployee = {
  name: string;
  email: string;
  phone?: string;
  gender?: string;
  dob?: string;
  doj: string;
  dept: string;
  designation: string;
  managerId?: string | null;
  role: 'hr' | 'manager' | 'employee';
  state: string;
  ctcPaise: number;
  pan?: string;
  uan?: string;
  esic?: string;
  bankAccount?: string;
  ifsc?: string;
  address?: string;
};

export async function validateEmployeeRules(d: Partial<NewEmployee>, selfId?: string) {
  const s = await getSettings();
  if (d.dept && !s.departments.includes(d.dept)) throw badRequest(`Unknown department "${d.dept}". Add it in Settings first.`);
  if (d.dob && d.doj) {
    if (d.dob >= d.doj) throw badRequest('Date of birth must be before the joining date.');
    if (ageOn(d.dob, d.doj) < (s.minJoiningAge ?? 18)) throw badRequest(`Employee must be at least ${s.minJoiningAge ?? 18} years old on the joining date.`);
  }
  if (d.managerId) {
    if (selfId && d.managerId === selfId) throw badRequest('An employee cannot report to themselves.');
    const mgr = await Employee.findById(d.managerId).lean();
    if (!mgr || mgr.status === 'Exited') throw badRequest('The selected manager is not an active employee.');
    // Walk up the chain to prevent reporting cycles.
    if (selfId) {
      let cur: any = mgr;
      for (let i = 0; cur && i < 50; i++) {
        if (String(cur._id) === selfId) throw badRequest('This manager change would create a reporting cycle.');
        cur = cur.managerId ? await Employee.findById(cur.managerId, { managerId: 1 }).lean() : null;
      }
    }
  }
}

/** Creates employee + login invitation + onboarding + automatic benefits + mandatory training. */
export async function createEmployeeRecords(req: Request | null, d: NewEmployee, session: ClientSession) {
  await validateEmployeeRules(d);
  const code = await nextCode('employee', 'EMP', 4);
  const [emp] = await Employee.create([<any>{ ...d, code, managerId: d.managerId || null, status: 'Active' }], { session });
  const [user] = await User.create([{ email: d.email, role: d.role, employeeId: emp._id, displayName: d.name, status: 'invited' }], { session });
  await Onboarding.create(
    [{ employeeId: emp._id, startedOn: todayIST(), tasks: ONBOARDING_TASKS.map(([title, owner, off]) => ({ title, owner, dueDate: addDays(d.doj, off) })) }],
    { session },
  );
  const plans = await BenefitPlan.find({ auto: true, active: true }).session(session).lean();
  if (plans.length) await BenefitEnrollment.create(plans.map((p) => ({ employeeId: emp._id, planId: p._id, since: d.doj })), { session, ordered: true });
  const courses = await Course.find({ mandatory: true, active: true }).session(session).lean();
  if (courses.length) await Enrollment.create(courses.map((c) => ({ employeeId: emp._id, courseId: c._id, status: 'Enrolled', assignedBy: req?.auth?.userId })), { session, ordered: true });
  await audit(req, 'Employee created', 'Employee', emp._id, { code, dept: d.dept }, session);
  return { emp, user };
}

export async function inviteFor(userId: Types.ObjectId) {
  return createInvite(userId);
}

export function assertNotExited(e: { status: string }) {
  if (e.status === 'Exited') throw unprocessable('This employee has exited; the record is read-only.');
}
