import { Router } from 'express';
import * as controller from '../controllers/dashboard.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

export const dashboardRouter = Router();
dashboardRouter.use(requireAuth);
dashboardRouter.get('/dashboard', controller.getDashboard);
dashboardRouter.get('/analytics', requireRole('hr'), controller.getAnalytics);
dashboardRouter.get('/team/summary', requireRole('hr', 'manager'), controller.getTeamSummary);
