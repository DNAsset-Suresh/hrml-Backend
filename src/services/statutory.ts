import { StatutoryRuleSet } from '../models/index.js';
import { ceilRupee, roundRupee } from '../utils/money.js';
import { diffDays } from '../utils/dates.js';

/**
 * Statutory rule configuration. All values are stored in an effective-dated
 * StatutoryRuleSet document and can be changed by HR. The defaults below are the
 * prototype's illustrative values. They are NOT verified as current law and are
 * seeded with verified=false; HR must check them against EPFO, ESIC, state PT
 * notifications and the Income-tax Act before relying on them.
 */
export type PtSlab = { fromPaise: number; amountPaise: number; febAmountPaise?: number };
export type Rules = {
  pf: { employeeRate: number; employerRate: number; epsRate: number; wageCeilingPaise: number; epsMaxPaise: number };
  esi: { employeeRate: number; employerRate: number; wageCeilingPaise: number };
  pt: Record<string, PtSlab[]>;
  tds: { standardDeductionPaise: number; slabs: { uptoPaise: number | null; rate: number }[]; rebateIncomeLimitPaise: number; cessRate: number };
  gratuity: { minServiceDays: number; daysWagesPerYear: number; divisor: number; capPaise: number };
  filing: { pfDay: number; esiDay: number; tdsDay: number; tdsMarchDue: string };
};

const r = (rupees: number) => rupees * 100;
export const DEFAULT_RULES: Rules = {
  pf: { employeeRate: 0.12, employerRate: 0.12, epsRate: 0.0833, wageCeilingPaise: r(15000), epsMaxPaise: r(1250) },
  esi: { employeeRate: 0.0075, employerRate: 0.0325, wageCeilingPaise: r(21000) },
  pt: {
    Karnataka: [{ fromPaise: r(25000), amountPaise: r(200) }],
    Maharashtra: [
      { fromPaise: r(7500) + 1, amountPaise: r(175) },
      { fromPaise: r(10000) + 1, amountPaise: r(200), febAmountPaise: r(300) },
    ],
    'Tamil Nadu': [{ fromPaise: r(12500) + 1, amountPaise: r(208) }],
    'West Bengal': [
      { fromPaise: r(10000) + 1, amountPaise: r(110) },
      { fromPaise: r(15000) + 1, amountPaise: r(130) },
      { fromPaise: r(25000) + 1, amountPaise: r(150) },
      { fromPaise: r(40000) + 1, amountPaise: r(200) },
    ],
    Telangana: [
      { fromPaise: r(15000) + 1, amountPaise: r(150) },
      { fromPaise: r(20000) + 1, amountPaise: r(200) },
    ],
    Gujarat: [{ fromPaise: r(12000), amountPaise: r(200) }],
  },
  tds: {
    standardDeductionPaise: r(75000),
    slabs: [
      { uptoPaise: r(400000), rate: 0 },
      { uptoPaise: r(800000), rate: 0.05 },
      { uptoPaise: r(1200000), rate: 0.1 },
      { uptoPaise: r(1600000), rate: 0.15 },
      { uptoPaise: r(2000000), rate: 0.2 },
      { uptoPaise: r(2400000), rate: 0.25 },
      { uptoPaise: null, rate: 0.3 },
    ],
    rebateIncomeLimitPaise: r(1200000),
    cessRate: 0.04,
  },
  gratuity: { minServiceDays: 4 * 365 + 240, daysWagesPerYear: 15, divisor: 26, capPaise: r(2000000) },
  filing: { pfDay: 15, esiDay: 15, tdsDay: 7, tdsMarchDue: '04-30' },
};
export const DEFAULT_RULES_SOURCE =
  'Prototype starting values (DNAsset HRMS.html). Not verified against EPFO/ESIC/state PT notifications/Income-tax Act. HR must verify and record the official source before production use.';

export async function rulesFor(date: string) {
  const rs = await StatutoryRuleSet.findOne({ effectiveFrom: { $lte: date } }).sort({ effectiveFrom: -1 }).lean();
  if (rs) return { id: rs._id, effectiveFrom: rs.effectiveFrom, verified: rs.verified, source: rs.source, rules: rs.rules as Rules };
  return { id: null, effectiveFrom: '1900-01-01', verified: false, source: DEFAULT_RULES_SOURCE, rules: DEFAULT_RULES };
}

export function professionalTax(rules: Rules, state: string, monthlyGrossPaise: number, month: number) {
  const slabs = [...(rules.pt[state] || [])].sort((a, b) => a.fromPaise - b.fromPaise);
  let hit: PtSlab | undefined;
  for (const s of slabs) if (monthlyGrossPaise >= s.fromPaise) hit = s;
  if (!hit || monthlyGrossPaise <= 0) return 0;
  return month === 2 && hit.febAmountPaise != null ? hit.febAmountPaise : hit.amountPaise;
}

/** Annual income tax under the configured (new) regime, with rebate and marginal relief. */
export function annualTax(rules: Rules, annualGrossPaise: number) {
  const t = rules.tds;
  const taxable = Math.max(0, annualGrossPaise - t.standardDeductionPaise);
  let tax = 0;
  let prev = 0;
  for (const s of t.slabs) {
    const lim = s.uptoPaise ?? Infinity;
    if (taxable > prev) tax += (Math.min(taxable, lim) - prev) * s.rate;
    prev = lim;
  }
  if (taxable <= t.rebateIncomeLimitPaise) tax = 0;
  else tax = Math.min(tax, taxable - t.rebateIncomeLimitPaise); // marginal relief
  return roundRupee(tax * (1 + t.cessRate));
}

export function pfFor(rules: Rules, basicEarnedPaise: number) {
  const wage = Math.min(basicEarnedPaise, rules.pf.wageCeilingPaise);
  const employee = roundRupee(wage * rules.pf.employeeRate);
  const employerTotal = roundRupee(wage * rules.pf.employerRate);
  const eps = Math.min(rules.pf.epsMaxPaise, roundRupee(wage * rules.pf.epsRate));
  return { wage, employee, eps, epf: employerTotal - eps };
}

export function esiFor(rules: Rules, fullMonthGrossPaise: number, earnedGrossPaise: number) {
  const applies = fullMonthGrossPaise <= rules.esi.wageCeilingPaise && earnedGrossPaise > 0;
  return {
    applies,
    employee: applies ? ceilRupee(earnedGrossPaise * rules.esi.employeeRate) : 0,
    employer: applies ? ceilRupee(earnedGrossPaise * rules.esi.employerRate) : 0,
  };
}

export type Structure = { annualCtcPaise: number; monthlyPaise: number; basic: number; hra: number; special: number; gross: number; employerPf: number };
/** Monthly structure from annual CTC, mirroring the prototype: CTC includes employer PF. */
export function structureFor(rules: Rules, annualCtcPaise: number, payroll: { basicPct: number; hraPctOfBasic: number }): Structure {
  const m = Math.round(annualCtcPaise / 12);
  const basic = roundRupee((m * payroll.basicPct) / 100);
  const employerPf = roundRupee(Math.min(basic, rules.pf.wageCeilingPaise) * rules.pf.employerRate);
  const gross = Math.max(basic, m - employerPf);
  const hra = Math.min(roundRupee((basic * payroll.hraPctOfBasic) / 100), gross - basic);
  const special = gross - basic - hra;
  return { annualCtcPaise, monthlyPaise: m, basic, hra, special, gross, employerPf };
}

export function gratuityFor(rules: Rules, doj: string, asOf: string, monthlyBasicPaise: number) {
  const days = Math.max(0, diffDays(doj, asOf) + 1);
  const exactYears = days / 365.25;
  let years = Math.floor(exactYears);
  if (exactYears - years >= 0.5) years++; // service over six months counts as a year
  const eligible = days >= rules.gratuity.minServiceDays;
  const amount = Math.min(rules.gratuity.capPaise, roundRupee((rules.gratuity.daysWagesPerYear / rules.gratuity.divisor) * monthlyBasicPaise * years));
  return { serviceDays: days, exactYears: Math.round(exactYears * 100) / 100, years, eligible, amountPaise: eligible ? amount : 0 };
}
