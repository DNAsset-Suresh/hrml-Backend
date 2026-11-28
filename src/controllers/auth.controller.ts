import type { RequestHandler } from 'express';
import { type Response } from 'express';
import { loadEnv } from '../config/env.js';
import { COOKIE } from '../middleware/auth.js';
import { ctx } from '../middleware/context.js';
import { Employee, Session, User } from '../models/index.js';
import { audit } from '../services/audit.js';
import { checkPasswordPolicy, completeSetup, createInvite, hashPassword, login, revokeAllSessions, verifyPassword } from '../services/auth.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';
import { email, objectId, parse, reqStr, z } from '../validators/common.js';
import { sendUserInvitation } from '../services/email.js';

function setCookie(res: Response, token: string, expires: Date) {
  const env = loadEnv();
  res.cookie(COOKIE, token, { httpOnly: true, secure: env.isProd, sameSite: 'lax', path: '/', expires });
}

/** POST /api/v1/auth/login */
export const postLogin: RequestHandler = async (req, res) => {
  const b = parse(z.object({ email: z.string().max(254), password: z.string().max(200) }), req.body);
  const s = await login(b.email, b.password, { ip: req.ip, userAgent: req.get('user-agent') });
  setCookie(res, s.token, s.expiresAt);
  req.auth = { userId: s.user._id, role: s.user.role as any, displayName: s.user.displayName } as any;
  await audit(req, 'Signed in', 'User', s.user._id, {});
  res.json({ ok: true, csrfToken: s.csrfToken });
};

/** POST /api/v1/auth/logout */
export const postLogout: RequestHandler = async (req, res) => {
  if (req.auth) {
    await Session.deleteOne({ _id: req.auth.sessionId });
    await audit(req, 'Signed out', 'User', req.auth.userId, {});
  }
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
};

/** GET /api/v1/auth/me */
export const getMe: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const emp = c.employeeId ? await Employee.findById(c.employeeId, { code: 1, name: 1, dept: 1, designation: 1, status: 1, managerId: 1 }).lean() : null;
  const reports = c.employeeId ? await Employee.countDocuments({ managerId: c.employeeId, status: { $ne: 'Exited' } }) : 0;
  res.json({
    user: { id: String(c.userId), email: c.email, role: c.role, displayName: c.displayName, permissions: c.permissions },
    employee: emp ? { id: String(emp._id), code: emp.code, name: emp.name, dept: emp.dept, designation: emp.designation, status: emp.status } : null,
    directReports: reports,
    csrfToken: c.csrfToken,
  });
};

/** POST /api/v1/auth/password */
export const postPassword: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const b = parse(z.object({ currentPassword: z.string().max(200), newPassword: z.string().max(200) }), req.body);
  const u = await User.findById(c.userId);
  if (!u?.passwordHash || !(await verifyPassword(u.passwordHash, b.currentPassword))) throw badRequest('Current password is incorrect.');
  if (b.currentPassword === b.newPassword) throw badRequest('Choose a password different from the current one.');
  checkPasswordPolicy(b.newPassword, u.email);
  u.passwordHash = await hashPassword(b.newPassword);
  u.passwordChangedAt = new Date();
  await u.save();
  await revokeAllSessions(u._id, c.sessionId); // sign out other devices
  await audit(req, 'Password changed', 'User', u._id, {});
  res.json({ ok: true, message: 'Password changed. Other sessions were signed out.' });
};

/** POST /api/v1/auth/setup */
export const postSetup: RequestHandler = async (req, res) => {
  const b = parse(z.object({ token: z.string().max(200), password: z.string().max(200) }), req.body);
  const u = await completeSetup(b.token, b.password);
  await audit(null, 'Account setup completed', 'User', u._id, {});
  res.json({ ok: true, message: 'Your password is set. You can now sign in.' });
};

/** POST /api/v1/users */
export const postCreateUser: RequestHandler = async (req, res) => {
  const b = parse(
    z.object({
      email: email,
      displayName: reqStr(120),
      role: z.enum(['employee', 'manager', 'hr']),
      employeeId: objectId.optional(),
    }),
    req.body
  );
  const normalizedEmail = b.email.toLowerCase().trim();
  const existing = await User.findOne({ email: normalizedEmail });
  if (existing) throw conflict('An account with this email address already exists.');

  let emp = null;
  if (b.employeeId) {
    emp = await Employee.findById(b.employeeId);
    if (!emp) throw notFound('Employee');
  }

  const u = await User.create({
    email: normalizedEmail,
    displayName: b.displayName.trim(),
    role: b.role,
    employeeId: b.employeeId || null,
    status: 'invited',
    permissions: [],
  });

  const inv = await createInvite(u._id);
  const sendRes = await sendUserInvitation({
    to: u.email,
    name: u.displayName,
    setupUrl: inv.url,
    isReset: false,
  });

  await audit(req, 'User account created', 'User', u._id, { role: b.role, email: u.email });

  res.status(201).json({
    user: {
      id: String(u._id),
      email: u.email,
      role: u.role,
      displayName: u.displayName,
      status: u.status,
      permissions: u.permissions,
      employeeId: u.employeeId ? String(u.employeeId) : null,
    },
    setupUrl: inv.url,
    expiresInDays: inv.expiresInDays,
    delivery: sendRes.note || (sendRes.ok ? `Invitation emailed to ${u.email}` : 'Setup link generated. Share with user.'),
    emailStatus: sendRes.status,
  });
};

/** GET /api/v1/users/ */
export const getRoot: RequestHandler = async (req, res) => {
  const q = parse(
    z.object({
      q: z.string().optional(),
      role: z.enum(['employee', 'manager', 'hr']).optional(),
      status: z.enum(['active', 'invited', 'disabled']).optional(),
    }),
    req.query
  );

  const filter: any = {};
  if (q.role) filter.role = q.role;
  if (q.status) filter.status = q.status;
  if (q.q && q.q.trim()) {
    const escaped = q.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = [
      { displayName: { $regex: escaped, $options: 'i' } },
      { email: { $regex: escaped, $options: 'i' } },
    ];
  }

  const users = await User.find(filter, { passwordHash: 0, invite: 0 }).sort({ createdAt: -1 }).limit(1000).lean();
  res.json({
    items: users.map((u) => ({
      id: String(u._id),
      email: u.email,
      role: u.role,
      displayName: u.displayName,
      status: u.status,
      permissions: u.permissions,
      employeeId: u.employeeId ? String(u.employeeId) : null,
      lastLoginAt: u.lastLoginAt,
    })),
  });
};

/** POST /api/v1/users/:id/invite */
export const postByIdInvite: RequestHandler = async (req, res) => {
  const id = parse(objectId, req.params.id);
  const u = await User.findById(id);
  if (!u) throw notFound('User');
  if (u.status === 'disabled') throw badRequest('Enable the account before sending a new setup link.');
  const inv = await createInvite(u._id);
  const isReset = u.status === 'active';
  if (isReset) {
    // A reset: invalidate the old password and all sessions.
    u.passwordHash = null;
    u.status = 'invited';
    await u.save();
    await revokeAllSessions(u._id);
  }
  const sendRes = await sendUserInvitation({
    to: u.email,
    name: u.displayName,
    setupUrl: inv.url,
    isReset,
  });
  await audit(req, isReset ? 'Password reset initiated' : 'Setup link issued', 'User', u._id, {});
  res.json({
    setupUrl: inv.url,
    expiresInDays: inv.expiresInDays,
    delivery: sendRes.note || (sendRes.ok ? `Invitation emailed to ${u.email}` : 'Not emailed. Share this one-time link with the person through a trusted channel.'),
    emailStatus: sendRes.status,
  });
};

/** PATCH /api/v1/users/:id */
export const patchById: RequestHandler = async (req, res) => {
  const c = ctx(req);
  const id = parse(objectId, req.params.id);
  const b = parse(
    z.object({
      displayName: z.string().max(120).optional(),
      role: z.enum(['employee', 'manager', 'hr']).optional(),
      status: z.enum(['active', 'disabled']).optional(),
      permissions: z.array(z.enum(['cases'])).optional(),
    }),
    req.body
  );
  if (String(c.userId) === id && b.status === 'disabled') throw forbidden('You cannot disable your own account.');
  const u = await User.findById(id);
  if (!u) throw notFound('User');

  // Last enabled admin protection
  if ((b.status === 'disabled' || (b.role && b.role !== 'hr')) && u.role === 'hr') {
    const activeAdmins = await User.countDocuments({ role: 'hr', status: { $ne: 'disabled' }, _id: { $ne: u._id } });
    if (activeAdmins === 0) {
      throw badRequest('Cannot disable or demote the last active HR administrator account.');
    }
  }

  if (b.status === 'active' && !u.passwordHash) throw badRequest('This account has no password yet; issue a setup link instead.');
  if (b.status) u.status = b.status;
  if (b.displayName) u.displayName = b.displayName.trim();
  if (b.role) u.role = b.role;
  if (b.permissions) {
    if (u.role !== 'hr') throw badRequest('Case access can only be granted to HR accounts.');
    u.permissions = b.permissions;
  }
  await u.save();
  if (b.status === 'disabled') await revokeAllSessions(u._id);
  await audit(req, 'Account updated', 'User', u._id, b);
  res.json({ ok: true });
};
