// Shared class strings for the Settings page, so every section looks and behaves the same.

export const inputBase =
  'rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 transition-colors duration-200 hover:border-blue-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20 disabled:bg-slate-50 disabled:text-slate-500';

export const inputClass = `w-full ${inputBase}`;

const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2';

export const btnPrimary = `inline-flex shrink-0 whitespace-nowrap items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors duration-200 hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`;

export const btnSecondary = `inline-flex shrink-0 whitespace-nowrap items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors duration-200 ease-out hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`;

export const btnGhost = `inline-flex shrink-0 whitespace-nowrap items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-slate-600 transition-colors duration-200 ease-out hover:bg-blue-50 hover:text-blue-700 ${focusRing}`;

export const btnIcon = `inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 transition-colors duration-200 ease-out hover:bg-blue-50 hover:text-blue-700 disabled:opacity-40 ${focusRing}`;

export const btnIconDanger = `inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors duration-200 ease-out hover:bg-red-50 hover:text-red-600 ${focusRing}`;

export const formatTime12 = (hhmm: string): string => {
  const [h, m] = (hhmm || '').split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return hhmm;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour = h % 12 || 12;
  return `${hour}:${String(m).padStart(2, '0')} ${suffix}`;
};
