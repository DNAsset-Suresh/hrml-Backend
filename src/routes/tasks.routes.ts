import { Router } from 'express';
import * as controller from '../controllers/tasks.controller.js';
import { requireAuth, requirePermission, requireRole } from '../middleware/auth.js';

export const tasksRouter = Router();
tasksRouter.use(requireAuth);
tasksRouter.get('/', requirePermission('tasks', 'view'), controller.getTasks);
tasksRouter.get('/:id', requirePermission('tasks', 'view'), controller.getTaskById);
tasksRouter.post('/', requireRole('hr', 'manager'), requirePermission('tasks', 'create'), controller.postTask);
tasksRouter.patch('/:id/status', requirePermission('tasks', 'edit'), controller.patchTaskStatus);
