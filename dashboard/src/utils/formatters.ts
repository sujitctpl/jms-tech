/**
 * Formats a late duration in minutes into a compact human-readable string (e.g. "45m" or "5h 47m").
 * Returns null if the employee is not late (minutes <= 0 or undefined).
 */
export function formatLateDuration(minutes?: number): string | null {
  if (!minutes || minutes <= 0) return null;
  const totalMins = Math.round(minutes);
  if (totalMins <= 0) return null;
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

export const DEFAULT_COUNTRY_CODE = '+91';

export const COUNTRY_CODES: { code: string; label: string }[] = [
  { code: '+91', label: 'IN +91' },
  { code: '+1', label: 'US +1' },
  { code: '+44', label: 'UK +44' },
  { code: '+971', label: 'AE +971' },
  { code: '+65', label: 'SG +65' },
  { code: '+61', label: 'AU +61' },
  { code: '+49', label: 'DE +49' },
  { code: '+81', label: 'JP +81' },
];

export function splitPhoneNumber(fullPhone?: string | null): { countryCode: string; number: string } {
  const raw = (fullPhone || '').trim();
  if (!raw) return { countryCode: DEFAULT_COUNTRY_CODE, number: '' };
  if (raw.startsWith('+')) {
    const sorted = [...COUNTRY_CODES].sort((a, b) => b.code.length - a.code.length);
    for (const c of sorted) {
      if (raw.startsWith(c.code)) {
        return {
          countryCode: c.code,
          number: raw.slice(c.code.length).replace(/\D/g, ''),
        };
      }
    }
    const match = raw.match(/^(\+\d{1,3})\s*(.*)$/);
    if (match) {
      return { countryCode: match[1], number: match[2].replace(/\D/g, '') };
    }
  }
  return { countryCode: DEFAULT_COUNTRY_CODE, number: raw.replace(/\D/g, '') };
}

export function formatPhoneNumber(countryCode: string, localNumber: string): string {
  const digits = localNumber.replace(/\D/g, '');
  if (!digits) return '';
  return `${countryCode} ${digits}`;
}

export function mobileNumberError(countryCode: string, localNumber: string): string | null {
  const digits = localNumber.replace(/\D/g, '');
  if (!digits) return null;
  if (countryCode === '+91') {
    if (digits.length < 10 || digits.length > 12) {
      return 'Enter a valid mobile number (10 to 12 digits).';
    }
    return null;
  }
  const codeDigits = countryCode.replace(/\D/g, '').length;
  if (digits.length < 7 || digits.length > 12 || codeDigits + digits.length > 15) {
    return 'Enter a valid mobile number (7 to 12 digits).';
  }
  return null;
}

/**
 * Customer phone check, mirroring the backend (app/schemas/visitor.py): blank is allowed;
 * otherwise digits with optional leading +, spaces, dashes, dots or brackets, 7 to 15 digits.
 * Returns an error message, or null when the value is acceptable.
 */
export function customerPhoneError(phone: string): string | null {
  const v = phone.trim();
  if (!v) return null;
  const digits = (v.match(/\d/g) || []).length;
  if (!/^\+?[0-9 ()\-.]+$/.test(v) || digits < 7 || digits > 15) {
    return 'Enter a valid phone number (7 to 15 digits, optional leading +).';
  }
  return null;
}
