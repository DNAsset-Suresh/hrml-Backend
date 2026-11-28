import { Schema, model } from 'mongoose';
import { ObjectId, dateOnly, opts } from './common.js';

export const CASE_TYPES = ['HR query', 'Payroll query', 'IT', 'Facilities', 'Grievance', 'POSH complaint'] as const;
const caseSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    requesterId: { type: ObjectId, ref: 'Employee', required: true },
    type: { type: String, enum: CASE_TYPES, required: true },
    subject: { type: String, required: true },
    details: { type: String, required: true },
    confidential: { type: Boolean, default: false },
    status: { type: String, enum: ['Open', 'In progress', 'Resolved', 'Closed'], default: 'Open' },
    notes: [{ byUserId: { type: ObjectId, ref: 'User' }, byName: String, text: String, private: Boolean, at: { type: Date, default: Date.now } }],
    attachmentFileIds: [{ type: ObjectId, ref: 'StoredFile' }],
    resolvedAt: Date,
  },
  opts,
);
caseSchema.index({ requesterId: 1, createdAt: -1 });
export const Case = model('Case', caseSchema);

export const ASSET_STATUS = ['In stock', 'Assigned', 'Under repair', 'Retired'] as const;
const assetSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    type: { type: String, required: true },
    model: { type: String, required: true },
    serial: { type: String, required: true, trim: true },
    purchaseDate: dateOnly,
    valuePaise: { type: Number, min: 0, default: 0 },
    status: { type: String, enum: ASSET_STATUS, default: 'In stock' },
    assignedTo: { type: ObjectId, ref: 'Employee', default: null },
    assignedOn: dateOnly,
    history: [{ action: String, employeeId: { type: ObjectId, ref: 'Employee' }, condition: String, note: String, on: dateOnly, byUserId: { type: ObjectId, ref: 'User' }, at: { type: Date, default: Date.now } }],
  },
  opts,
);
assetSchema.index({ serial: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });
assetSchema.index({ assignedTo: 1 });
export const Asset = model('Asset', assetSchema);

const exitSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    employeeId: { type: ObjectId, ref: 'Employee', required: true },
    type: { type: String, enum: ['Resignation', 'Termination', 'Retirement', 'Contract end', 'Other'], required: true },
    reason: { type: String, required: true },
    initiatedBy: { type: String, enum: ['Employee', 'HR'], required: true },
    submittedOn: { ...dateOnly, required: true },
    proposedLwd: dateOnly,
    lwd: dateOnly,
    noticeDays: Number,
    noticeWaived: { type: Boolean, default: false },
    status: { type: String, enum: ['Submitted', 'Approved', 'Rejected', 'Withdrawn', 'Settled'], default: 'Submitted' },
    reviewerId: { type: ObjectId, ref: 'User' },
    decidedAt: Date,
    decisionReason: String,
    tasks: [{ key: String, title: String, owner: String, doneAt: Date, doneBy: { type: ObjectId, ref: 'User' }, note: String }],
    exitInterview: { done: Boolean, summary: String, at: Date },
    settlement: Schema.Types.Mixed, // immutable snapshot, set once on settle
    settledAt: Date,
    settledBy: { type: ObjectId, ref: 'User' },
  },
  opts,
);
exitSchema.index({ employeeId: 1 }, { unique: true, partialFilterExpression: { status: { $in: ['Submitted', 'Approved'] } } });
export const Exit = model('Exit', exitSchema);
