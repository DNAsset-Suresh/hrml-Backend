import { Candidate, Interview } from '../models/index.js';

export const COOLING_MONTHS = 3;

export function addMonths(date: Date, months: number): Date {
  const d = new Date(date);
  const day = d.getDate();
  d.setMonth(d.getMonth() + months);
  if (d.getDate() < day) d.setDate(0);
  return d;
}

export function formatCoolingDate(d: Date): string {
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}

/**
 * Checks if a candidate has an active 3-month cooling period by email or phone.
 */
export async function findActiveCoolingCandidate(opts: { email?: string; phone?: string }) {
  const now = new Date();
  const or: any[] = [];
  if (opts.email) or.push({ email: opts.email.trim().toLowerCase() });
  const digits = String(opts.phone || '').replace(/\D/g, '');
  if (digits.length >= 10) or.push({ phone: new RegExp(`${digits.slice(-10)}$`) });
  if (!or.length) return null;
  return Candidate.findOne({
    $or: or,
    coolingPeriodUntil: { $gt: now },
  })
    .select('name email stage rejectedAt coolingPeriodUntil coolingReason')
    .sort({ coolingPeriodUntil: -1 })
    .lean();
}

/**
 * Returns cooling-period update fields if candidate attended an interview before rejection.
 */
export async function computeCoolingFieldsOnReject(candidateId: string, prevStage: string, attendedOverride?: boolean) {
  let attended = Boolean(attendedOverride);
  if (!attended) {
    if (prevStage === 'Interview' || prevStage === 'Offer') {
      attended = true;
    } else {
      const completedIv = await Interview.exists({ candidateId, status: 'Completed' });
      attended = Boolean(completedIv);
    }
  }
  const now = new Date();
  if (!attended) {
    return { rejectedAt: now };
  }
  return {
    rejectedAt: now,
    coolingPeriodUntil: addMonths(now, COOLING_MONTHS),
    coolingReason: 'Rejected after attending interview (3-month cooling period)',
  };
}
