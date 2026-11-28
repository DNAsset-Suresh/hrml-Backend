import { dateStr, reqStr, timeStr, z } from '../validators/common.js';

/** Request schemas for time endpoints. */
// ---------------- Corrections ----------------
export const corrSchema = z.object({ date: dateStr, inTime: timeStr, outTime: timeStr, mode: z.enum(['Office', 'WFH', 'Client site']), reason: reqStr(500) });

export const leaveSchema = z.object({ type: z.enum(['CL', 'SL', 'EL', 'LOP']), from: dateStr, to: dateStr, halfDay: z.boolean().optional(), reason: reqStr(500) });
