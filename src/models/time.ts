import { Schema, model } from 'mongoose';
import { ObjectId, dateOnly, opts } from './common.js';

export const ATT_MODES = ['Office', 'WFH', 'Client site'] as const;
export const ATT_STATUS = ['Present', 'Half-day', 'Absent'] as const;
const attendanceSchema = new Schema(
  {
    employeeId: { type: ObjectId, ref: 'Employee', required: true },
    date: { ...dateOnly, required: true },
    inAt: Date,
    outAt: Date,
    inTime: String, // HH:MM IST, derived for display
    outTime: String,
    mode: { type: String, enum: ATT_MODES, default: 'Office' },
    status: { type: String, enum: ATT_STATUS, default: 'Present' },
    source: { type: String, enum: ['punch', 'correction', 'hr'], default: 'punch' },
    minutes: { type: Number, default: 0 },
  },
  opts,
);
attendanceSchema.index({ employeeId: 1, date: 1 }, { unique: true });
attendanceSchema.index({ date: 1 });
export const Attendance = model('Attendance', attendanceSchema);

const correctionSchema = new Schema(
  {
    employeeId: { type: ObjectId, ref: 'Employee', required: true },
    date: { ...dateOnly, required: true },
    inTime: { type: String, required: true },
    outTime: { type: String, required: true },
    mode: { type: String, enum: ATT_MODES, default: 'Office' },
    reason: { type: String, required: true },
    status: { type: String, enum: ['Pending', 'Approved', 'Rejected', 'Cancelled'], default: 'Pending' },
    reviewerId: { type: ObjectId, ref: 'User' },
    decidedAt: Date,
    decisionReason: String,
  },
  opts,
);
correctionSchema.index({ employeeId: 1, date: 1 }, { unique: true, partialFilterExpression: { status: 'Pending' } });
correctionSchema.index({ status: 1, createdAt: -1 });
export const AttendanceCorrection = model('AttendanceCorrection', correctionSchema);

export const LEAVE_TYPES = ['CL', 'SL', 'EL', 'LOP'] as const;
const leaveSchema = new Schema(
  {
    employeeId: { type: ObjectId, ref: 'Employee', required: true },
    type: { type: String, enum: LEAVE_TYPES, required: true },
    from: { ...dateOnly, required: true },
    to: { ...dateOnly, required: true },
    days: { type: Number, required: true, min: 0.5 },
    // Working days per entitlement (calendar) year, so a Dec-Jan request draws from both years.
    split: [{ _id: false, year: Number, days: Number }],
    halfDay: { type: Boolean, default: false },
    reason: { type: String, required: true },
    status: { type: String, enum: ['Pending', 'Approved', 'Rejected', 'Cancelled'], default: 'Pending' },
    reviewerId: { type: ObjectId, ref: 'User' },
    decidedAt: Date,
    decisionReason: String,
  },
  opts,
);
leaveSchema.index({ employeeId: 1, from: 1, to: 1 });
leaveSchema.index({ status: 1, from: 1 });
export const Leave = model('Leave', leaveSchema);

const holidaySchema = new Schema({ date: { ...dateOnly, required: true, unique: true }, name: { type: String, required: true }, optional: { type: Boolean, default: false } }, opts);
export const Holiday = model('Holiday', holidaySchema);
