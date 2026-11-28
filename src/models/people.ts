import { Schema, model } from 'mongoose';
import { ObjectId, ROLES, dateOnly, opts } from './common.js';

export const EMP_STATUS = ['Active', 'Notice', 'Exited'] as const;
const employeeSchema = new Schema(
  {
    code: { type: String, required: true }, // EMP0001, allocated atomically, never reused
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, default: '' },
    gender: { type: String, enum: ['', 'Female', 'Male', 'Non-binary', 'Prefer not to say'], default: '' },
    dob: { ...dateOnly, default: '' },
    doj: { ...dateOnly, required: true },
    dept: { type: String, required: true },
    designation: { type: String, required: true },
    managerId: { type: ObjectId, ref: 'Employee', default: null },
    role: { type: String, enum: ROLES, default: 'employee' },
    state: { type: String, default: 'Karnataka' },
    ctcPaise: { type: Number, required: true, min: 0 },
    pan: { type: String },
    uan: { type: String },
    esic: { type: String },
    bankAccount: { type: String },
    ifsc: { type: String },
    address: { type: String, default: '' },
    status: { type: String, enum: EMP_STATUS, default: 'Active' },
    lwd: { ...dateOnly, default: '' },
    exitedAt: Date,
    // Bumped inside leave transactions so concurrent reservations conflict.
    leaveLock: { type: Number, default: 0 },
  },
  opts,
);
employeeSchema.index({ code: 1 }, { unique: true });
employeeSchema.index({ email: 1 }, { unique: true });
employeeSchema.index({ pan: 1 }, { unique: true, partialFilterExpression: { pan: { $type: 'string', $gt: '' } } });
employeeSchema.index({ uan: 1 }, { unique: true, partialFilterExpression: { uan: { $type: 'string', $gt: '' } } });
employeeSchema.index({ managerId: 1, status: 1 });
employeeSchema.index({ dept: 1, status: 1 });
employeeSchema.index({ name: 'text', email: 'text', code: 'text', designation: 'text' });
export const Employee = model('Employee', employeeSchema);

const planSchema = new Schema({ dept: { type: String, required: true, unique: true }, headcount: { type: Number, min: 0, required: true }, budgetPaise: { type: Number, min: 0, required: true } }, opts);
export const WorkforcePlan = model('WorkforcePlan', planSchema);

const revisionSchema = new Schema(
  {
    employeeId: { type: ObjectId, ref: 'Employee', required: true },
    previousCtcPaise: { type: Number, required: true },
    ctcPaise: { type: Number, required: true, min: 0 },
    effectiveFrom: { ...dateOnly, required: true },
    reason: { type: String, required: true },
    byUserId: { type: ObjectId, ref: 'User' },
  },
  opts,
);
revisionSchema.index({ employeeId: 1, effectiveFrom: 1 }, { unique: true });
export const SalaryRevision = model('SalaryRevision', revisionSchema);

const benefitSchema = new Schema(
  { name: { type: String, required: true, unique: true }, kind: { type: String, default: 'Insurance' }, description: String, employerCostPaise: { type: Number, default: 0, min: 0 }, auto: { type: Boolean, default: false }, active: { type: Boolean, default: true } },
  opts,
);
export const BenefitPlan = model('BenefitPlan', benefitSchema);
const benEnrollSchema = new Schema({ employeeId: { type: ObjectId, ref: 'Employee', required: true }, planId: { type: ObjectId, ref: 'BenefitPlan', required: true }, since: dateOnly, status: { type: String, enum: ['Enrolled', 'Ended'], default: 'Enrolled' } }, opts);
benEnrollSchema.index({ employeeId: 1, planId: 1 }, { unique: true });
export const BenefitEnrollment = model('BenefitEnrollment', benEnrollSchema);
