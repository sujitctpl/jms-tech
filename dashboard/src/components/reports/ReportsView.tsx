import React, { useState } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { CheckCircle2, Clock, Download, FileSpreadsheet, TrendingUp, Users } from 'lucide-react';
import { downloadCsv } from '../../utils/csv';
import { PageTitle } from '../layout/PageTitle';
import { PeriodPicker } from '../layout/PeriodPicker';

const T = 'transition-[border-color,background-color,box-shadow,color] duration-200 ease-out';

export const ReportsView: React.FC = () => {
  const { exportVisitorsCSV, exportAttendanceCSV, metrics, dateFilter, customDateRange, scopedAttendance } = useShowroom();

  const [downloaded, setDownloaded] = useState<string | null>(null);
  const flash = (msg: string) => { setDownloaded(msg); setTimeout(() => setDownloaded(null), 3000); };

  const periodName =
    dateFilter === 'yesterday' ? 'Yesterday'
    : dateFilter === 'last7' ? 'Last 7 days'
    : dateFilter === 'last30' ? 'Last 30 days'
    : dateFilter === 'custom' ? `${customDateRange.start || '…'} to ${customDateRange.end || '…'}`
    : 'Today';

  const onDuty = scopedAttendance.filter((a) => a.status === 'Present' || a.status === 'Late').length;
  const absentOrLeave = scopedAttendance.filter((a) => a.status === 'Absent' || a.status === 'On Leave').length;

  const downloadSummary = () => {
    const headers = ['Metric', 'Value', 'Context'];
    const rows = [
      ['Report date', new Date().toLocaleDateString(), 'Showroom summary'],
      ['Period', periodName, 'Every figure below covers this period'],
      ['Visitors', metrics.totalVisitors, 'Counted at the entry line, staff excluded'],
      ['Busiest hour', metrics.busiestHour, `${metrics.busiestHourCount} visitors in that hour`],
      ['Average visit', `${metrics.avgDurationMinutes} min`, 'Visits that have ended'],
      ['Median visit', `${metrics.medianDurationMinutes} min`, 'Middle of all visit lengths'],
      ['Staff present', `${metrics.employeesPresent} / ${metrics.employeesTotal}`, 'Floor staff on duty'],
      ['Visits without a purpose', metrics.untaggedCount, 'Not yet tagged'],
      ['Booking rate', `${metrics.conversion.conversionPct}%`, `${metrics.conversion.booked} of ${metrics.conversion.salesVisitors} sales visits booked (same visit)`],
      ['Tagged visits', `${metrics.conversion.taggingCoveragePct}%`, 'Visits tagged with a purpose'],
      ['Follow-ups pending', metrics.conversion.followUp, 'Sales visits marked Follow-up'],
      ...metrics.salespersonConversion.map((r) => [
        `Booking rate: ${r.name}`,
        `${r.conversionPct}%`,
        `${r.booked} of ${r.handled} sales visits booked`,
      ]),
    ];
    downloadCsv(`Showroom_Summary_${new Date().toISOString().split('T')[0]}.csv`, headers, rows);
    flash('Summary downloaded.');
  };

  const cards: {
    key: string; icon: React.ElementType; title: string; description: string;
    stats: { label: string; value: React.ReactNode; tone?: string }[];
    button: string; onClick: () => void;
  }[] = [
    {
      key: 'visitors',
      icon: Users,
      title: 'Visitors',
      description: 'Every visit with entry and exit times, time inside, purpose, salesperson and notes.',
      stats: [
        { label: 'Visits', value: metrics.totalVisitors },
        { label: 'Tagged with a purpose', value: metrics.taggedCount, tone: 'text-emerald-700' },
        { label: 'Not tagged', value: metrics.untaggedCount, tone: metrics.untaggedCount > 0 ? 'text-amber-700' : undefined },
      ],
      button: 'Download visitors',
      onClick: () => { exportVisitorsCSV(); flash('Visitors file downloaded.'); },
    },
    {
      key: 'attendance',
      icon: Clock,
      title: 'Staff attendance',
      description: 'Check-in and check-out times, hours worked, how each check-in was confirmed, and department.',
      stats: [
        { label: 'Records', value: scopedAttendance.length },
        { label: 'Present or late', value: onDuty, tone: 'text-emerald-700' },
        { label: 'Absent or on leave', value: absentOrLeave, tone: absentOrLeave > 0 ? 'text-red-700' : undefined },
      ],
      button: 'Download attendance',
      onClick: () => { exportAttendanceCSV(); flash('Attendance file downloaded.'); },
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
      button: 'Download summary',
      onClick: downloadSummary,
    },
  ];

  return (
    <div className="space-y-4 pb-12">
      <div className="page-header flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <PageTitle icon={FileSpreadsheet} title="Reports" subtitle={`CSV files for ${dateFilter === 'custom' ? periodName : periodName.toLowerCase()}`} />
        <PeriodPicker />
      </div>

      {downloaded && (
        <div role="status" className="px-4 py-2.5 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-sm flex items-center gap-2 animate-fadeIn">
          <CheckCircle2 className="w-4 h-4 text-emerald-600" />
          {downloaded}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {cards.map((c) => {
          const Icon = c.icon;
          return (
            <section
              key={c.key}
              className={`group bg-white rounded-xl border border-slate-200 p-5 flex flex-col ${T} hover:border-blue-400 hover:shadow-[0_4px_20px_-8px_rgba(37,99,235,0.3)]`}
            >
              <div className="flex items-center gap-3">
                <span className={`w-10 h-10 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center shrink-0 ${T} group-hover:bg-blue-600 group-hover:text-white`}>
                  <Icon className="w-5 h-5" />
                </span>
                <h2 className="text-lg font-semibold text-slate-900 font-['Outfit']">{c.title}</h2>
              </div>
              <p className="mt-3 text-sm text-slate-500 leading-relaxed md:min-h-[4.9rem]">{c.description}</p>

              <dl className="mt-4 rounded-lg border border-slate-200 divide-y divide-slate-100 text-sm">
                {c.stats.map((s) => (
                  <div key={s.label} className={`flex items-center justify-between gap-3 px-3.5 py-2 ${T} hover:bg-blue-50/60`}>
                    <dt className="text-slate-600">{s.label}</dt>
                    <dd className={`font-semibold tabular-nums text-right ${s.tone || 'text-slate-900'}`}>{s.value}</dd>
                  </div>
                ))}
              </dl>

              <div className="flex-1 min-h-5" />
              <button
                type="button"
                onClick={c.onClick}
                className={`w-full py-2.5 px-4 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold flex items-center justify-center gap-2 ${T} focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600`}
              >
                <Download className="w-4 h-4" />
                {c.button}
              </button>
              <span className="mt-2 text-xs text-slate-400 text-center">{periodName}, CSV</span>
            </section>
          );
        })}
      </div>
    </div>
  );
};
