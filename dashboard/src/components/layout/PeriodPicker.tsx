import React, { useEffect, useRef, useState } from 'react';
import { Calendar } from 'lucide-react';
import { useShowroom } from '../../context/ShowroomContext';
import type { DateFilterOption } from '../../types';

const TABS: { value: DateFilterOption; label: string }[] = [
  { value: 'today', label: 'Today' },
  { value: 'yesterday', label: 'Yesterday' },
  { value: 'last7', label: '7 days' },
  { value: 'last30', label: '30 days' },
];

const istToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

/** Shared period selector (Today | Yesterday | 7 days | 30 days | Custom) bound to the showroom date filter. */
export const PeriodPicker: React.FC<{ onChange?: () => void }> = ({ onChange }) => {
  const { dateFilter, setDateFilter, customDateRange, setCustomDateRange } = useShowroom();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [open]);

  const pick = (v: DateFilterOption) => { setDateFilter(v); onChange?.(); };
  const tabClass = (on: boolean) =>
    `px-3 py-1.5 rounded-md font-medium whitespace-nowrap transition-colors duration-200 ease-out focus-visible:outline-2 focus-visible:outline-blue-600 ${
      on ? 'bg-white text-blue-700 shadow-xs' : 'text-slate-600 hover:text-blue-700 hover:bg-blue-50'
    }`;
  const inputClass =
    'w-full px-2 py-1.5 text-sm border border-slate-300 rounded-md text-slate-800 transition-colors duration-200 hover:border-blue-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none';

  return (
    <div ref={ref} className="relative">
      <div role="group" aria-label="Period" className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 border border-slate-200 text-sm">
        {TABS.map((t) => (
          <button
            key={t.value}
            type="button"
            aria-pressed={dateFilter === t.value}
            onClick={() => { pick(t.value); setOpen(false); }}
            className={tabClass(dateFilter === t.value)}
          >
            {t.label}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={dateFilter === 'custom'}
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => { const wasCustom = dateFilter === 'custom'; pick('custom'); setOpen((o) => (wasCustom ? !o : true)); }}
          className={`${tabClass(dateFilter === 'custom')} inline-flex items-center gap-1.5`}
        >
          <Calendar className="w-4 h-4" />
          Custom
        </button>
      </div>

      {open && (
        <div role="dialog" aria-label="Choose dates" className="absolute right-0 top-full mt-2 z-30 w-72 bg-white rounded-xl border border-slate-200 shadow-xl p-3.5 space-y-3 animate-fadeIn">
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs font-medium text-slate-600 space-y-1">
              <span className="block">From</span>
              <input
                type="date"
                value={customDateRange.start}
                max={customDateRange.end || istToday()}
                onChange={(e) => { setCustomDateRange({ ...customDateRange, start: e.target.value }); onChange?.(); }}
                className={inputClass}
              />
            </label>
            <label className="text-xs font-medium text-slate-600 space-y-1">
              <span className="block">To</span>
              <input
                type="date"
                value={customDateRange.end}
                min={customDateRange.start || undefined}
                max={istToday()}
                onChange={(e) => { setCustomDateRange({ ...customDateRange, end: e.target.value }); onChange?.(); }}
                className={inputClass}
              />
            </label>
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold transition-colors duration-200"
            >
              Show these dates
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
