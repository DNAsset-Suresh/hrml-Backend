import { Router } from 'express';
import * as controller from '../controllers/admin.controller.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

export const adminRouter = Router();
adminRouter.use(requireAuth);
adminRouter.get('/settings', controller.getSettings2);
adminRouter.put('/settings', requireRole('hr'), controller.putSettings);
adminRouter.get('/environment', requireRole('hr'), controller.getEnvironment);
adminRouter.get('/audit', requireRole('hr'), controller.getAudit);
adminRouter.get('/export/employees', requireRole('hr'), controller.getExportEmployees);
adminRouter.get('/export/:module', requireRole('hr'), controller.getExportModule);
adminRouter.post('/import/employees', requireRole('hr'), controller.postImportEmployees);
adminRouter.post('/import/extract', requireRole('hr'), controller.postImportExtract);
adminRouter.post('/import/preview', requireRole('hr'), controller.postImportPreview);
adminRouter.post('/import/confirm', requireRole('hr'), controller.postImportConfirm);
adminRouter.get('/policies', controller.getPolicies);
adminRouter.post('/policies', requireRole('hr'), controller.postPolicy);
adminRouter.post('/policies/:id/acknowledge', controller.postPolicyAcknowledge);
