import { Schema, model } from 'mongoose';
import { ObjectId, opts } from './common.js';

const settingsSchema = new Schema(
  {
    _id: { type: String, default: 'company' },
    company: { type: String, default: 'DNAsset' },
    tagline: { type: String, default: 'The Signature in Real Estate' },
    address: { type: String, default: '' },
    logoFileId: { type: ObjectId, ref: 'StoredFile' },
    departments: { type: [String], default: ['Engineering', 'Sales', 'Human Resources', 'Finance', 'Administration'] },
    workStates: { type: [String], default: ['Karnataka', 'Maharashtra', 'Tamil Nadu', 'West Bengal', 'Telangana', 'Gujarat', 'Delhi', 'Haryana', 'Uttar Pradesh'] },
    weekendDays: { type: [Number], default: [0, 6] },
    noticeDays: { type: Number, default: 60, min: 0 },
    minJoiningAge: { type: Number, default: 18 },
    leave: {
      CL: { type: Number, default: 12 },
      SL: { type: Number, default: 12 },
      EL: { type: Number, default: 18 },
    },
    payroll: {
      basicPct: { type: Number, default: 40 },
      hraPctOfBasic: { type: Number, default: 50 },
    },
    expensePolicy: {
      maxAgeDays: { type: Number, default: 90 },
      limitsPaise: { type: Schema.Types.Mixed, default: { Travel: 1000000, Meals: 300000, Internet: 150000, Accommodation: 800000, 'Client entertainment': 500000, Other: 500000 } },
    },
    appraisalCycle: { type: String, default: 'FY 2026-27' },
    appraisalCycles: { type: [String], default: ['FY 2026-27'] },
  },
  { timestamps: true, versionKey: 'version' },
);
export const Settings = model('Settings', settingsSchema);

const auditSchema = new Schema({
  at: { type: Date, default: Date.now },
  actorUserId: { type: ObjectId, ref: 'User' },
  actorLabel: String,
  action: { type: String, required: true },
  entity: String,
  entityId: String,
  detail: Schema.Types.Mixed,
  requestId: String,
});
auditSchema.index({ at: -1 });
auditSchema.index({ entity: 1, entityId: 1, at: -1 });
auditSchema.index({ action: 1, at: -1 });
export const AuditEvent = model('AuditEvent', auditSchema);

const fileSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    ownerEmployeeId: { type: ObjectId, ref: 'Employee' },
    uploadedBy: { type: ObjectId, ref: 'User', required: true },
    purpose: { type: String, enum: ['receipt', 'resume', 'document', 'case', 'logo'], required: true },
    filename: { type: String, required: true },
    contentType: { type: String, required: true },
    size: { type: Number, required: true },
    status: { type: String, enum: ['pending', 'uploaded'], default: 'pending' },
  },
  opts,
);
export const StoredFile = model('StoredFile', fileSchema);
