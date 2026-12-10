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
