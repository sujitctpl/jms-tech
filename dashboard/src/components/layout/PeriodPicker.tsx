import React, { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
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

const VALID_FILTERS: DateFilterOption[] = ['today', 'yesterday', 'last7', 'last30', 'custom'];

export function usePeriodFilter() {
  const { ensureVisitorHistoryFrom } = useShowroom();
  const [searchParams] = useSearchParams();

  const urlFilterParam = searchParams.get('filter');
  const urlFilter: DateFilterOption =
    urlFilterParam && VALID_FILTERS.includes(urlFilterParam as DateFilterOption)
      ? (urlFilterParam as DateFilterOption)
      : 'today';
  const urlFrom = searchParams.get('from');
  const urlTo = searchParams.get('to');

  const [dateFilter, setDateFilter] = useState<DateFilterOption>(urlFilter);
  const [customDateRange, setCustomDateRange] = useState(() => {
    if (urlFilter === 'custom' && (urlFrom || urlTo)) {
      return { start: urlFrom || '', end: urlTo || '' };
    }
    return { start: '', end: '' };
  });

  useEffect(() => {
    setDateFilter(urlFilter);
    if (urlFilter === 'custom' && (urlFrom || urlTo)) {
      setCustomDateRange({ start: urlFrom || '', end: urlTo || '' });
    } else if (urlFilter !== 'custom') {
      setCustomDateRange({ start: '', end: '' });
    }
  }, [urlFilter, urlFrom, urlTo]);

  useEffect(() => {
    if (dateFilter === 'custom' && customDateRange.start && customDateRange.end) {
      ensureVisitorHistoryFrom(customDateRange.start);
    }
  }, [dateFilter, customDateRange.start, customDateRange.end, ensureVisitorHistoryFrom]);

  return { dateFilter, setDateFilter, customDateRange, setCustomDateRange };
}

interface PeriodPickerProps {
  dateFilter: DateFilterOption;
  setDateFilter: (filter: DateFilterOption) => void;
  customDateRange: { start: string; end: string };
  setCustomDateRange: (range: { start: string; end: string }) => void;
  onChange?: () => void;
}

/** Local period selector (Today | Yesterday | 7 days | 30 days | Custom). */
export const PeriodPicker: React.FC<PeriodPickerProps> = ({
  dateFilter,
  setDateFilter,
  customDateRange,
  setCustomDateRange,
  onChange,
}) => {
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
    'w-full min-w-0 px-2.5 py-1.5 text-xs font-medium tabular-nums border border-slate-300 rounded-md text-slate-800 transition-colors duration-200 hover:border-blue-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none';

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
          onClick={() => {
            if (customDateRange.start && customDateRange.end) {
              const wasCustom = dateFilter === 'custom';
              pick('custom');
              setOpen((o) => (wasCustom ? !o : true));
            } else {
              setOpen((o) => !o);
            }
          }}
          className={`${tabClass(dateFilter === 'custom')} inline-flex items-center gap-1.5`}
        >
          <Calendar className="w-4 h-4" />
          Custom
        </button>
      </div>

      {open && (
        <div role="dialog" aria-label="Choose dates" className="absolute right-0 top-full mt-2 z-30 w-80 max-w-[calc(100vw-2rem)] bg-white rounded-xl border border-slate-200 shadow-xl p-3.5 space-y-3 animate-fadeIn">
          <div className="grid grid-cols-2 gap-2.5">
            <label className="min-w-0 text-xs font-medium text-slate-600 space-y-1">
              <span className="block">From</span>
              <input
                type="date"
                value={customDateRange.start}
                max={customDateRange.end || istToday()}
                onChange={(e) => {
                  const next = { ...customDateRange, start: e.target.value };
                  setCustomDateRange(next);
                  if (next.start && next.end) {
                    if (dateFilter !== 'custom') setDateFilter('custom');
                    onChange?.();
                    setOpen(false);
                  }
                }}
                className={inputClass}
              />
            </label>
            <label className="min-w-0 text-xs font-medium text-slate-600 space-y-1">
              <span className="block">To</span>
              <input
                type="date"
                value={customDateRange.end}
                min={customDateRange.start || undefined}
                max={istToday()}
                onChange={(e) => {
                  const next = { ...customDateRange, end: e.target.value };
                  setCustomDateRange(next);
                  if (next.start && next.end) {
                    if (dateFilter !== 'custom') setDateFilter('custom');
                    onChange?.();
                    setOpen(false);
                  }
                }}
                className={inputClass}
              />
            </label>
          </div>
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-400">
              {customDateRange.start && customDateRange.end ? 'Applied' : 'Select both dates'}
            </span>
            {(customDateRange.start || customDateRange.end) && (
              <button
                type="button"
                onClick={() => {
                  setCustomDateRange({ start: '', end: '' });
                  if (dateFilter === 'custom') setDateFilter('today');
                  onChange?.();
                }}
                className="font-semibold text-slate-500 hover:text-blue-700 transition-colors duration-200"
              >
                Clear
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
