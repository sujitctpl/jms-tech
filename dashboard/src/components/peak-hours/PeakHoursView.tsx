import React, { useMemo, useState } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { PageTitle } from '../layout/PageTitle';
import { PeriodPicker, usePeriodFilter } from '../layout/PeriodPicker';
import { HeaderActions } from '../layout/HeaderActions';
import { Info, TrendingUp, Users } from 'lucide-react';

/** Hour slots in the context start at 9 AM, one per hour. */
const hourName = (h: number) => (h === 12 ? '12 PM' : h === 24 || h === 0 ? '12 AM' : h < 12 ? `${h} AM` : `${h - 12} PM`);
const slotStart = (i: number) => hourName(9 + i);
const slotRange = (i: number) => `${hourName(9 + i)} to ${hourName(10 + i)}`;

const DAY_PARTS = [
  { key: 'morning', label: 'Morning', range: '9 AM to 1 PM' },
  { key: 'afternoon', label: 'Afternoon', range: '1 PM to 5 PM' },
  { key: 'evening', label: 'Evening', range: '5 PM to 9 PM' },
] as const;

const T = 'transition-[border-color,background-color,box-shadow,color] duration-200 ease-out';

export const PeakHoursView: React.FC = () => {
  const { getMetricsForPeriod } = useShowroom();
  const { dateFilter, setDateFilter, customDateRange, setCustomDateRange } = usePeriodFilter();
  const metrics = useMemo(
    () => getMetricsForPeriod(dateFilter, customDateRange),
    [getMetricsForPeriod, dateFilter, customDateRange],
  );

  const [compare, setCompare] = useState(false);
  const [pickedIdx, setPickedIdx] = useState<number | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const data = metrics.hourlyChartData;
  const avg = metrics.last7HourlyAvg || [];
  const hasAvg = metrics.last7ActiveDays > 0;

  const busiestIdx = metrics.busiestHourCount > 0 ? data.findIndex((d) => d.visitors === metrics.busiestHourCount) : -1;
  const shownIdx = hoverIdx ?? pickedIdx ?? (busiestIdx >= 0 ? busiestIdx : null);
  const shown = shownIdx != null ? data[shownIdx] : null;

  // Hourly counts are totals over the period; the 7-day line is a per-day average.
  // For multi-day periods compare per-day values so the two are like for like.
  const rangeDays = useMemo(() => {
    if (dateFilter === 'last7') return 7;
    if (dateFilter === 'last30') return 30;
    if (dateFilter === 'custom' && customDateRange.start && customDateRange.end) {
      const ms = Date.parse(customDateRange.end) - Date.parse(customDateRange.start);
      return Number.isFinite(ms) ? Math.max(1, Math.round(ms / 86_400_000) + 1) : 1;
    }
    return 1;
  }, [dateFilter, customDateRange.start, customDateRange.end]);
  const isMultiDay = rangeDays > 1;
  const perDay = (n: number) => (isMultiDay ? Math.round((n / rangeDays) * 10) / 10 : n);

  const periodText =
    dateFilter === 'yesterday' ? 'yesterday'
    : dateFilter === 'last7' ? 'in the last 7 days'
    : dateFilter === 'last30' ? 'in the last 30 days'
    : dateFilter === 'custom' ? 'in the selected dates'
    : 'today';

  const total = metrics.morningTraffic + metrics.afternoonTraffic + metrics.eveningTraffic;
  const partCounts = { morning: metrics.morningTraffic, afternoon: metrics.afternoonTraffic, evening: metrics.eveningTraffic };
  const busiestPart = total === 0 ? null : (Object.entries(partCounts).sort((a, b) => b[1] - a[1])[0][0] as keyof typeof partCounts);
  const share = (n: number) => (total > 0 ? Math.round((n / total) * 100) : 0);

  // Chart scale: in compare mode both series are per-day values.
  const chart = useMemo(() => {
    const vals = data.map((d) => (compare ? perDay(d.visitors) : d.visitors));
    const rawMax = Math.max(1, ...vals, ...(compare && hasAvg ? avg : []));
    const step = rawMax <= 4 ? 1 : rawMax <= 10 ? 2 : rawMax <= 25 ? 5 : rawMax <= 50 ? 10 : 20;
    const top = Math.ceil(rawMax / step) * step;
    const ticks: number[] = [];
    for (let t = top; t >= 0; t -= step) ticks.push(t);
    return { vals, top, ticks };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, avg, compare, hasAvg, rangeDays]);

  const vsUsual = (i: number) => {
    const usual = avg[i] ?? 0;
    if (!hasAvg || usual <= 0) return null;
    return Math.round(((perDay(data[i].visitors) - usual) / usual) * 100);
  };

  return (
    <div className="space-y-3 pb-6">
      <div className="page-header flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <PageTitle icon={TrendingUp} title="Peak Hours" />
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <PeriodPicker
            dateFilter={dateFilter}
            setDateFilter={setDateFilter}
            customDateRange={customDateRange}
            setCustomDateRange={setCustomDateRange}
            onChange={() => setPickedIdx(null)}
          />
          <HeaderActions className="hidden lg:flex" />
        </div>
      </div>

      {/* Busiest hour banner */}
      <section className="rounded-2xl bg-gradient-to-r from-blue-800 via-blue-600 to-sky-500 text-white px-6 py-5 sm:px-7 sm:py-6 flex flex-col md:flex-row md:items-center justify-between gap-5 shadow-lg shadow-blue-600/20 transition-shadow duration-200 ease-out hover:shadow-blue-600/35">
        <div className="min-w-0">
          <p className="text-sm font-medium text-blue-100">Busiest hour {periodText}</p>
          <h2 className="mt-1 text-3xl sm:text-4xl font-bold font-['Outfit'] tracking-tight">
            {busiestIdx >= 0 ? slotRange(busiestIdx) : 'No visitors yet'}
          </h2>
          <p className="mt-1.5 text-sm text-blue-50/90 max-w-xl">
            {busiestIdx >= 0
              ? `Plan the most staff on the floor for this hour.`
              : 'The busiest hour appears once visitors start arriving.'}
          </p>
        </div>
        <dl className="grid grid-cols-2 gap-px rounded-xl overflow-hidden bg-white/20 shrink-0">
          <div className="bg-white/10 px-5 py-3">
            <dt className="text-xs text-blue-100">Visitors that hour</dt>
            <dd className="text-3xl font-bold font-['Outfit'] tabular-nums">
              {isMultiDay ? perDay(metrics.busiestHourCount) : metrics.busiestHourCount}
              {isMultiDay && <span className="text-sm font-medium text-blue-100"> / day</span>}
            </dd>
          </div>
          <div className="bg-white/10 px-5 py-3">
            <dt className="text-xs text-blue-100">Share of all visitors</dt>
            <dd className="text-3xl font-bold font-['Outfit'] tabular-nums">{share(metrics.busiestHourCount)}%</dd>
          </div>
        </dl>
      </section>

      {/* Day parts */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {DAY_PARTS.map((p) => {
          const n = partCounts[p.key];
          const isTop = busiestPart === p.key;
          return (
            <section
              key={p.key}
              className={`rounded-xl border px-4 py-4 ${T} hover:border-blue-400 hover:shadow-[0_4px_20px_-8px_rgba(37,99,235,0.3)] ${
                isTop ? 'bg-blue-50/60 border-blue-300' : 'bg-white border-slate-200'
              }`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-[15px] font-semibold text-slate-900 font-['Outfit'] flex items-center gap-2">
                  {p.label}
                  {isTop && <span className="text-xs font-semibold text-blue-700 bg-blue-100 rounded-md px-1.5 py-0.5">Busiest</span>}
                </h3>
                <span className="text-xs text-slate-500 tabular-nums">{p.range}</span>
              </div>
              <div className="mt-2 flex items-baseline gap-1.5">
                <span className="text-3xl font-bold font-['Outfit'] text-slate-900 tabular-nums">{isMultiDay ? perDay(n) : n}</span>
                <span className="text-sm text-slate-500">{isMultiDay ? 'visitors a day' : 'visitors'}</span>
              </div>
              <div className="mt-3 h-2 rounded-full bg-slate-100 overflow-hidden">
                <div className={`h-full rounded-full ${isTop ? 'bg-blue-700' : 'bg-blue-400'}`} style={{ width: `${share(n)}%` }} />
              </div>
              <p className="mt-1.5 text-xs text-slate-500 tabular-nums">{share(n)}% of visitors</p>
            </section>
          );
        })}
      </div>

      {/* Hour-by-hour chart */}
      <section className={`bg-white rounded-xl border border-slate-200 ${T} hover:border-blue-300`}>
        <header className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 px-4 pt-4 pb-3">
          <div>
            <h2 className="text-[15px] font-semibold text-slate-900 font-['Outfit']">Visitors by hour</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {compare
                ? `${isMultiDay ? 'Visitors a day' : 'Visitors'} ${periodText} next to the average of the last ${metrics.last7ActiveDays || 7} open days.`
                : `Arrivals ${periodText}. Hover or tap a bar for details.`}
            </p>
          </div>
          <div role="group" aria-label="Chart view" className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 border border-slate-200 text-sm self-start shrink-0">
            {[
              { on: !compare, label: 'Visitors', set: false },
              { on: compare, label: 'Compare with usual', set: true },
            ].map((b) => (
              <button
                key={b.label}
                type="button"
                aria-pressed={b.on}
                onClick={() => setCompare(b.set)}
                className={`px-3 py-1.5 rounded-md font-medium whitespace-nowrap ${T} focus-visible:outline-2 focus-visible:outline-blue-600 ${
                  b.on ? 'bg-white text-blue-700 shadow-xs' : 'text-slate-600 hover:text-blue-700 hover:bg-blue-50'
                }`}
              >
                {b.label}
              </button>
            ))}
          </div>
        </header>

        {/* Readout for the hovered / picked hour */}
        <div className="mx-4 mb-4 rounded-lg bg-slate-50 border border-slate-200 px-4 py-3 grid grid-cols-2 sm:grid-cols-5 gap-3 min-h-[68px]" aria-live="polite">
          {shown && shownIdx != null ? (
            <>
              <div className="col-span-2 sm:col-span-1">
                <span className="block text-xs text-slate-500">Hour</span>
                <span className="block text-sm font-semibold text-slate-900">
                  {slotRange(shownIdx)}
                  {shownIdx === busiestIdx && <span className="ml-1.5 text-xs font-semibold text-blue-700">Busiest</span>}
                </span>
              </div>
              <div>
                <span className="block text-xs text-slate-500">{isMultiDay ? 'Visitors (a day)' : 'Visitors'}</span>
                <span className="block text-sm font-semibold text-slate-900 tabular-nums">
                  {shown.visitors}{isMultiDay && <span className="font-normal text-slate-500"> ({perDay(shown.visitors)})</span>}
                </span>
              </div>
              <div>
                <span className="block text-xs text-slate-500">Share of visitors</span>
                <span className="block text-sm font-semibold text-slate-900 tabular-nums">{share(shown.visitors)}%</span>
              </div>
              <div title="Sales visitors who arrived in this hour and booked on the same visit">
                <span className="block text-xs text-slate-500">Booked</span>
                <span className="block text-sm font-semibold text-slate-900 tabular-nums">
                  {shown.salesVisitors > 0 ? `${shown.booked} of ${shown.salesVisitors}` : 'None'}
                </span>
              </div>
              <div>
                <span className="block text-xs text-slate-500">Compared with usual</span>
                {(() => {
                  const d = vsUsual(shownIdx);
                  return d == null ? (
                    <span className="block text-sm text-slate-400">Not enough history</span>
                  ) : (
                    <span className={`block text-sm font-semibold tabular-nums ${d > 0 ? 'text-emerald-700' : d < 0 ? 'text-red-700' : 'text-slate-900'}`}>
                      {d > 0 ? '+' : ''}{d}% (usual {avg[shownIdx]})
                    </span>
                  );
                })()}
              </div>
            </>
          ) : (
            <span className="col-span-full text-sm text-slate-500 self-center">No visitors recorded {periodText}.</span>
          )}
        </div>

        <div className="px-4 pb-4">
          <div className="flex gap-2">
            <div className="flex flex-col justify-between h-64 pb-6 text-[11px] text-slate-400 tabular-nums text-right w-7 shrink-0 select-none">
              {chart.ticks.map((t) => <span key={t} className="leading-none -translate-y-1/2 first:translate-y-0 last:translate-y-0">{t}</span>)}
            </div>
            <div className="relative flex-1 h-64">
              <div className="absolute inset-x-0 top-0 bottom-6 flex flex-col justify-between pointer-events-none">
                {chart.ticks.map((t) => <div key={t} className={`border-t ${t === 0 ? 'border-slate-300' : 'border-slate-100'}`} />)}
              </div>
              <div className="absolute inset-0 flex" onMouseLeave={() => setHoverIdx(null)}>
                {data.map((slot, i) => {
                  const v = chart.vals[i];
                  const frac = v / chart.top;
                  const avgFrac = (avg[i] || 0) / chart.top;
                  const isShown = shownIdx === i;
                  const isPeak = i === busiestIdx;
                  return (
                    <button
                      key={i}
                      type="button"
                      onMouseEnter={() => setHoverIdx(i)}
                      onFocus={() => setHoverIdx(i)}
                      onBlur={() => setHoverIdx(null)}
                      onClick={() => setPickedIdx(i)}
                      aria-pressed={pickedIdx === i}
                      aria-label={`${slotRange(i)}: ${slot.visitors} visitors`}
                      className={`group relative flex-1 h-full rounded-md ${T} focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600 ${isShown ? 'bg-blue-50/70' : 'hover:bg-blue-50/50'}`}
                    >
                      {v > 0 && (
                        <span
                          className={`absolute text-[11px] tabular-nums -translate-x-1/2 ${compare && hasAvg ? 'left-[35%]' : 'left-1/2'} ${isShown ? 'text-blue-800 font-semibold' : 'text-slate-500'}`}
                          style={{ bottom: `calc(1.5rem + (100% - 1.5rem) * ${frac} + 4px)` }}
                        >
                          {v}
                        </span>
                      )}
                      <span
                        className={`absolute bottom-6 rounded-t-[3px] ${T} ${compare && hasAvg ? 'left-[16%] right-[52%]' : 'left-[18%] right-[18%]'} ${
                          isShown ? 'bg-blue-800' : isPeak ? 'bg-blue-700' : 'bg-blue-400 group-hover:bg-blue-500'
                        }`}
                        style={{ height: v > 0 ? `max(3px, calc((100% - 1.5rem) * ${frac}))` : '0px' }}
                      />
                      {compare && hasAvg && (
                        <span
                          className="absolute bottom-6 left-[52%] right-[16%] rounded-t-[3px] bg-slate-300 group-hover:bg-slate-400 transition-colors duration-200"
                          style={{ height: (avg[i] || 0) > 0 ? `max(3px, calc((100% - 1.5rem) * ${avgFrac}))` : '0px' }}
                        />
                      )}
                      <span className={`absolute bottom-0 inset-x-0 text-[11px] leading-6 tabular-nums whitespace-nowrap ${isShown ? 'text-slate-900 font-semibold' : 'text-slate-500'}`}>
                        {slotStart(i).replace(' ', '')}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-slate-600">
            <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-blue-400" />{compare && isMultiDay ? 'Visitors a day' : 'Visitors'}</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-blue-700" />Busiest hour</span>
            {compare && hasAvg && <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-slate-300" />Usual (last {metrics.last7ActiveDays} open days)</span>}
            {compare && !hasAvg && <span className="text-slate-500">No earlier days to compare with yet.</span>}
          </div>
        </div>

        <footer className="mx-4 mb-4 rounded-lg bg-blue-50 border border-blue-200 px-4 py-3 flex items-start gap-2.5 text-sm text-blue-950">
          <Users className="w-4 h-4 text-blue-700 shrink-0 mt-0.5" />
          <p>
            {busiestIdx >= 0
              ? <>Put your most salespeople on the floor from <strong className="font-semibold">{slotRange(busiestIdx)}</strong>{busiestPart ? <>, and keep the {busiestPart} well covered</> : null}.</>
              : `Staffing tips appear once visitors are recorded ${periodText}.`}
          </p>
          <span className="ml-auto shrink-0 text-xs text-blue-700/80 inline-flex items-center gap-1" title="All times are India Standard Time">
            <Info className="w-3.5 h-3.5" /> IST
          </span>
        </footer>
      </section>
    </div>
  );
};
