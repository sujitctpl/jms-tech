import React, { useEffect, useMemo, useState } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { useAuth } from '../../context/AuthContext';
import type { AttendanceRecord } from '../../types';
import { Archive, CheckCircle2, Clock, Download, FileSpreadsheet, RefreshCw, TrendingUp, Users } from 'lucide-react';
import { FASTAPI_BASE_URL } from '../../config/env';
import { downloadCsv } from '../../utils/csv';
import { PageTitle } from '../layout/PageTitle';
import { PeriodPicker, usePeriodFilter } from '../layout/PeriodPicker';
import { HeaderActions } from '../layout/HeaderActions';

const T = 'transition-[border-color,background-color,box-shadow,color] duration-200 ease-out';

const istDateStr = (offsetDays = 0) => {
  const d = new Date();
  if (offsetDays !== 0) d.setDate(d.getDate() + offsetDays);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
};

export const ReportsView: React.FC = () => {
  const { exportVisitorsCSV, exportAttendanceCSV, getMetricsForPeriod, attendance, fetchAttendanceForRange } = useShowroom();
  const { dateFilter, setDateFilter, customDateRange, setCustomDateRange } = usePeriodFilter();
  const metrics = useMemo(
    () => getMetricsForPeriod(dateFilter, customDateRange),
    [getMetricsForPeriod, dateFilter, customDateRange],
  );

  const [fetchedAttendance, setFetchedAttendance] = useState<AttendanceRecord[] | null>(null);
  const [isLoadingAttendance, setIsLoadingAttendance] = useState(false);
  useEffect(() => {
    let cancelled = false;
    if (dateFilter === 'today') {
      setFetchedAttendance(null);
      setIsLoadingAttendance(false);
      return;
    }
    setIsLoadingAttendance(true);
    const load = async () => {
      try {
        const todayStr = istDateStr(0);
        let rows: AttendanceRecord[] = [];
        if (dateFilter === 'yesterday') {
          rows = await fetchAttendanceForRange({ date: istDateStr(-1) });
        } else if (dateFilter === 'last7' || dateFilter === 'last30') {
          const startStr = istDateStr(dateFilter === 'last7' ? -6 : -29);
          rows = await fetchAttendanceForRange({ startDate: startStr, endDate: todayStr });
        } else if (dateFilter === 'custom') {
          const { start, end } = customDateRange;
          if (start && end) {
            rows = await fetchAttendanceForRange({
              startDate: start,
              endDate: end,
            });
          }
        }
        if (!cancelled) setFetchedAttendance(rows);
      } finally {
        if (!cancelled) setIsLoadingAttendance(false);
      }
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [dateFilter, customDateRange.start, customDateRange.end, fetchAttendanceForRange]);

  const scopedAttendance = dateFilter === 'today' ? attendance : (fetchedAttendance ?? []);
  const { hasPermission } = useAuth();
  const canExport = hasPermission('export_reports');

  const [downloaded, setDownloaded] = useState<string | null>(null);
  const [isExportingVisitors, setIsExportingVisitors] = useState(false);

  interface ArchiveFile {
    name: string;
    kind: 'visitors' | 'attendance' | 'summary';
    size_bytes: number;
    download_url: string;
  }
  interface ArchiveDay {
    date: string;
    files: ArchiveFile[];
  }
  const [archives, setArchives] = useState<ArchiveDay[]>([]);
  const [scheduledTime, setScheduledTime] = useState<string>('18:35');
  const [isGeneratingArchive, setIsGeneratingArchive] = useState(false);

  const loadArchives = React.useCallback(async () => {
    try {
      const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/reports/archives`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.scheduled_time) setScheduledTime(data.scheduled_time);
      if (Array.isArray(data.archives)) setArchives(data.archives);
    } catch {
      // Backend offline or unreachable
    }
  }, []);

  useEffect(() => {
    loadArchives();
  }, [loadArchives]);

  const handleGenerateArchiveNow = async () => {
    setIsGeneratingArchive(true);
    try {
      const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/reports/archives/generate`, { method: 'POST' });
      if (res.ok) {
        const info = await res.json();
        await loadArchives();
        flash(`Saved closing archive for ${info.date} (${info.visitors_count} visits, ${info.attendance_count} attendance).`);
      }
    } finally {
      setIsGeneratingArchive(false);
    }
  };
  const flashTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const flash = (msg: string) => {
    setDownloaded(msg);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setDownloaded(null), 3000);
  };
  useEffect(() => () => { if (flashTimerRef.current) clearTimeout(flashTimerRef.current); }, []);

  const periodName =
    dateFilter === 'yesterday' ? 'Yesterday'
    : dateFilter === 'last7' ? 'Last 7 days'
    : dateFilter === 'last30' ? 'Last 30 days'
    : dateFilter === 'custom' ? `${customDateRange.start || '…'} to ${customDateRange.end || '…'}`
    : 'Today';

  const periodSlug =
    dateFilter === 'yesterday' ? `Yesterday_${istDateStr(-1)}`
    : dateFilter === 'last7' ? `Last7Days_${istDateStr(-6)}_to_${istDateStr(0)}`
    : dateFilter === 'last30' ? `Last30Days_${istDateStr(-29)}_to_${istDateStr(0)}`
    : dateFilter === 'custom' ? `${customDateRange.start || 'start'}_to_${customDateRange.end || istDateStr(0)}`
    : `Today_${istDateStr(0)}`;

  const attSummary = useMemo(() => {
    let present = 0;
    let late = 0;
    let absent = 0;
    let onLeave = 0;
    for (const a of scopedAttendance) {
      if (a.status === 'Present') present++;
      else if (a.status === 'Late') late++;
      else if (a.status === 'Absent') absent++;
      else if (a.status === 'On Leave') onLeave++;
    }
    return {
      present,
      late,
      absent,
      onLeave,
      onDuty: present + late,
      absentOrLeave: absent + onLeave,
    };
  }, [scopedAttendance]);

  const downloadSummary = () => {
    const headers = ['Metric', 'Value', 'Context'];
    const rows = [
      ['Report date (IST)', istDateStr(0), 'Showroom summary'],
      ['Period', periodName, 'Every figure below covers this period'],
      ['Visitors', metrics.totalVisitors, 'Counted at the entry line, staff excluded'],
      ['Busiest hour', metrics.busiestHourCount > 0 ? metrics.busiestHour : 'None yet', `${metrics.busiestHourCount} visitors in that hour`],
      ['Average visit', `${metrics.avgDurationMinutes} min`, 'Visits that have ended'],
      ['Median visit', `${metrics.medianDurationMinutes} min`, 'Middle of all visit lengths'],
      ['Average wait time', metrics.avgWaitingFormatted, 'Time before a visitor is attended'],
      ['Waiting SLA breaches', metrics.waitingBreachCount, `${metrics.slaCompliancePct}% SLA compliance`],
      ['Staff present', `${metrics.employeesPresent} / ${metrics.employeesTotal}`, 'Floor staff on duty'],
      ['Visits without a purpose', metrics.untaggedCount, 'Not yet tagged'],
      ['Booking rate', `${metrics.conversion.conversionPct}%`, `${metrics.conversion.booked} of ${metrics.conversion.salesVisitors} sales visits booked (same visit)`],
      ['Tagged visits', `${metrics.conversion.taggingCoveragePct}%`, 'Visits tagged with a purpose'],
      ['Follow-ups pending', metrics.conversion.followUp, 'Sales visits marked Follow-up'],
      ...metrics.purposeDistribution.map((p) => [
        `Purpose: ${p.purpose}`,
        p.count,
        `${p.percentage}% of tagged visits`,
      ]),
      ...metrics.salespersonConversion.map((r) => [
        `Booking rate: ${r.name}`,
        `${r.conversionPct}%`,
        `${r.booked} of ${r.handled} sales visits booked`,
      ]),
    ];
    downloadCsv(`Showroom_Summary_${periodSlug}.csv`, headers, rows);
    flash('Summary downloaded.');
  };

  const cards: {
    key: string; icon: React.ElementType; title: string; description: string;
    stats: { label: string; value: React.ReactNode; tone?: string }[];
    button: string; formatLabel: string; disabled?: boolean; onClick: () => void;
  }[] = [
    {
      key: 'visitors',
      icon: Users,
      title: 'Visitors',
      description: 'Every visit with embedded entry/exit photos, times, purpose, salesperson and notes.',
      stats: [
        { label: 'Visits', value: metrics.totalVisitors },
        { label: 'Tagged with a purpose', value: metrics.taggedCount, tone: 'text-emerald-700' },
        { label: 'Not tagged', value: metrics.untaggedCount, tone: metrics.untaggedCount > 0 ? 'text-amber-700' : undefined },
      ],
      button: !canExport ? 'Export permission required' : isExportingVisitors ? 'Building Excel with photos…' : 'Download visitors (Excel)',
      formatLabel: `${periodName}, Excel (.xlsx with embedded photos)`,
      disabled: !canExport || isExportingVisitors,
      onClick: async () => {
        setIsExportingVisitors(true);
        try {
          const res = await exportVisitorsCSV(dateFilter, customDateRange);
          const skipped = res.failedImages > 0 ? `, ${res.failedImages} unavailable` : '';
          flash(`Visitors Excel downloaded (${res.totalVisitors} visits, ${res.savedImages} photos embedded${skipped}).`);
        } finally {
          setIsExportingVisitors(false);
        }
      },
    },
    {
      key: 'attendance',
      icon: Clock,
      title: 'Staff attendance',
      description: 'Check-in and check-out times, hours worked, how each check-in was confirmed, and department.',
      stats: [
        { label: 'Records', value: isLoadingAttendance ? 'Loading…' : scopedAttendance.length },
        { label: 'Present or late', value: isLoadingAttendance ? '—' : attSummary.onDuty, tone: 'text-emerald-700' },
        { label: 'Absent or on leave', value: isLoadingAttendance ? '—' : attSummary.absentOrLeave, tone: attSummary.absentOrLeave > 0 ? 'text-red-700' : undefined },
      ],
      button: !canExport ? 'Export permission required' : isLoadingAttendance ? 'Loading attendance…' : 'Download attendance',
      formatLabel: `${periodName}, CSV`,
      disabled: !canExport || isLoadingAttendance,
      onClick: () => { exportAttendanceCSV(scopedAttendance, periodSlug); flash('Attendance file downloaded.'); },
    },
    {
      key: 'summary',
      icon: TrendingUp,
      title: 'Summary',
      description: 'One page of key numbers: visitors, busiest hour, visit length, bookings and booking rate by salesperson.',
      stats: [
        { label: 'Busiest hour', value: metrics.busiestHourCount > 0 ? metrics.busiestHour : 'None yet' },
        { label: 'Visitors that hour', value: metrics.busiestHourCount },
        { label: 'Average visit', value: `${metrics.avgDurationMinutes} min` },
      ],
      button: !canExport ? 'Export permission required' : 'Download summary',
      formatLabel: `${periodName}, CSV`,
      disabled: !canExport,
      onClick: downloadSummary,
    },
  ];

  return (
    <div className="space-y-3 pb-6">
      <div className="page-header flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <PageTitle icon={FileSpreadsheet} title="Reports & Export" />
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <PeriodPicker
            dateFilter={dateFilter}
            setDateFilter={setDateFilter}
            customDateRange={customDateRange}
            setCustomDateRange={setCustomDateRange}
          />
          <HeaderActions className="hidden lg:flex" />
        </div>
      </div>

      {downloaded && (
        <div role="status" className="px-4 py-2.5 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-sm flex items-center gap-2 animate-fadeIn">
          <CheckCircle2 className="w-4 h-4 text-emerald-600" />
          {downloaded}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {cards.map((c) => {
          const Icon = c.icon;
          return (
            <section
              key={c.key}
              className={`group bg-white rounded-xl border border-slate-200 p-4 flex flex-col ${T} hover:border-blue-400 hover:shadow-[0_4px_20px_-8px_rgba(37,99,235,0.3)]`}
            >
              <div className="flex items-center gap-3">
                <span className={`w-9 h-9 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center shrink-0 ${T} group-hover:bg-blue-600 group-hover:text-white`}>
                  <Icon className="w-4 h-4" />
                </span>
                <h2 className="text-base font-semibold text-slate-900 font-['Outfit']">{c.title}</h2>
              </div>
              <p className="mt-2.5 text-sm text-slate-500 leading-relaxed md:min-h-[3.5rem]">{c.description}</p>

              <dl className="mt-3 rounded-lg border border-slate-200 divide-y divide-slate-100 text-sm">
                {c.stats.map((s) => (
                  <div key={s.label} className={`flex items-center justify-between gap-3 px-3 py-1.5 ${T} hover:bg-blue-50/60`}>
                    <dt className="text-slate-600">{s.label}</dt>
                    <dd className={`font-semibold tabular-nums text-right ${s.tone || 'text-slate-900'}`}>{s.value}</dd>
                  </div>
                ))}
              </dl>

              <div className="flex-1 min-h-4" />
              <button
                type="button"
                disabled={c.disabled}
                onClick={c.onClick}
                className={`w-full py-2 px-4 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 disabled:cursor-not-allowed text-white text-sm font-semibold flex items-center justify-center gap-2 ${T} focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600`}
              >
                <Download className="w-4 h-4" />
                {c.button}
              </button>
              <span className="mt-1.5 text-xs text-slate-400 text-center">{c.formatLabel}</span>
            </section>
          );
        })}
      </div>

      {/* Report Preview */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <section className={`bg-white rounded-xl border border-slate-200 p-4 ${T} hover:border-blue-300`}>
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-100">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 font-['Outfit']">Summary preview</h2>
              <p className="text-xs text-slate-500">Key metrics included in the {periodName.toLowerCase()} summary CSV</p>
            </div>
            <span className="text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded-md">
              {periodName}
            </span>
          </div>
          <dl className="mt-2 divide-y divide-slate-100 text-sm">
            {[
              { label: 'Total visitors', value: metrics.totalVisitors, note: 'Counted at entry line' },
              { label: 'Busiest hour', value: metrics.busiestHourCount > 0 ? metrics.busiestHour : 'None yet', note: `${metrics.busiestHourCount} visitors` },
              { label: 'Average / Median visit', value: `${metrics.avgDurationMinutes} min / ${metrics.medianDurationMinutes} min`, note: 'Completed visits' },
              { label: 'Tagged visits', value: `${metrics.conversion.taggingCoveragePct}%`, note: `${metrics.taggedCount} tagged, ${metrics.untaggedCount} untagged` },
              { label: 'Booking rate', value: `${metrics.conversion.conversionPct}%`, note: `${metrics.conversion.booked} of ${metrics.conversion.salesVisitors} sales visits` },
              { label: 'Follow-ups pending', value: metrics.conversion.followUp, note: 'Sales visits marked Follow-up' },
            ].map((row) => (
              <div key={row.label} className={`flex items-center justify-between gap-3 py-2 px-1.5 -mx-1.5 rounded-md ${T} hover:bg-blue-50/70`}>
                <dt className="min-w-0">
                  <span className="block text-slate-800 font-medium">{row.label}</span>
                  <span className="block text-xs text-slate-400">{row.note}</span>
                </dt>
                <dd className="font-semibold tabular-nums text-slate-900 shrink-0">{row.value}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className={`bg-white rounded-xl border border-slate-200 p-4 flex flex-col ${T} hover:border-blue-300`}>
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-100">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 font-['Outfit']">Sales &amp; attendance breakdown</h2>
              <p className="text-xs text-slate-500">Staff conversion and attendance records for {periodName.toLowerCase()}</p>
            </div>
          </div>

          <div className="mt-3 grid grid-cols-4 gap-2 text-center">
            {[
              { label: 'Present', value: attSummary.present, tone: 'text-emerald-700' },
              { label: 'Late', value: attSummary.late, tone: 'text-amber-700' },
              { label: 'Absent', value: attSummary.absent, tone: 'text-red-700' },
              { label: 'On Leave', value: attSummary.onLeave, tone: 'text-slate-700' },
            ].map((s) => (
              <div key={s.label} className={`rounded-lg bg-slate-50 border border-slate-100 py-2 px-1 ${T} hover:bg-blue-50 hover:border-blue-200`}>
                <span className={`block text-base font-bold font-['Outfit'] tabular-nums ${s.tone}`}>{s.value}</span>
                <span className="block text-[11px] text-slate-500">{s.label}</span>
              </div>
            ))}
          </div>

          <div className="mt-3 flex-1">
            {metrics.salespersonConversion.length > 0 ? (
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-xs text-slate-500 text-left border-b border-slate-100">
                    <th scope="col" className="font-medium pb-1.5">Salesperson</th>
                    <th scope="col" className="font-medium pb-1.5 text-right">Visits</th>
                    <th scope="col" className="font-medium pb-1.5 text-right">Booked</th>
                    <th scope="col" className="font-medium pb-1.5 text-right">Rate</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {metrics.salespersonConversion.slice(0, 5).map((row) => (
                    <tr key={row.name} className={`${T} hover:bg-blue-50/70`}>
                      <td className={`py-1.5 pr-2 truncate max-w-[160px] ${row.name === 'Unassigned' ? 'text-slate-400' : 'text-slate-800'}`}>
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
              <div className="h-full min-h-[110px] flex items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50/60 px-4 py-4 text-center text-xs text-slate-500">
                Salesperson booking rates will appear here once sales visits are tagged with a salesperson and outcome.
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Automated Closing-Hour Archives */}
      <section className={`bg-white rounded-xl border border-slate-200 p-4 ${T} hover:border-blue-300`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
              <Archive className="w-4 h-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-slate-900 font-['Outfit']">
                Automated closing-hour archives
              </h2>
              <p className="text-xs text-slate-500">
                Auto-saved daily on the server at <span className="font-semibold text-slate-700">{scheduledTime} IST</span> (5 min after store closing), including embedded visitor photos.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isGeneratingArchive}
            onClick={handleGenerateArchiveNow}
            className={`px-3 py-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 disabled:opacity-60 text-blue-700 text-xs font-semibold flex items-center gap-1.5 shrink-0 ${T}`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isGeneratingArchive ? 'animate-spin' : ''}`} />
            {isGeneratingArchive ? 'Saving archive…' : "Save today's archive now"}
          </button>
        </div>

        {archives.length > 0 ? (
          <div className="mt-3 divide-y divide-slate-100">
            {archives.slice(0, 14).map((day) => (
              <div key={day.date} className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <span className="text-sm font-medium text-slate-800 tabular-nums">{day.date}</span>
                <div className="flex flex-wrap items-center gap-2">
                  {day.files.map((f) => (
                    <a
                      key={f.name}
                      href={`${FASTAPI_BASE_URL}${f.download_url}`}
                      download={f.name}
                      className={`px-2.5 py-1 rounded-md border border-slate-200 bg-slate-50 hover:bg-blue-50 hover:border-blue-300 text-xs font-medium text-slate-700 hover:text-blue-700 flex items-center gap-1.5 ${T}`}
                    >
                      <Download className="w-3 h-3" />
                      {f.kind === 'visitors' ? 'Visitors (.xlsx)' : f.kind === 'attendance' ? 'Attendance (.csv)' : 'Summary (.csv)'}
                    </a>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-3 text-xs text-slate-500">
            No archived reports yet. Reports will appear here automatically after {scheduledTime} IST, or click &ldquo;Save today&apos;s archive now&rdquo; to generate one immediately.
          </p>
        )}
      </section>
    </div>
  );
};
