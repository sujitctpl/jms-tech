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
