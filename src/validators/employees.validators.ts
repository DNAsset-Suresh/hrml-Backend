import { BANK_RE, dateStr, email, ESIC_RE, IFSC_RE, mobilePhone, objectId, optionalPattern, PAN_RE, reqStr, rupeesToPaise, str, UAN_RE, z } from '../validators/common.js';

/** Request schemas for employees endpoints. */
export const idFields = {
  pan: optionalPattern(PAN_RE, 'PAN must look like ABCDE1234F.', true),
  uan: optionalPattern(UAN_RE, 'UAN must be 12 digits.'),
  esic: optionalPattern(ESIC_RE, 'ESI IP number must be 10 digits.'),
  bankAccount: optionalPattern(BANK_RE, 'Bank account number must be 9 to 18 digits.'),
  ifsc: optionalPattern(IFSC_RE, 'IFSC must look like HDFC0001234.', true),
};

export const baseFields = {
  name: reqStr(120),
  email,
  phone: mobilePhone,
  gender: z.enum(['', 'Female', 'Male', 'Non-binary', 'Prefer not to say']).optional(),
  dob: z.union([z.literal(''), dateStr]).optional(),
  dept: reqStr(80),
  designation: reqStr(120),
  managerId: z.union([z.literal(''), objectId]).nullable().optional(),
  role: z.enum(['hr', 'manager', 'employee']),
  state: reqStr(60),
  address: str(500).optional(),
  ...idFields,
};

export const createSchema = z.object({ ...baseFields, doj: dateStr, ctc: rupeesToPaise });

export const updateSchema = z.object(baseFields).partial();
