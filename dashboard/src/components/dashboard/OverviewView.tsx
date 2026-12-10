import React, { useState, useEffect, useMemo } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import type { DateFilterOption, VisitorRecord } from '../../types';
import { formatLateDuration } from '../../utils/formatters';
import {
  ArrowDownRight,
  ArrowUpRight,
  Camera,
  ChevronRight,
  ClipboardCheck,
  Clock,
  Info,
  LayoutDashboard,
  Tags,
  User,
  X,
} from 'lucide-react';
import { ActiveTab } from '../layout/Sidebar';
import { PageTitle } from '../layout/PageTitle';
import { PeriodPicker } from '../layout/PeriodPicker';

interface OverviewViewProps {
  onNavigateTab: (tab: ActiveTab) => void;
  onTagVisitor: (visitor: VisitorRecord) => void;
  onOpenQuickAdd: () => void;
}

const PERIOD_LABEL: Record<DateFilterOption, string> = {
  today: 'today',
  yesterday: 'yesterday',
  last7: 'in the last 7 days',
  last30: 'in the last 30 days',
  custom: 'in the selected dates',
};

const fmtDay = (d: Date, opts: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', ...opts }).format(d);
const daysAgo = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return d; };
const fromIso = (iso: string) => new Date(`${iso}T12:00:00+05:30`);

const istTodayStr = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

/** "09:30" (24h) -> "9:30 AM" */
const to12h = (hhmm: string | null | undefined) => {
  if (!hhmm) return '';
  const [hRaw, m = '00'] = hhmm.split(':');
  const h = Number(hRaw);
  if (Number.isNaN(h)) return hhmm;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m.padStart(2, '0')} ${suffix}`;
};

const minutesBetween = (open: string, close: string) => {
  const [oh, om] = open.split(':').map(Number);
  const [ch, cm] = close.split(':').map(Number);
  const diff = ch * 60 + (cm || 0) - (oh * 60 + (om || 0));
  return diff > 0 ? diff : 0;
};

const formatMinutes = (m: number) => {
  const r = Math.round(m || 0);
  if (r <= 0) return '0 min';
  if (r < 60) return `${r} min`;
  return `${Math.floor(r / 60)} h ${r % 60} min`;
};

/** Hour slots in the context start at 9 AM, one per hour. */
const hourLabel = (index: number) => {
  const h = 9 + index;
  if (h === 12) return '12 PM';
  return h < 12 ? `${h} AM` : `${h - 12} PM`;
};

/** Hover / focus explanation for a metric. */
const InfoTip: React.FC<{ text: string; alignRight?: boolean }> = ({ text, alignRight }) => (
  <span className="relative inline-flex group/tip">
    <button
      type="button"
      aria-label={text}
      className="p-0.5 rounded text-slate-400 hover:text-slate-700 focus-visible:outline-2 focus-visible:outline-blue-600"
    >
      <Info className="w-3.5 h-3.5" />
    </button>
    <span
      role="tooltip"
      className={`pointer-events-none absolute z-30 top-full mt-1.5 w-64 rounded-lg bg-slate-900 px-3 py-2 text-xs font-normal leading-relaxed text-slate-100 shadow-lg opacity-0 transition-opacity duration-150 group-hover/tip:opacity-100 group-focus-within/tip:opacity-100 ${
        alignRight ? 'right-0' : 'left-0'
      }`}
    >
      {text}
    </span>
  </span>
);

/** Card shell shared by every panel on the page. */
const Panel: React.FC<{
  title: string;
  subtitle?: string;
  action?: { label: string; onClick: () => void };
  className?: string;
  children: React.ReactNode;
}> = ({ title, subtitle, action, className = '', children }) => (
  <section className={`bg-white rounded-xl border border-slate-200 flex flex-col min-w-0 transition-colors duration-200 ease-out hover:border-blue-300 hover:shadow-[0_2px_12px_-4px_rgba(37,99,235,0.18)] ${className}`}>
    <header className="flex items-start justify-between gap-3 px-4 pt-4 pb-3">
      <div className="min-w-0">
        <h2 className="text-[15px] font-semibold text-slate-900 font-['Outfit']">{title}</h2>
        {subtitle && <p className="text-xs text-slate-500 mt-0.5">{subtitle}</p>}
      </div>
      {action && (
        <button
          type="button"
          onClick={action.onClick}
          className="shrink-0 inline-flex items-center gap-0.5 text-xs font-medium text-blue-700 hover:text-blue-900 px-2 py-1 -mr-2 rounded-md hover:bg-blue-50 transition focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          {action.label}
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      )}
    </header>
    <div className="px-4 pb-4 flex-1 min-h-0 flex flex-col">{children}</div>
  </section>
);

const Avatar: React.FC<{ src?: string | null; name: string; size?: string }> = ({ src, name, size = 'w-8 h-8' }) =>
  src && !src.includes('unsplash.com') ? (
    <img src={src} alt="" loading="lazy" className={`${size} rounded-full object-cover shrink-0`} />
  ) : (
    <span className={`${size} rounded-full bg-slate-200 text-slate-600 flex items-center justify-center text-xs font-semibold shrink-0`}>
      {name ? name.charAt(0).toUpperCase() : <User className="w-3.5 h-3.5" />}
    </span>
  );

export const OverviewView: React.FC<OverviewViewProps> = ({ onNavigateTab, onTagVisitor }) => {
  const {
    metrics,
    storeHours,
    visitors,
    attendance,
    quickCheckInEmployee,
    quickCheckOutEmployee,
    staffDepartmentDwell,
    departments,
    waitingConfig,
    dateFilter,
    customDateRange,
    purposeColorMap,
  } = useShowroom();

  const [inspectedVisitor, setInspectedVisitor] = useState<VisitorRecord | null>(null);
  const [activeHour, setActiveHour] = useState<number | null>(null);
  useEffect(() => {
    if (!inspectedVisitor) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setInspectedVisitor(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [inspectedVisitor]);

  const slaMinutes = waitingConfig?.slaCutoffMinutes || 15;
  const isToday = dateFilter === 'today';
  const periodText = PERIOD_LABEL[dateFilter];
  const periodHeading = useMemo(() => {
    const long: Intl.DateTimeFormatOptions = { weekday: 'long', day: 'numeric', month: 'long' };
    const short: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' };
    const now = daysAgo(0);
    if (dateFilter === 'today') return fmtDay(now, long);
    if (dateFilter === 'yesterday') return `Yesterday, ${fmtDay(daysAgo(1), long)}`;
    if (dateFilter === 'last7') return `Last 7 days, ${fmtDay(daysAgo(6), short)} to ${fmtDay(now, short)}`;
    if (dateFilter === 'last30') return `Last 30 days, ${fmtDay(daysAgo(29), short)} to ${fmtDay(now, short)}`;
    return customDateRange.start && customDateRange.end
      ? `${fmtDay(fromIso(customDateRange.start), short)} to ${fmtDay(fromIso(customDateRange.end), short)}`
      : 'Pick a start and end date';
  }, [dateFilter, customDateRange.start, customDateRange.end]);

  // "Inside now" is a live number: today's visitors with no exit yet, whatever period is selected.
  const { insideNow, latestVisitors } = useMemo(() => {
    const today = istTodayStr();
    let inside = 0;
    for (const v of visitors) if ((!v.date || v.date === today) && !v.exitTime) inside++;
    return { insideNow: inside, latestVisitors: visitors.slice(0, 6) };
  }, [visitors]);

  const sectionKeys = useMemo(() => {
    const configured = (departments || []).filter((d) => d.is_active !== false).map((d) => d.id);
    if (configured.length > 0) return configured;
    return Array.from(new Set([
      ...Object.keys(metrics.sectionCounts || {}),
      ...Object.keys(metrics.sectionOccupancy || {}),
    ])).filter(Boolean);
  }, [departments, metrics.sectionCounts, metrics.sectionOccupancy]);

  const chart = useMemo(() => {
    const data = metrics.hourlyChartData;
    const avg = metrics.last7HourlyAvg || [];
    const rawMax = Math.max(1, ...data.map((d) => d.visitors), ...avg.map((a) => a || 0));
    const step = rawMax <= 4 ? 1 : rawMax <= 10 ? 2 : rawMax <= 25 ? 5 : rawMax <= 50 ? 10 : 20;
    const top = Math.ceil(rawMax / step) * step;
    const ticks: number[] = [];
    for (let t = top; t >= 0; t -= step) ticks.push(t);
    const peakIndex = metrics.busiestHourCount > 0
      ? data.findIndex((d) => d.visitors === metrics.busiestHourCount)
      : -1;
    return { data, avg, top, ticks, peakIndex };
  }, [metrics.hourlyChartData, metrics.last7HourlyAvg, metrics.busiestHourCount]);

  const dayParts = useMemo(() => {
    const total = metrics.morningTraffic + metrics.afternoonTraffic + metrics.eveningTraffic;
    const pct = (n: number) => (total > 0 ? Math.round((n / total) * 100) : 0);
    return [
      { label: 'Morning', count: metrics.morningTraffic, pct: pct(metrics.morningTraffic) },
      { label: 'Afternoon', count: metrics.afternoonTraffic, pct: pct(metrics.afternoonTraffic) },
      { label: 'Evening', count: metrics.eveningTraffic, pct: pct(metrics.eveningTraffic) },
    ];
  }, [metrics.morningTraffic, metrics.afternoonTraffic, metrics.eveningTraffic]);

  const purposes = useMemo(
    () => [...metrics.purposeDistribution].filter((p) => p.count > 0).sort((a, b) => b.count - a.count),
    [metrics.purposeDistribution],
  );
  const maxPurpose = purposes[0]?.count || 1;

  const openMinutes = minutesBetween(storeHours.openingTime, storeHours.closingTime);
  const delta = metrics.comparisonYesterdayPct;
  const shownHour = activeHour ?? (chart.peakIndex >= 0 ? chart.peakIndex : null);
  const shownSlot = shownHour != null ? chart.data[shownHour] : null;

  type Attention = {
    key: string; tone: 'red' | 'amber' | 'blue'; icon: React.ElementType;
    count: number; title: string; detail: string; action: string; onClick: () => void;
  };
  const longestWait = metrics.currentlyWaitingVisitors[0]?.waitingFormatted;
  const attention = [
    metrics.unattendedWaitingCount > 0 && {
      key: 'waiting',
      tone: metrics.activeBreachCount > 0 ? 'red' : 'amber',
      icon: Clock,
      count: metrics.unattendedWaitingCount,
      title: metrics.unattendedWaitingCount === 1 ? 'visitor waiting for staff' : 'visitors waiting for staff',
      detail: metrics.activeBreachCount > 0
        ? `${metrics.activeBreachCount} over ${slaMinutes} min. Longest ${longestWait}.`
        : `Longest wait so far ${longestWait}.`,
      action: 'Send someone',
      onClick: () => onNavigateTab('visitors'),
    },
    metrics.untaggedCount > 0 && {
      key: 'untagged',
      tone: 'blue',
      icon: Tags,
      count: metrics.untaggedCount,
      title: metrics.untaggedCount === 1 ? 'visit without a purpose' : 'visits without a purpose',
      detail: `Only ${metrics.conversion.taggingCoveragePct}% tagged ${periodText}, so reports are incomplete.`,
      action: 'Tag visits',
      onClick: () => onNavigateTab('visit-purpose'),
    },
    metrics.conversion.outcomeMissing > 0 && {
      key: 'outcome',
      tone: 'blue',
      icon: ClipboardCheck,
      count: metrics.conversion.outcomeMissing,
      title: metrics.conversion.outcomeMissing === 1 ? 'sales visit without an outcome' : 'sales visits without an outcome',
      detail: 'Mark each as booked, follow-up or not interested.',
      action: 'Add outcomes',
      onClick: () => onNavigateTab('visitors'),
    },
  ].filter(Boolean) as Attention[];

  const toneStyle = {
    red: { edge: 'before:bg-red-600', icon: 'bg-red-50 text-red-700', count: 'text-red-700' },
    amber: { edge: 'before:bg-amber-500', icon: 'bg-amber-50 text-amber-700', count: 'text-amber-700' },
    blue: { edge: 'before:bg-blue-600', icon: 'bg-blue-50 text-blue-700', count: 'text-slate-900' },
  };

  const kpis: {
    label: string; value: string; note: React.ReactNode; info: string;
  }[] = [
    {
      label: 'Visitors',
      value: String(metrics.totalVisitors),
      info: 'People who crossed the entry line and were counted as visitors. Staff are excluded.',
      note: isToday ? (
        <span className={`inline-flex items-center gap-0.5 font-medium ${delta > 0 ? 'text-emerald-700' : delta < 0 ? 'text-red-700' : 'text-slate-500'}`}>
          {delta > 0 ? <ArrowUpRight className="w-3.5 h-3.5" /> : delta < 0 ? <ArrowDownRight className="w-3.5 h-3.5" /> : null}
          {delta > 0 ? '+' : ''}{delta}% vs yesterday ({metrics.yesterdayVisitors})
        </span>
      ) : (
        <span className="text-slate-500">{periodText}</span>
      ),
    },
    {
      label: 'Inside now',
      value: String(insideNow),
      info: 'Visitors who came in today and have not been seen leaving yet.',
      note: <span className="text-slate-500">{metrics.virtualLineCrossings} entry-line crossings today</span>,
    },
    {
      label: 'Average wait',
      value: metrics.avgWaitingFormatted,
      info: `How long visitors stood on the floor before a staff member reached them. The percentage is visits that were helped within ${slaMinutes} minutes.`,
      note: (
        <span className={metrics.slaCompliancePct >= 90 ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
          {metrics.slaCompliancePct}% helped within {slaMinutes} min
        </span>
      ),
    },
    {
      label: 'Average visit',
      value: formatMinutes(metrics.avgDurationMinutes),
      info: 'Time from entry to exit, counting only visits that have ended.',
      note: <span className="text-slate-500">Median {formatMinutes(metrics.medianDurationMinutes)}</span>,
    },
    {
      label: 'Bookings',
      value: String(metrics.conversion.booked),
      info: 'Sales visits marked Booked. The rate is out of sales visits only (test ride, enquiry and similar); service, spares and delivery visits are not counted.',
      note: (
        <span className="text-slate-500">
          {metrics.conversion.salesVisitors > 0
            ? `${metrics.conversion.conversionPct}% of ${metrics.conversion.salesVisitors} sales visits`
            : 'No sales visits tagged'}
        </span>
      ),
    },
  ];

  return (
    <div className="space-y-4 pb-12">
      {/* Header */}
      <div className="page-header flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <PageTitle icon={LayoutDashboard} title="Overview" subtitle={periodHeading} />

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <PeriodPicker />
          <button
            type="button"
            onClick={() => onNavigateTab('reports')}
            className="px-3 py-2 bg-white text-slate-700 border border-slate-300 rounded-lg text-sm font-medium transition-colors duration-200 hover:border-blue-500 hover:bg-blue-50 hover:text-blue-700 focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            Reports
          </button>
        </div>
      </div>

      {/* Needs attention: only what staff can act on right now */}
      {attention.length > 0 && (
        <section aria-labelledby="attention-heading">
          <h2 id="attention-heading" className="text-sm font-semibold text-slate-900 mb-2 flex items-center gap-2">
            Needs attention
            <span className="text-xs font-semibold tabular-nums px-1.5 py-0.5 rounded-md bg-slate-200 text-slate-700">{attention.length}</span>
          </h2>
          <div className={`grid grid-cols-1 gap-3 ${attention.length > 1 ? 'md:grid-cols-2' : ''} ${attention.length > 2 ? 'xl:grid-cols-3' : ''}`}>
            {attention.map((a) => {
              const t = toneStyle[a.tone];
              const Icon = a.icon;
              return (
                <button
                  key={a.key}
                  type="button"
                  onClick={a.onClick}
                  className={`group relative overflow-hidden text-left bg-white rounded-xl border border-slate-200 pl-5 pr-4 py-3.5 flex items-center gap-3.5 transition-[border-color,background-color,box-shadow] duration-200 ease-out hover:border-blue-400 hover:bg-blue-50/50 hover:shadow-[0_2px_12px_-4px_rgba(37,99,235,0.25)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 before:absolute before:left-0 before:inset-y-0 before:w-1 ${t.edge}`}
                >
                  <span className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${t.icon}`}>
                    <Icon className="w-5 h-5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-1.5">
                      <span className={`text-2xl font-bold font-['Outfit'] tabular-nums leading-none ${t.count}`}>{a.count}</span>
                      <span className="text-sm font-medium text-slate-800 truncate">{a.title}</span>
                    </span>
                    <span className="block text-xs text-slate-500 mt-1 truncate">{a.detail}</span>
                  </span>
                  <span className="shrink-0 inline-flex items-center gap-0.5 text-sm font-medium text-blue-700">
                    <span className="hidden sm:inline">{a.action}</span>
                    <ChevronRight className="w-4 h-4 transition-transform duration-200 ease-out group-hover:translate-x-0.5" />
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* KPI strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-px bg-slate-200 rounded-xl border border-slate-200 overflow-hidden">
        {kpis.map((k, i) => {
          const Body = (
            <>
              <span className="flex items-center gap-1 text-xs font-medium text-slate-500">
                {k.label}
                <InfoTip text={k.info} alignRight={i >= 3} />
              </span>
              <span className="block text-[28px] leading-tight font-bold font-['Outfit'] text-slate-900 tabular-nums mt-1 transition-colors duration-200 ease-out group-hover/kpi:text-blue-700">
                {k.value}
              </span>
              <span className="block text-xs mt-1 tabular-nums">{k.note}</span>
            </>
          );
          return (
            <div key={k.label} className={`group/kpi bg-white px-4 py-3.5 min-w-0 transition-colors duration-200 ease-out hover:bg-blue-50/70 ${i === kpis.length - 1 ? 'col-span-2 lg:col-span-1' : ''}`}>
              {Body}
            </div>
          );
        })}
      </div>

      {/* Footfall chart + live waiting queue */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <Panel
          className="xl:col-span-2"
          title="Visitors by hour"
          subtitle={
            metrics.last7ActiveDays > 0
              ? `Bars are ${periodText}. The marker shows the average over the last ${metrics.last7ActiveDays} open ${metrics.last7ActiveDays === 1 ? 'day' : 'days'}.`
              : `Arrivals ${periodText}, by hour.`
          }
          action={{ label: 'Peak hours', onClick: () => onNavigateTab('peak-hours') }}
        >
          {/* Readout for the hovered/focused hour (defaults to the busiest hour) */}
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 mb-3 min-h-[28px] text-sm" aria-live="polite">
            {shownSlot ? (
              <>
                <span className="font-semibold text-slate-900">
                  {hourLabel(shownHour!)}
                  {shownHour === chart.peakIndex && <span className="ml-1.5 text-xs font-medium text-blue-700">Busiest hour</span>}
                </span>
                <span className="text-slate-700 tabular-nums"><strong className="font-semibold">{shownSlot.visitors}</strong> visitors</span>
                {chart.avg[shownHour!] != null && metrics.last7ActiveDays > 0 && (
                  <span className="text-slate-500 tabular-nums">usual {chart.avg[shownHour!]}</span>
                )}
                {shownSlot.testRides > 0 && <span className="text-slate-500 tabular-nums">{shownSlot.testRides} test rides</span>}
                {shownSlot.booked > 0 && <span className="text-slate-500 tabular-nums">{shownSlot.booked} booked</span>}
              </>
            ) : (
              <span className="text-slate-500">No visitors recorded {periodText} yet.</span>
            )}
          </div>

          <div className="flex gap-2 flex-1 min-h-[13rem]">
            <div className="flex flex-col justify-between pb-6 text-[11px] text-slate-400 tabular-nums text-right w-6 shrink-0 select-none">
              {chart.ticks.map((t) => <span key={t} className="leading-none -translate-y-1/2 first:translate-y-0 last:translate-y-0">{t}</span>)}
            </div>
            <div className="relative flex-1">
              <div className="absolute inset-x-0 top-0 bottom-6 flex flex-col justify-between pointer-events-none">
                {chart.ticks.map((t) => <div key={t} className={`border-t ${t === 0 ? 'border-slate-300' : 'border-slate-100'}`} />)}
              </div>
              <div className="absolute inset-0 flex" onMouseLeave={() => setActiveHour(null)}>
                {chart.data.map((slot, i) => {
                  const h = (slot.visitors / chart.top) * 100;
                  const avgVal = chart.avg[i] || 0;
                  const avgH = (avgVal / chart.top) * 100;
                  const isActive = shownHour === i;
                  return (
                    <button
                      key={i}
                      type="button"
                      onMouseEnter={() => setActiveHour(i)}
                      onFocus={() => setActiveHour(i)}
                      onBlur={() => setActiveHour(null)}
                      aria-label={`${hourLabel(i)}: ${slot.visitors} visitors${metrics.last7ActiveDays > 0 ? `, usually ${avgVal}` : ''}`}
                      className="group relative flex-1 h-full rounded-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600"
                    >
                      {/* Positioned against the button (bottom 1.5rem is the hour label) so heights always resolve */}
                      <span
                        className={`absolute left-[14%] right-[14%] bottom-6 rounded-t-[3px] transition-colors duration-200 ease-out ${
                          isActive ? 'bg-blue-700' : i === chart.peakIndex ? 'bg-blue-600' : 'bg-blue-400 group-hover:bg-blue-500'
                        }`}
                        style={{ height: slot.visitors > 0 ? `max(3px, calc((100% - 1.5rem) * ${h / 100}))` : '0px' }}
                      />
                      {metrics.last7ActiveDays > 0 && avgVal > 0 && (
                        <span
                          className="absolute left-[6%] right-[6%] h-0.5 bg-slate-800 rounded-full"
                          style={{ bottom: `calc(1.5rem + (100% - 1.5rem) * ${avgH / 100})` }}
                        />
                      )}
                      <span className={`absolute bottom-0 inset-x-0 text-[11px] leading-6 tabular-nums ${isActive ? 'text-slate-900 font-semibold' : 'text-slate-500'}`}>
                        {i % 2 === 0 || chart.data.length <= 8 ? hourLabel(i).replace(' ', '') : ''}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="mt-4 grid grid-cols-3 gap-3 border-t border-slate-100 pt-3">
            {dayParts.map((p) => (
              <div key={p.label}>
                <span className="block text-xs text-slate-500">{p.label}</span>
                <span className="text-sm font-semibold text-slate-900 tabular-nums">{p.count}</span>
                <span className="ml-1 text-xs text-slate-500 tabular-nums">{p.pct}%</span>
              </div>
            ))}
          </div>
        </Panel>

        <Panel
          title="Waiting for staff"
          subtitle={
            metrics.currentlyWaitingVisitors.length > 0
              ? `Longest first. Over ${slaMinutes} min is shown in red.`
              : 'Visitors standing on the floor with nobody helping them.'
          }
          action={{ label: 'All visitors', onClick: () => onNavigateTab('visitors') }}
        >
          {metrics.currentlyWaitingVisitors.length > 0 ? (
            <ul className="divide-y divide-slate-100 -mx-1">
              {metrics.currentlyWaitingVisitors.slice(0, 6).map((v) => {
                const over = (v.waitingSeconds || 0) >= slaMinutes * 60;
                return (
                  <li key={v.id} className="flex items-center gap-3 py-2 px-1 rounded-md transition-colors duration-200 ease-out hover:bg-blue-50">
                    <button
                      type="button"
                      onClick={() => setInspectedVisitor(v)}
                      className="w-9 h-11 rounded-md overflow-hidden bg-slate-200 ring-1 ring-slate-300 hover:ring-2 hover:ring-blue-500 shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600"
                      aria-label={`Open photo of ${v.visitorId}`}
                    >
                      {v.avatarUrl ? <img src={v.avatarUrl} alt="" className="w-full h-full object-cover object-top" /> : <User className="w-4 h-4 m-auto text-slate-400" />}
                    </button>
                    <div className="min-w-0 flex-1">
                      <span className="block text-sm font-semibold text-slate-900 tabular-nums">{v.visitorId}</span>
                      <span className="block text-xs text-slate-500 truncate" title={v.zoneEntered || 'Showroom floor'}>In {v.firstSeenTime}</span>
                    </div>
                    <span className={`text-sm font-semibold tabular-nums shrink-0 ${over ? 'text-red-700' : 'text-amber-700'}`}>
                      {v.waitingFormatted}
                    </span>
                    <button
                      type="button"
                      onClick={() => onTagVisitor(v)}
                      className="shrink-0 px-2 py-1 rounded-md text-xs font-medium border border-slate-300 text-slate-700 transition-colors duration-200 hover:border-blue-500 hover:bg-blue-50 hover:text-blue-700 focus-visible:outline-2 focus-visible:outline-blue-600"
                    >
                      Assign
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="h-full min-h-[120px] flex flex-col items-center justify-center text-center rounded-lg bg-emerald-50/60 border border-emerald-100 px-4 py-6">
              <span className="text-sm font-semibold text-emerald-800">Everyone is being helped</span>
              <span className="text-xs text-emerald-700 mt-0.5">Average wait {periodText}: {metrics.avgWaitingFormatted}</span>
            </div>
          )}

          {metrics.breachVisitors.length > 0 && (
            <div className="mt-4 pt-3 border-t border-slate-100">
              <div className="flex items-baseline justify-between mb-2">
                <span className="text-xs font-medium text-slate-700">
                  Waited over {slaMinutes} min {periodText}: {metrics.breachVisitors.length}
                </span>
              </div>
              <div className="flex gap-1.5 overflow-x-auto pb-1">
                {metrics.breachVisitors.slice(0, 10).map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => setInspectedVisitor(v)}
                    title={`${v.visitorId}, waited ${v.waitingFormatted}`}
                    aria-label={`${v.visitorId}, waited ${v.waitingFormatted}`}
                    className="relative w-10 h-12 rounded-md overflow-hidden bg-slate-200 shrink-0 ring-1 ring-red-300 hover:ring-2 hover:ring-red-500 focus-visible:outline-2 focus-visible:outline-blue-600"
                  >
                    {v.avatarUrl ? <img src={v.avatarUrl} alt="" loading="lazy" className="w-full h-full object-cover object-top" /> : <Camera className="w-4 h-4 m-auto text-slate-400" />}
                  </button>
                ))}
              </div>
            </div>
          )}
        </Panel>
      </div>

      {/* Purposes, sales, staff */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Panel
          title="Why people came"
          subtitle={`${metrics.conversion.taggingCoveragePct}% of visits tagged ${periodText}`}
          action={{ label: 'Manage', onClick: () => onNavigateTab('visit-purpose') }}
        >
          {purposes.length > 0 ? (
            <ul className="space-y-1">
              {purposes.map((p) => (
                <li key={p.purpose} className="group/p rounded-md px-1.5 -mx-1.5 py-1 transition-colors duration-200 ease-out hover:bg-blue-50">
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="text-slate-800 truncate transition-colors duration-200 ease-out group-hover/p:text-blue-800">{p.purpose}</span>
                    <span className="tabular-nums text-slate-900 font-semibold shrink-0 ml-2">
                      {p.count}<span className="ml-1.5 text-xs font-normal text-slate-500">{p.percentage}%</span>
                    </span>
                  </div>
                  <div className="mt-1 h-1.5 rounded-full bg-slate-100 overflow-hidden">
                    <div className="h-full rounded-full" style={{ width: `${(p.count / maxPurpose) * 100}%`, backgroundColor: p.color }} />
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyNote text={`No visits tagged ${periodText}.`} action={{ label: 'Tag visitors', onClick: () => onNavigateTab('visit-purpose') }} />
          )}
        </Panel>

        <Panel
          title="Bookings by salesperson"
          subtitle={`Sales visits ${periodText}`}
        >
          {metrics.salespersonConversion.length > 0 ? (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-slate-500 text-left">
                  <th scope="col" className="font-medium pb-1.5">Name</th>
                  <th scope="col" className="font-medium pb-1.5 text-right">Visits</th>
                  <th scope="col" className="font-medium pb-1.5 text-right">Booked</th>
                  <th scope="col" className="font-medium pb-1.5 text-right">Rate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {metrics.salespersonConversion.slice(0, 7).map((row) => (
                  <tr key={row.name} className="transition-colors duration-200 ease-out hover:bg-blue-50">
                    <td className={`py-1.5 pr-2 truncate max-w-[140px] ${row.name === 'Unassigned' ? 'text-slate-400' : 'text-slate-800'}`}>
                      {row.name === 'Unassigned' ? 'Not assigned' : row.name}
                    </td>
                    <td className="py-1.5 text-right tabular-nums text-slate-600">{row.handled}</td>
                    <td className="py-1.5 text-right tabular-nums text-slate-600">{row.booked}</td>
                    <td className="py-1.5 text-right tabular-nums font-semibold text-slate-900">{row.conversionPct}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <EmptyNote text="Bookings appear here once sales visits are tagged with a salesperson and outcome." />
          )}
        </Panel>

        <Panel
          title="Staff today"
          subtitle={`${metrics.employeesOnDuty} of ${metrics.employeesTotal} on duty`}
          action={{ label: 'Attendance', onClick: () => onNavigateTab('attendance') }}
        >
          <div className="grid grid-cols-3 gap-2 mb-3 text-center">
            {[
              { label: 'Present', n: metrics.employeesPresent, c: 'text-emerald-700' },
              { label: 'Late', n: metrics.employeesLate, c: 'text-amber-700' },
              { label: 'Absent or leave', n: metrics.employeesAbsent + metrics.employeesOnLeave, c: 'text-slate-700' },
            ].map((s) => (
              <div key={s.label} className="rounded-lg bg-slate-50 py-2 transition-colors duration-200 ease-out hover:bg-blue-50">
                <span className={`block text-lg font-bold font-['Outfit'] tabular-nums ${s.c}`}>{s.n}</span>
                <span className="block text-[11px] text-slate-500">{s.label}</span>
              </div>
            ))}
          </div>
          <ul className="divide-y divide-slate-100">
            {attendance.slice(0, 5).map((att) => {
              const isLate = att.status === 'Late';
              const onDuty = att.status === 'Present' || isLate;
              return (
                <li key={att.id} className="flex items-center gap-2.5 py-2 px-1.5 -mx-1.5 rounded-md transition-colors duration-200 ease-out hover:bg-blue-50">
                  <span className="relative">
                    <Avatar src={att.avatarUrl} name={att.employeeName} />
                    <span className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-2 ring-white ${onDuty ? (isLate ? 'bg-amber-500' : 'bg-emerald-500') : 'bg-slate-300'}`} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-slate-900 truncate">{att.employeeName}</span>
                    <span className="block text-xs text-slate-500 truncate">
                      {att.checkInTime
                        ? `In ${att.checkInTime}${isLate && att.lateMinutes ? `, ${formatLateDuration(att.lateMinutes)} late` : ''}${att.checkOutTime ? `, out ${att.checkOutTime}` : ''}`
                        : att.status}
                    </span>
                  </div>
                  {att.checkInTime && !att.checkOutTime ? (
                    <button
                      type="button"
                      onClick={() => quickCheckOutEmployee(att.employeeId)}
                      className="shrink-0 px-2 py-1 rounded-md text-xs font-medium border border-slate-300 text-slate-700 transition-colors duration-200 hover:border-blue-500 hover:bg-blue-50 hover:text-blue-700 focus-visible:outline-2 focus-visible:outline-blue-600"
                    >
                      Check out
                    </button>
                  ) : !att.checkInTime ? (
                    <button
                      type="button"
                      onClick={() => quickCheckInEmployee(att.employeeId)}
                      className="shrink-0 px-2 py-1 rounded-md text-xs font-medium bg-emerald-600 text-white hover:bg-emerald-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600"
                    >
                      Check in
                    </button>
                  ) : (
                    <span className="shrink-0 text-xs text-slate-400">Done</span>
                  )}
                </li>
              );
            })}
            {attendance.length === 0 && <li className="py-3 text-sm text-slate-500">No staff records for today.</li>}
          </ul>
        </Panel>
      </div>

      {/* Departments + store hours */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Panel
          className="lg:col-span-2"
          title="Departments"
          subtitle="Visitors who went into each area, and who is there right now"
        >
          {sectionKeys.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2">
              {sectionKeys.map((key) => {
                const dept = (departments || []).find((d) => d.id.toLowerCase() === key.toLowerCase());
                const name = dept?.name || key.replace(/_/g, ' ');
                const visits = metrics.sectionCounts?.[key] || 0;
                const now = metrics.sectionOccupancy?.[key] || 0;
                return (
                  <div key={key} className="rounded-lg border border-slate-200 px-3 py-2.5 flex items-center justify-between gap-2 transition-colors duration-200 ease-out hover:border-blue-400 hover:bg-blue-50/60">
                    <div className="min-w-0">
                      <span className="block text-sm font-medium text-slate-800 truncate capitalize">{name}</span>
                      <span className="block text-xs text-slate-500 tabular-nums">{visits} {visits === 1 ? 'visitor' : 'visitors'} {periodText}</span>
                    </div>
                    <span className={`shrink-0 text-xs font-semibold tabular-nums px-2 py-0.5 rounded-md ${now > 0 ? 'bg-blue-50 text-blue-800' : 'bg-slate-100 text-slate-500'}`}>
                      {now} now
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <EmptyNote text="No departments set up yet." action={{ label: 'Set up departments', onClick: () => onNavigateTab('settings') }} />
          )}

          {staffDepartmentDwell && Object.keys(staffDepartmentDwell).length > 0 && (
            <div className="mt-3 pt-3 border-t border-slate-100">
              <span className="block text-xs font-medium text-slate-500 mb-1.5">Staff at their desks</span>
              <ul className="flex flex-wrap gap-1.5">
                {Object.entries(staffDepartmentDwell).map(([id, s]) => (
                  <li key={id} className="text-xs rounded-md bg-slate-100 px-2 py-1 text-slate-700 transition-colors duration-200 ease-out hover:bg-blue-100 hover:text-blue-900">
                    <span className="font-medium text-slate-900">{s.name}</span> in {s.department_name}, {s.dwell_formatted}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Panel>

        <Panel
          title="Opening hours"
          action={{ label: 'Edit', onClick: () => onNavigateTab('settings') }}
        >
          <dl className="grid grid-cols-2 gap-x-1 gap-y-1 text-sm [&>div]:rounded-md [&>div]:px-2 [&>div]:py-1.5 [&>div]:transition-colors [&>div]:duration-200 [&>div:hover]:bg-blue-50">
            <div>
              <dt className="text-xs text-slate-500">Opens</dt>
              <dd className="font-semibold text-slate-900 tabular-nums">{to12h(storeHours.openingTime)}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Closes</dt>
              <dd className="font-semibold text-slate-900 tabular-nums">{to12h(storeHours.closingTime)}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">First visitor today</dt>
              <dd className="font-semibold text-slate-900 tabular-nums">{storeHours.actualFirstEntryToday || <span className="text-slate-400 font-normal">None yet</span>}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Last exit today</dt>
              <dd className="font-semibold text-slate-900 tabular-nums">{storeHours.actualLastExitToday || <span className="text-slate-400 font-normal">None yet</span>}</dd>
            </div>
          </dl>
          <p className="mt-3 pt-3 border-t border-slate-100 text-xs text-slate-500">
            Open {formatMinutes(openMinutes)} a day, {storeHours.timezone || 'IST'}.
          </p>
        </Panel>
      </div>

      {/* Latest visitors */}
      <Panel
        title="Latest visitors"
        subtitle="Tag each visit with a purpose and salesperson so bookings are counted."
        action={{ label: 'All visitors', onClick: () => onNavigateTab('visitors') }}
      >
        <div className="overflow-x-auto -mx-4">
          <table className="w-full min-w-[640px] text-sm text-left">
            <thead className="text-xs text-slate-500 border-y border-slate-100 bg-slate-50">
              <tr>
                <th scope="col" className="py-2 pl-4 pr-3 font-medium">Visitor</th>
                <th scope="col" className="py-2 px-3 font-medium">Status</th>
                <th scope="col" className="py-2 px-3 font-medium">Purpose</th>
                <th scope="col" className="py-2 px-3 font-medium">Staff</th>
                <th scope="col" className="py-2 px-3 font-medium text-right">Time inside</th>
                <th scope="col" className="py-2 pl-3 pr-4"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {latestVisitors.map((v) => (
                <tr key={v.id} className="transition-colors duration-200 ease-out hover:bg-blue-50/70">
                  <td className="py-2 pl-4 pr-3">
                    <div className="flex items-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => setInspectedVisitor(v)}
                        className="w-8 h-10 rounded-md overflow-hidden bg-slate-200 ring-1 ring-slate-300 hover:ring-2 hover:ring-blue-500 shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600"
                        aria-label={`Open photo of ${v.visitorId}`}
                      >
                        {v.avatarUrl ? <img src={v.avatarUrl} alt="" loading="lazy" className="w-full h-full object-cover object-top" /> : <User className="w-4 h-4 m-auto text-slate-400" />}
                      </button>
                      <div>
                        <span className="block font-semibold text-slate-900 tabular-nums">{v.visitorId}</span>
                        <span className="block text-xs text-slate-500 tabular-nums">In {v.firstSeenTime}</span>
                      </div>
                    </div>
                  </td>
                  <td className="py-2 px-3 text-slate-700 tabular-nums">
                    {v.exitTime ? `Left ${v.exitTime}` : (
                      <span className="inline-flex items-center gap-1.5"><span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />Inside</span>
                    )}
                  </td>
                  <td className="py-2 px-3">
                    {v.visitPurpose ? (
                      <span className="inline-flex items-center gap-1.5 text-slate-800">
                        <span className="w-2 h-2 rounded-full" style={{ backgroundColor: purposeColorMap[v.visitPurpose] || '#94a3b8' }} />
                        {v.visitPurpose}
                      </span>
                    ) : (
                      <span className="text-slate-400">Not tagged</span>
                    )}
                  </td>
                  <td className="py-2 px-3 text-slate-700">{v.assignedSalesperson || <span className="text-slate-400">Not assigned</span>}</td>
                  <td className="py-2 px-3 text-right tabular-nums text-slate-700">{formatMinutes(v.durationMinutes)}</td>
                  <td className="py-2 pl-3 pr-4 text-right">
                    <button
                      type="button"
                      onClick={() => onTagVisitor(v)}
                      className={`px-2.5 py-1 rounded-md text-sm font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                        v.visitPurpose
                          ? 'border border-slate-300 text-slate-700 transition-colors duration-200 hover:border-blue-500 hover:bg-blue-50 hover:text-blue-700'
                          : 'bg-blue-600 text-white hover:bg-blue-700'
                      }`}
                    >
                      {v.visitPurpose ? 'Edit' : 'Tag'}
                    </button>
                  </td>
                </tr>
              ))}
              {latestVisitors.length === 0 && (
                <tr><td colSpan={6} className="py-8 text-center text-sm text-slate-500">No visitors recorded yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Panel>

      {/* Visitor photo */}
      {inspectedVisitor && (
        <div
          onClick={(e) => { if (e.target === e.currentTarget) setInspectedVisitor(null); }}
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/70 animate-fadeIn"
        >
          <div role="dialog" aria-modal="true" aria-label={`Visitor ${inspectedVisitor.visitorId}`} className="bg-white rounded-2xl max-w-md w-full max-h-[92vh] flex flex-col shadow-2xl overflow-hidden animate-scaleUp">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="font-semibold text-slate-900 font-['Outfit']">{inspectedVisitor.visitorId}</h3>
                <p className="text-xs text-slate-500 tabular-nums">
                  {inspectedVisitor.date ? `${inspectedVisitor.date}, ` : ''}arrived {inspectedVisitor.firstSeenTime}
                  {inspectedVisitor.cameraSource ? `, ${inspectedVisitor.cameraSource}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectedVisitor(null)}
                className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-3 overflow-y-auto">
              <div className="rounded-xl overflow-hidden bg-slate-900 flex items-center justify-center h-72 max-h-[45vh]">
                {inspectedVisitor.avatarUrl ? (
                  <img src={inspectedVisitor.avatarUrl} alt={`Entry photo of ${inspectedVisitor.visitorId}`} className="w-full h-full object-contain" />
                ) : (
                  <span className="text-sm text-slate-400 flex flex-col items-center gap-2"><Camera className="w-8 h-8" />No photo captured</span>
                )}
              </div>

              {(inspectedVisitor.waitingSeconds || 0) >= slaMinutes * 60 && (
                <p className="text-sm text-red-800 bg-red-50 rounded-lg px-3 py-2">
                  Waited {inspectedVisitor.waitingFormatted} before anyone helped, over the {slaMinutes} min limit.
                </p>
              )}

              <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-sm">
                <div>
                  <dt className="text-xs text-slate-500">Status</dt>
                  <dd className="text-slate-900">{inspectedVisitor.exitTime ? `Left ${inspectedVisitor.exitTime}` : 'Inside'}, {formatMinutes(inspectedVisitor.durationMinutes)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Recognition</dt>
                  <dd className="text-slate-900">
                    {inspectedVisitor.confidenceScore != null
                      ? `Returning, ${Math.round(inspectedVisitor.confidenceScore * 100)}% match`
                      : 'First visit'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Purpose</dt>
                  <dd className="text-slate-900">{inspectedVisitor.visitPurpose || <span className="text-slate-400">Not tagged</span>}</dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Staff</dt>
                  <dd className="text-slate-900">{inspectedVisitor.assignedSalesperson || <span className="text-slate-400">Not assigned</span>}</dd>
                </div>
              </dl>

              {(inspectedVisitor.customerName || inspectedVisitor.customerPhone) && (
                <div className="text-sm">
                  <span className="block text-xs text-slate-500">Customer</span>
                  <p className="text-slate-800">
                    {[inspectedVisitor.customerName, inspectedVisitor.customerPhone].filter(Boolean).join(' · ')}
                  </p>
                </div>
              )}

              {inspectedVisitor.staffNotes && (
                <div className="text-sm">
                  <span className="block text-xs text-slate-500">Staff notes</span>
                  <p className="text-slate-800">{inspectedVisitor.staffNotes}</p>
                </div>
              )}
            </div>

            <div className="px-4 py-3 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setInspectedVisitor(null)}
                className="px-3.5 py-2 rounded-lg text-sm font-medium border border-slate-300 text-slate-700 transition-colors duration-200 hover:border-blue-500 hover:bg-blue-50 hover:text-blue-700"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => { const t = inspectedVisitor; setInspectedVisitor(null); onTagVisitor(t); }}
                className="px-3.5 py-2 rounded-lg text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 inline-flex items-center gap-1.5"
              >
                <Tags className="w-4 h-4" />
                Edit purpose and staff
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

const EmptyNote: React.FC<{ text: string; action?: { label: string; onClick: () => void } }> = ({ text, action }) => (
  <div className="rounded-lg border border-dashed border-slate-200 px-4 py-6 text-center">
    <p className="text-sm text-slate-500">{text}</p>
    {action && (
      <button
        type="button"
        onClick={action.onClick}
        className="mt-2 text-sm font-medium text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-blue-600 rounded"
      >
        {action.label}
      </button>
    )}
  </div>
);
