import type { RequestHandler } from 'express';
import { ctx } from '../middleware/context.js';
import { Candidate, Employee, Offer, Onboarding, Requisition, WorkforcePlan } from '../models/index.js';
import { isHR, isSelf, scopeFilter } from '../services/access.js';
import { audit } from '../services/audit.js';
import { createInvite } from '../services/auth.js';
import { ctcAt, revisionsByEmployee } from '../services/compensation.js';
import { createEmployeeRecords } from '../services/employees.js';
import { assertAttachable } from '../services/files.js';
import { generateOffer, OFFER_TEMPLATES } from '../services/offers.js';
import { polishOfferWithGemini } from '../services/gemini.js';
import { sendOfferLetter } from '../services/email.js';
import { createOfferLetterPdf } from '../services/importExport.js';
import { nextCode } from '../services/sequence.js';
import { getSettings } from '../services/settings.js';
import { withTxn } from '../services/txn.js';
import { todayIST } from '../utils/dates.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../utils/errors.js';
import { dateStr, email, mobilePhone, objectId, parse, reqStr, rupeesToPaise, str, z } from '../validators/common.js';
import { reqSchema } from '../validators/talent.validators.js';

// ---------------- Workforce planning ----------------
/** GET /api/v1/talent/workforce */
export const getWorkforce: RequestHandler = async (_req, res) => {
  const s = await getSettings();
  const [plans, emps, reqs] = await Promise.all([WorkforcePlan.find().lean(), Employee.find({ status: { $ne: 'Exited' } }, { dept: 1, ctcPaise: 1 }).lean(), Requisition.find({ status: { $in: ['Open', 'On hold'] } }).lean()]);
  const revs = await revisionsByEmployee(emps.map((e) => e._id));
  const t = todayIST();
  const rows = s.departments.map((dept) => {
    const p = plans.find((x) => x.dept === dept);
    const de = emps.filter((e) => e.dept === dept);
    const cost = de.reduce((sum, e) => sum + ctcAt(e.ctcPaise, revs.get(String(e._id)) || [], t), 0);
    const open = reqs.filter((r) => r.dept === dept).reduce((n, r) => n + (r.openings - r.filled), 0);
    return { dept, targetHeadcount: p?.headcount ?? null, budgetPaise: p?.budgetPaise ?? null, headcount: de.length, costPaise: cost, openPositions: open, headcountGap: p ? p.headcount - de.length - open : null, budgetGapPaise: p ? p.budgetPaise - cost : null, version: (p as any)?.version };
  });
  res.json({ rows, note: 'Current cost = sum of annual CTC effective today for active and notice-period employees.' });
};

/** PUT /api/v1/talent/workforce/:dept */
export const putWorkforceByDept: RequestHandler = async (req, res) => {
  const dept = parse(reqStr(80), req.params.dept);
  const b = parse(z.object({ headcount: z.coerce.number().int().min(0).max(100000), budget: rupeesToPaise }), req.body);
  const s = await getSettings();
  if (!s.departments.includes(dept)) throw badRequest('Unknown department.');
  const p = await WorkforcePlan.findOneAndUpdate({ dept }, { headcount: b.headcount, budgetPaise: b.budget }, { upsert: true, returnDocument: 'after' });
  await audit(req, 'Workforce plan updated', 'WorkforcePlan', p._id, { dept, headcount: b.headcount });
  res.json(p.toObject());
};

// ---------------- Requisitions ----------------
/** GET /api/v1/talent/requisitions */
export const getRequisitions: RequestHandler = async (_req, res) => {
  const reqs = await Requisition.find().sort({ createdAt: -1 }).lean();
  const counts = await Candidate.aggregate([{ $group: { _id: { r: '$requisitionId', s: '$stage' }, n: { $sum: 1 } } }]);
  res.json({ items: reqs.map((r) => ({ ...r, pipeline: Object.fromEntries(counts.filter((c: any) => String(c._id.r) === String(r._id)).map((c: any) => [c._id.s, c.n])) })) });
};

/** POST /api/v1/talent/requisitions */
export const postRequisitions: RequestHandler = async (req, res) => {
  const b = parse(reqSchema, req.body);
  const s = await getSettings();
  if (!s.departments.includes(b.dept)) throw badRequest('Unknown department.');
  const code = await nextCode('requisition', 'JOB-', 3);
  const r = await Requisition.create({ ...b, code });
  await audit(req, 'Requisition opened', 'Requisition', r._id, { code, openings: b.openings });
  res.status(201).json(r.toObject());
};

/** PATCH /api/v1/talent/requisitions/:id */
export const patchRequisitionsById: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const b = parse(z.object({ title: reqStr(120).optional(), location: str(120).optional(), band: str(60).optional(), openings: z.coerce.number().int().min(1).max(500).optional(), status: z.enum(['Open', 'On hold', 'Closed']).optional() }), req.body);
  const r = await Requisition.findById(id);
  if (!r) throw notFound('Requisition');
  if (b.openings !== undefined && b.openings < r.filled) throw badRequest(`Openings cannot be below the ${r.filled} already filled.`);
  if (r.status === 'Filled' && b.status === 'Open' && (b.openings ?? r.openings) <= r.filled) throw badRequest('All openings are filled. Increase openings to reopen.');
  Object.assign(r, Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)));
  if (r.filled >= r.openings && r.status === 'Open') r.status = 'Filled';
  await r.save();
  await audit(req, 'Requisition updated', 'Requisition', id, b);
  res.json(r.toObject());
};

// ---------------- Candidates ----------------
/** GET /api/v1/talent/candidates */
export const getCandidates: RequestHandler = async (req, res) => {
  const q = parse(z.object({ requisitionId: objectId.optional() }), req.query);
  res.json({ items: await Candidate.find(q.requisitionId ? { requisitionId: q.requisitionId } : {}).sort({ createdAt: -1 }).limit(1000).populate('requisitionId', 'code title dept').lean() });
};

/** POST /api/v1/talent/candidates */
export const postCandidates: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ requisitionId: objectId, name: reqStr(120), email, phone: mobilePhone, source: str(60).optional(), expectedCtc: rupeesToPaise.default(0), notes: str(2000).optional(), resumeFileId: objectId.optional() }), req.body);
  const r = await Requisition.findById(b.requisitionId).lean();
  if (!r || r.status !== 'Open') throw badRequest('Candidates can only be added to open requisitions.');
  const resumeFileId = await assertAttachable(b.resumeFileId, c.userId, 'resume');
  const cand = await Candidate.create({ ...b, expectedCtcPaise: b.expectedCtc, resumeFileId });
  await audit(req, 'Candidate added', 'Candidate', cand._id, { requisition: r.code });
  res.status(201).json(cand.toObject());
};

const ALLOWED_MOVES: Record<string, string[]> = { Applied: ['Screening', 'Rejected'], Screening: ['Interview', 'Rejected', 'Applied'], Interview: ['Offer', 'Rejected', 'Screening'], Offer: ['Rejected', 'Interview'], Rejected: ['Applied'], Hired: [] };

/** POST /api/v1/talent/candidates/:id/stage */
export const postCandidatesByIdStage: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const b = parse(z.object({ stage: z.enum(['Applied', 'Screening', 'Interview', 'Offer', 'Rejected']) }), req.body);
  const cand = await Candidate.findById(id).lean();
  if (!cand) throw notFound('Candidate');
  if (!ALLOWED_MOVES[cand.stage]?.includes(b.stage)) throw unprocessable(`Cannot move a candidate from ${cand.stage} to ${b.stage}. Hiring uses the Hire action.`);
  const u = await Candidate.findOneAndUpdate({ _id: id, stage: cand.stage }, { stage: b.stage }, { returnDocument: 'after' });
  if (!u) throw conflict('Candidate changed. Refresh and try again.');
  await audit(req, 'Candidate stage changed', 'Candidate', id, { from: cand.stage, to: b.stage });
  res.json(u.toObject());
};

/** PATCH /api/v1/talent/candidates/:id */
export const patchCandidatesById: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const b = parse(z.object({ rating: z.coerce.number().int().min(0).max(5).optional(), notes: str(2000).optional(), expectedCtc: rupeesToPaise.optional(), source: str(60).optional() }), req.body);
  const u = await Candidate.findByIdAndUpdate(id, { ...(b.rating !== undefined ? { rating: b.rating } : {}), ...(b.notes !== undefined ? { notes: b.notes } : {}), ...(b.expectedCtc !== undefined ? { expectedCtcPaise: b.expectedCtc } : {}), ...(b.source !== undefined ? { source: b.source } : {}) }, { returnDocument: 'after' });
  if (!u) throw notFound('Candidate');
  res.json(u.toObject());
};

/**
 * Hire: one transaction creates the employee, login invitation, onboarding,
 * automatic benefits and mandatory training, and increments the requisition's
 * filled count. Conditional updates make repeats and races fail safely.

 * POST /api/v1/talent/candidates/:id/hire
 */
export const postCandidatesByIdHire: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const b = parse(z.object({ managerId: objectId.optional(), role: z.enum(['hr', 'manager', 'employee']).default('employee'), state: reqStr(60), gender: z.enum(['', 'Female', 'Male', 'Non-binary', 'Prefer not to say']).optional(), dob: z.union([z.literal(''), dateStr]).optional() }), req.body);
  const cand = await Candidate.findById(id).lean();
  if (!cand) throw notFound('Candidate');
  if (cand.hiredEmployeeId || cand.stage === 'Hired') throw conflict('This candidate has already been hired.');
  const offer = await Offer.findOne({ candidateId: id, status: 'Accepted' }).sort({ createdAt: -1 }).lean();
  if (!offer) throw unprocessable('Record an accepted offer before hiring.');
  const existing = await Employee.findOne({ email: cand.email }).lean();
  if (existing) throw conflict(`An employee with ${cand.email} already exists (${existing.code}).`);
  const out = await withTxn(async (session) => {
    const r = await Requisition.findOneAndUpdate({ _id: cand.requisitionId, status: 'Open', $expr: { $lt: ['$filled', '$openings'] } }, { $inc: { filled: 1 } }, { returnDocument: 'after', session });
    if (!r) throw conflict('This requisition is not open or all openings are already filled.');
    if (r.filled >= r.openings) await Requisition.updateOne({ _id: r._id }, { status: 'Filled' }, { session });
    const { emp, user } = await createEmployeeRecords(
      req,
      { name: cand.name, email: cand.email, phone: cand.phone, doj: offer.joiningDate!, dept: offer.dept || r.dept, designation: offer.designation, managerId: b.managerId || (r.hiringManagerId ? String(r.hiringManagerId) : null), role: b.role, state: b.state, ctcPaise: offer.ctcPaise, gender: b.gender, dob: b.dob },
      session,
    );
    const upd = await Candidate.findOneAndUpdate({ _id: id, stage: 'Offer', hiredEmployeeId: { $exists: false } }, { stage: 'Hired', hiredEmployeeId: emp._id }, { session, returnDocument: 'after' });
    if (!upd) throw conflict('This candidate is not at the Offer stage or was already hired.');
    await audit(req, 'Candidate hired', 'Candidate', id, { employee: emp.code, requisition: r.code }, session);
    return { emp, user };
  });
  const inv = await createInvite(out.user._id);
  res.status(201).json({ employeeId: String(out.emp._id), code: out.emp.code, setupUrl: inv.url, delivery: 'Not emailed. Share the one-time setup link with the new joiner through a trusted channel.' });
};

// ---------------- Offers ----------------
/** GET /api/v1/talent/offers/templates */
export const getOffersTemplates: RequestHandler = (_req, res) => {
  res.json({ templates: Object.entries(OFFER_TEMPLATES).map(([k, v]) => ({ key: k, label: v.label })) });
};

/** GET /api/v1/talent/offers */
export const getOffers: RequestHandler = async (req, res) => {
  const q = parse(z.object({ candidateId: objectId.optional() }), req.query);
  res.json({ items: await Offer.find(q.candidateId ? { candidateId: q.candidateId } : {}).sort({ createdAt: -1 }).limit(300).populate('candidateId', 'name email stage').lean() });
};

async function factsFor(offer: any) {
  const cand = await Candidate.findById(offer.candidateId).lean();
  return { candidateName: cand!.name, designation: offer.designation, dept: offer.dept, location: offer.location || '', joiningDate: offer.joiningDate, ctcPaise: offer.ctcPaise, template: offer.template };
}

/** POST /api/v1/talent/offers */
export const postOffers: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ candidateId: objectId, template: z.enum(Object.keys(OFFER_TEMPLATES) as [string, ...string[]]), designation: reqStr(120), location: str(120).optional(), joiningDate: dateStr, ctc: rupeesToPaise }), req.body);
  const cand = await Candidate.findById(b.candidateId).populate('requisitionId', 'dept').lean();
  if (!cand) throw notFound('Candidate');
  if (cand.stage !== 'Offer') throw unprocessable('Move the candidate to the Offer stage before drafting a letter.');
  if (b.joiningDate < todayIST()) throw badRequest('Joining date cannot be in the past.');
  if (await Offer.exists({ candidateId: b.candidateId, status: { $in: ['Draft', 'Sent', 'Accepted'] } })) throw conflict('This candidate already has an active offer. Withdraw it first.');
  const dept = (cand.requisitionId as any)?.dept || '';
  const draft = { candidateId: b.candidateId, template: b.template, designation: b.designation, dept, location: b.location || '', joiningDate: b.joiningDate, ctcPaise: b.ctc };
  const body = await generateOffer({ ...draft, candidateName: cand.name });
  const o = await Offer.create({ ...draft, status: 'Draft', versions: [{ n: 1, body, source: 'template', byUserId: c.userId }] });
  await audit(req, 'Offer drafted', 'Offer', o._id, { template: b.template });
  res.status(201).json(o.toObject());
};

/** POST /api/v1/talent/offers/:id/versions */
export const postOffersByIdVersions: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const id = parse(objectId, req.params.id);
  const b = parse(z.object({ body: z.string().min(50).max(20000), expectedVersion: z.number().int() }), req.body);
  const o = await Offer.findById(id);
  if (!o) throw notFound('Offer');
  if (o.status !== 'Draft') throw unprocessable('Only draft offers can be edited.');
  if (o.versions.length !== b.expectedVersion) throw conflict('A newer version exists. Reload before saving.');
  o.versions.push({ n: o.versions.length + 1, body: b.body, source: 'edit', byUserId: c.userId } as any);
  await o.save();
  res.json(o.toObject());
};

/** POST /api/v1/talent/offers/:id/polish */
export const postOffersByIdPolish: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const o = await Offer.findById(id);
  if (!o) throw notFound('Offer');
  if (o.status !== 'Draft') throw unprocessable('Only draft offers can be polished.');
  const latest = o.versions[o.versions.length - 1];
  if (!latest?.body) throw badRequest('Offer has no draft body to polish.');
  const facts = await factsFor(o);
  const result = await polishOfferWithGemini(latest.body, facts); // throws on error, leaves draft intact
  res.json({
    proposal: result.polishedText,
    original: latest.body,
    protectedFacts: result.protectedFacts,
    model: result.modelUsed,
    expectedVersion: o.versions.length,
  });
};

/** POST /api/v1/talent/offers/:id/send-email */
export const postOffersByIdSendEmail: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const o = await Offer.findById(id).populate('candidateId', 'name email');
  if (!o) throw notFound('Offer');
  if (o.status !== 'Draft' && o.status !== 'Sent') {
    throw unprocessable('Only Draft or Sent offers can be emailed.');
  }
  const cand = o.candidateId as any;
  if (!cand?.email) throw badRequest('Candidate has no email address on file.');
  const latest = o.versions[o.versions.length - 1];
  if (!latest?.body) throw badRequest('Offer letter has no content.');

  const pdfBuffer = await createOfferLetterPdf(latest.body, cand.name, o.designation);
  const mailResult = await sendOfferLetter({
    to: cand.email,
    candidateName: cand.name,
    designation: o.designation,
    letterText: latest.body,
    pdfBuffer,
  });

  if (!mailResult.ok) {
    throw badRequest(`Email delivery failed: ${mailResult.error || mailResult.note || 'SMTP not configured'}`);
  }

  if (o.status === 'Draft') {
    o.status = 'Sent';
    o.sentAt = new Date();
    await o.save();
  }
  await audit(req, 'Offer emailed to candidate', 'Offer', id, { to: cand.email, messageId: mailResult.messageId });
  res.json({ ok: true, status: o.status, message: `Offer letter with PDF attachment sent to ${cand.email}.` });
};

/** GET /api/v1/talent/offers/:id/pdf */
export const getOffersByIdPdf: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const o = await Offer.findById(id).populate('candidateId', 'name');
  if (!o) throw notFound('Offer');
  const candName = (o.candidateId as any)?.name || 'Candidate';
  const latest = o.versions[o.versions.length - 1];
  if (!latest?.body) throw badRequest('Offer letter has no content.');

  const pdfBuffer = await createOfferLetterPdf(latest.body, candName, o.designation);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="Offer-Letter-${candName.replace(/\W+/g, '-')}.pdf"`);
  res.send(pdfBuffer);
};

const OFFER_MOVES: Record<string, string[]> = { Draft: ['Sent', 'Withdrawn'], Sent: ['Accepted', 'Declined', 'Withdrawn'] };

/** POST /api/v1/talent/offers/:id/status */
export const postOffersByIdStatus: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const b = parse(z.object({ status: z.enum(['Sent', 'Accepted', 'Declined', 'Withdrawn']) }), req.body);
  const o = await Offer.findById(id).lean();
  if (!o) throw notFound('Offer');
  if (!OFFER_MOVES[o.status]?.includes(b.status)) throw unprocessable(`Cannot change an offer from ${o.status} to ${b.status}.`);
  const u = await Offer.findOneAndUpdate({ _id: id, status: o.status }, { status: b.status, ...(b.status === 'Sent' ? { sentAt: new Date() } : { respondedAt: new Date() }) }, { returnDocument: 'after' });
  if (!u) throw conflict('Offer changed. Refresh and try again.');
  if (b.status === 'Declined') await Candidate.updateOne({ _id: o.candidateId, stage: 'Offer' }, { stage: 'Rejected' });
  await audit(req, `Offer marked ${b.status}`, 'Offer', id, {});
  res.json({ ...u.toObject(), note: b.status === 'Sent' ? 'Marked as sent. DNAsset HRMS did not email the letter; send the downloaded copy yourself.' : undefined });
};

// ---------------- Onboarding ----------------
/** GET /api/v1/talent/onboarding */
export const getOnboarding: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const f = await scopeFilter(c);
  const items = await Onboarding.find(f).sort({ createdAt: -1 }).limit(500).populate('employeeId', 'code name dept doj managerId status').lean();
  res.json({ items: items.map((o) => ({ ...o, progress: { done: o.tasks.filter((t) => t.doneAt).length, total: o.tasks.length } })) });
};

async function canUpdateTask(c: any, ob: any, owner: string) {
  if (isHR(c)) return true;
  if (owner === 'Employee') return isSelf(c, ob.employeeId);
  if (owner === 'Manager') {
    const e = await Employee.findById(ob.employeeId, { managerId: 1 }).lean();
    return c.role === 'manager' && !!e && String(e.managerId) === String(c.employeeId);
  }
  return false; // HR / IT / Finance tasks are administered by HR
}

/** POST /api/v1/talent/onboarding/:id/tasks/:taskId */
export const postOnboardingByIdTasksByTaskId: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const id = parse(objectId, req.params.id);
  const taskId = parse(objectId, req.params.taskId);
  const b = parse(z.object({ done: z.boolean() }), req.body);
  const ob = await Onboarding.findById(id);
  if (!ob) throw notFound('Onboarding');
  const t = ob.tasks.id(taskId);
  if (!t) throw notFound('Task');
  if (!(await canUpdateTask(c, ob, t.owner))) throw forbidden(`Only ${t.owner === 'Employee' ? 'the employee' : t.owner === 'Manager' ? 'the reporting manager' : 'HR'} or HR can update this task.`);
  t.doneAt = b.done ? new Date() : (undefined as any);
  t.doneBy = b.done ? c.userId : (undefined as any);
  await ob.save();
  await audit(req, b.done ? 'Onboarding task completed' : 'Onboarding task reopened', 'Onboarding', id, { task: t.title });
  res.json(ob.toObject());
};

/** POST /api/v1/talent/onboarding/:id/tasks */
export const postOnboardingByIdTasks: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const b = parse(z.object({ title: reqStr(200), owner: z.enum(['HR', 'Employee', 'Manager', 'IT', 'Finance']), dueDate: dateStr.optional() }), req.body);
  const ob = await Onboarding.findById(id);
  if (!ob) throw notFound('Onboarding');
  ob.tasks.push(b as any);
  await ob.save();
  await audit(req, 'Onboarding task added', 'Onboarding', id, { task: b.title });
  res.json(ob.toObject());
};

/** PATCH /api/v1/talent/onboarding/:id/tasks/:taskId */
export const patchOnboardingByIdTasksByTaskId: RequestHandler = async (req, res) => {
  const ob = await Onboarding.findById(parse(objectId, req.params.id));
  if (!ob) throw notFound('Onboarding');
  const t = ob.tasks.id(parse(objectId, req.params.taskId));
  if (!t) throw notFound('Task');
  const b = parse(z.object({ dueDate: dateStr.optional(), owner: z.enum(['HR', 'Employee', 'Manager', 'IT', 'Finance']).optional(), remove: z.boolean().optional() }), req.body);
  if (b.remove) t.deleteOne();
  else Object.assign(t, Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)));
  await ob.save();
  res.json(ob.toObject());
};
