import { Router } from 'express';
import * as controller from '../controllers/tasks.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

export const tasksRouter = Router();
tasksRouter.use(requireAuth);
tasksRouter.get('/', controller.getTasks);
tasksRouter.get('/:id', controller.getTaskById);
tasksRouter.post('/', requireRole('hr', 'manager'), controller.postTask);
tasksRouter.patch('/:id/status', controller.patchTaskStatus);
