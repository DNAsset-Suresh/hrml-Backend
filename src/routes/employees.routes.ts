import { Router } from 'express';
import * as controller from '../controllers/employees.controller.js';
import { requireAuth, requireEmployee, requireRole } from '../middleware/auth.js';

export const employeesRouter = Router();
employeesRouter.use(requireAuth);
employeesRouter.get('/', controller.getRoot);
employeesRouter.get('/options', controller.getOptions);
employeesRouter.get('/me', requireEmployee, controller.getMe);
employeesRouter.patch('/me/profile', requireEmployee, controller.patchMeProfile);
employeesRouter.put('/me/bank', requireEmployee, controller.putMeBank);
employeesRouter.get('/:id', controller.getById);
employeesRouter.post('/:id/reveal', controller.postByIdReveal);
employeesRouter.post('/', requireRole('hr'), controller.postRoot);
employeesRouter.patch('/:id', requireRole('hr'), controller.patchById);
employeesRouter.delete('/:id', requireRole('hr'), controller.deleteById);
