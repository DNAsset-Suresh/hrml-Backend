import { Schema, model } from 'mongoose';
import { ObjectId, dateOnly, opts } from './common.js';

const reqSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    title: { type: String, required: true },
    dept: { type: String, required: true },
    location: { type: String, default: '' },
    band: { type: String, default: '' },
    openings: { type: Number, required: true, min: 1 },
    filled: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: ['Open', 'On hold', 'Filled', 'Closed'], default: 'Open' },
    hiringManagerId: { type: ObjectId, ref: 'Employee' },
  },
  opts,
);
export const Requisition = model('Requisition', reqSchema);

export const STAGES = ['Applied', 'Screening', 'Interview', 'Offer', 'Hired', 'Rejected'] as const;
const candSchema = new Schema(
  {
    requisitionId: { type: ObjectId, ref: 'Requisition', required: true },
    name: { type: String, required: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, default: '' },
    source: { type: String, default: '' },
    expectedCtcPaise: { type: Number, default: 0, min: 0 },
    rating: { type: Number, min: 0, max: 5, default: 0 },
    notes: { type: String, default: '' },
    stage: { type: String, enum: STAGES, default: 'Applied' },
    resumeFileId: { type: ObjectId, ref: 'StoredFile' },
    hiredEmployeeId: { type: ObjectId, ref: 'Employee' },
  },
  opts,
);
candSchema.index({ requisitionId: 1, email: 1 }, { unique: true });
candSchema.index({ hiredEmployeeId: 1 }, { unique: true, partialFilterExpression: { hiredEmployeeId: { $type: 'objectId' } } });
export const Candidate = model('Candidate', candSchema);

const offerSchema = new Schema(
  {
    candidateId: { type: ObjectId, ref: 'Candidate', required: true },
    template: { type: String, required: true },
    designation: { type: String, required: true },
    dept: String,
    location: String,
    joiningDate: { ...dateOnly, required: true },
    ctcPaise: { type: Number, required: true, min: 0 },
    status: { type: String, enum: ['Draft', 'Sent', 'Accepted', 'Declined', 'Withdrawn'], default: 'Draft' },
    versions: [
      {
        n: Number,
        body: String,
        source: { type: String, enum: ['template', 'edit', 'ai'] },
        createdAt: { type: Date, default: Date.now },
        byUserId: { type: ObjectId, ref: 'User' },
      },
    ],
    sentAt: Date,
    respondedAt: Date,
  },
  opts,
);
offerSchema.index({ candidateId: 1, createdAt: -1 });
export const Offer = model('Offer', offerSchema);

const obSchema = new Schema(
  {
    employeeId: { type: ObjectId, ref: 'Employee', required: true, unique: true },
    startedOn: dateOnly,
    tasks: [
      {
        title: { type: String, required: true },
        description: { type: String, default: '' },
        remarks: { type: String, default: '' },
        owner: { type: String, enum: ['HR', 'Employee', 'Manager', 'IT', 'Finance'], required: true },
        dueDate: dateOnly,
        doneAt: Date,
        doneBy: { type: ObjectId, ref: 'User' },
        doneByName: { type: String, default: '' },
        requiresDocument: { type: Boolean, default: false },
        submittedDocument: {
          filename: { type: String, default: '' },
          contentType: { type: String, default: '' },
          size: { type: Number, default: 0 },
          dataBase64: { type: String, default: '' },
          submittedAt: Date,
          submittedBy: { type: ObjectId, ref: 'User' },
          verifiedAt: Date,
          verifiedBy: { type: ObjectId, ref: 'User' },
          verifiedByName: { type: String, default: '' },
        },
        history: [
          {
            action: { type: String, enum: ['completed', 'reopened', 'document_submitted', 'document_verified'], required: true },
            at: { type: Date, default: Date.now },
            byUserId: { type: ObjectId, ref: 'User' },
            byName: { type: String, default: '' },
            reason: { type: String, default: '' },
            originalDoneAt: Date,
            originalDoneByName: { type: String, default: '' },
          },
        ],
      },
    ],
  },
  opts,
);
export const Onboarding = model('Onboarding', obSchema);

const goalSchema = new Schema(
  {
    employeeId: { type: ObjectId, ref: 'Employee', required: true },
    cycle: { type: String, required: true },
    title: { type: String, required: true },
    measure: { type: String, default: '' },
    weight: { type: Number, required: true, min: 1, max: 100 },
    progress: { type: Number, default: 0, min: 0, max: 100 },
    evidence: { type: String, default: '' },
    selfRating: { type: Number, min: 0, max: 5, default: 0 },
    selfNote: { type: String, default: '' },
    mgrRating: { type: Number, min: 0, max: 5, default: 0 },
    mgrNote: { type: String, default: '' },
  },
  opts,
);
goalSchema.index({ employeeId: 1, cycle: 1 });
export const Goal = model('Goal', goalSchema);
const appraisalSchema = new Schema(
  {
    employeeId: { type: ObjectId, ref: 'Employee', required: true },
    cycle: { type: String, required: true },
    status: { type: String, enum: ['Draft', 'Goals submitted', 'Self-assessed', 'Reviewed'], default: 'Draft' },
    overallRating: Number,
    managerComment: String,
    reviewedBy: { type: ObjectId, ref: 'User' },
  },
  opts,
);
appraisalSchema.index({ employeeId: 1, cycle: 1 }, { unique: true });
export const Appraisal = model('Appraisal', appraisalSchema);

const courseSchema = new Schema(
  { title: { type: String, required: true, unique: true }, category: String, mode: { type: String, enum: ['E-learning', 'Instructor-led', 'Workshop', 'Blended'], default: 'E-learning' }, hours: { type: Number, min: 0, default: 1 }, mandatory: { type: Boolean, default: false }, active: { type: Boolean, default: true } },
  opts,
);
export const Course = model('Course', courseSchema);
const enrollSchema = new Schema(
  { employeeId: { type: ObjectId, ref: 'Employee', required: true }, courseId: { type: ObjectId, ref: 'Course', required: true }, status: { type: String, enum: ['Enrolled', 'Completed'], default: 'Enrolled' }, assignedBy: { type: ObjectId, ref: 'User' }, completedOn: dateOnly },
  opts,
);
enrollSchema.index({ employeeId: 1, courseId: 1 }, { unique: true });
export const Enrollment = model('Enrollment', enrollSchema);
