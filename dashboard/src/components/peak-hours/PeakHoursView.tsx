import React, { useState } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import type { DateFilterOption } from '../../types';
import { TrendingUp, Clock, Info, Flame, Users, Calendar, ArrowUpRight } from 'lucide-react';

export const PeakHoursView: React.FC = () => {
  const { metrics, dateFilter, setDateFilter, customDateRange, setCustomDateRange } = useShowroom();

  const [chartMode, setChartMode] = useState<'comparative' | 'walkins'>('walkins');
  const [userSelectedIdx, setUserSelectedIdx] = useState<number | null>(null);
  const last7AvgBySlot = metrics.last7HourlyAvg || [];
  const busiestIdx = metrics.busiestHourCount > 0
    ? metrics.hourlyChartData.findIndex((d) => d.visitors === metrics.busiestHourCount)
    : -1;
  const selectedHourIdx = userSelectedIdx !== null ? userSelectedIdx : (busiestIdx !== -1 ? busiestIdx : 0);
  const selectedLast7Avg = last7AvgBySlot[selectedHourIdx] ?? 0;
  const selectedSlot = metrics.hourlyChartData[selectedHourIdx] || {
    hour: '09:00 - 10:00 AM',
    visitors: 0,
    testRides: 0,
    deliveries: 0,
    salesVisitors: 0,
    booked: 0,
  };

  // Hourly counts are totals over the selected period, while the 7-day line is a per-day average.
  // For multi-day periods compare per-day averages so the two are like for like.
  const rangeDays = (() => {
    if (dateFilter === 'last7') return 7;
    if (dateFilter === 'last30') return 30;
    if (dateFilter === 'custom' && customDateRange.start && customDateRange.end) {
      const ms = Date.parse(customDateRange.end) - Date.parse(customDateRange.start);
      return Number.isFinite(ms) ? Math.max(1, Math.round(ms / 86_400_000) + 1) : 1;
    }
    return 1;
  })();
  const isMultiDay = rangeDays > 1;
  const perDay = (count: number) => (isMultiDay ? Math.round((count / rangeDays) * 10) / 10 : count);
  const selectedPerDay = perDay(selectedSlot.visitors);
  const periodLabel =
    dateFilter === 'yesterday'
      ? 'yesterday'
      : dateFilter === 'last7'
      ? 'over the last 7 days'
      : dateFilter === 'last30'
      ? 'over the last 30 days'
      : dateFilter === 'custom'
      ? 'in the selected range'
      : 'today';

  const maxVal = Math.max(...metrics.hourlyChartData.map((d) => d.visitors), 1);
  const totalDayTraffic = metrics.morningTraffic + metrics.afternoonTraffic + metrics.eveningTraffic;
  const peakShift: 'morning' | 'afternoon' | 'evening' | null =
    totalDayTraffic === 0
      ? null
      : metrics.morningTraffic >= metrics.afternoonTraffic && metrics.morningTraffic >= metrics.eveningTraffic
      ? 'morning'
      : metrics.afternoonTraffic >= metrics.eveningTraffic
      ? 'afternoon'
      : 'evening';

  return (
    <div className="space-y-6 pb-12">
      {/* Header */}
      <div className="page-header flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-bold font-['Outfit'] text-slate-900">Peak Hours & Footfall Analytics</h1>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-800 flex items-center gap-1">
              <Flame className="w-3.5 h-3.5 text-amber-600" />
              Peak: {metrics.busiestHourCount > 0 ? metrics.busiestHour : 'None yet'}
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Analyzing customer arrival patterns across morning, afternoon, and evening showroom hours.
          </p>
        </div>

        <div className="p-2 bg-slate-100 rounded-xl text-xs font-medium text-slate-600 flex items-center gap-1.5 self-start sm:self-auto">
          <Calendar className="w-3.5 h-3.5 text-slate-400" />
          <span>
            Showing Data:{' '}
            <strong>
              {dateFilter === 'yesterday'
                ? 'Yesterday'
                : dateFilter === 'last7'
                ? 'Last 7 Days'
                : dateFilter === 'last30'
                ? 'Last 30 Days'
                : dateFilter === 'custom'
                ? `${customDateRange.start || '...'} to ${customDateRange.end || '...'}`
                : 'Today (Active Real-Time)'}
            </strong>
          </span>
        </div>
      </div>

      {/* Hero Peak Hour Banner */}
      <div className="bg-gradient-to-r from-red-600 via-rose-600 to-amber-500 rounded-3xl p-6 sm:p-8 text-white shadow-xl shadow-red-500/20 relative overflow-hidden">
        <div className="absolute right-0 top-0 w-80 h-full bg-white/10 blur-3xl pointer-events-none" />
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 relative z-10">
          <div>
            <div className="flex items-center gap-2 mb-2.5">
              <span className="px-3 py-1 rounded-full text-[10px] font-extrabold bg-white/20 backdrop-blur-md text-white uppercase tracking-wider border border-white/25">
                Prime Footfall Window
              </span>
              <span className="text-xs text-white/90 font-medium">• Verified Arrival Peak</span>
            </div>
            <h2 className="text-3xl sm:text-4xl font-black font-['Outfit']">{metrics.busiestHourCount > 0 ? metrics.busiestHour : 'No Peak Window Yet'}</h2>
            <p className="text-xs sm:text-sm text-white/90 mt-1.5 max-w-xl leading-relaxed">
              {metrics.busiestHourCount > 0
                ? 'During this window, customer footfall surges with visitors browsing collections and consulting with showroom staff.'
                : "Awaiting today's showroom visitors to establish verified footfall peak."}
            </p>
          </div>

          <div className="flex items-center gap-5 shrink-0 bg-white/15 backdrop-blur-md p-5 rounded-2xl border border-white/25 shadow-lg">
            <div>
              <span className="text-[11px] font-bold text-white/80 block uppercase tracking-wider">Peak Hour Footfall</span>
              <span className="text-3xl sm:text-4xl font-black font-['Outfit'] text-white">{metrics.busiestHourCount}</span>
              <span className="text-xs text-white/80 block font-medium">visitors / hour</span>
            </div>
            <div className="h-12 w-px bg-white/25" />
            <div>
              <span className="text-[11px] font-bold text-white/80 block uppercase tracking-wider">Share of Day</span>
              <span className="text-3xl sm:text-4xl font-black font-['Outfit'] text-white">
                {totalDayTraffic > 0 ? Math.round((metrics.busiestHourCount / totalDayTraffic) * 100) : 0}%
              </span>
              <span className="text-xs text-white/80 block font-medium">traffic concentration</span>
            </div>
          </div>
        </div>
      </div>

      {/* Day-Part Breakdown: Morning vs Afternoon vs Evening */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {/* Morning */}
        <div
          className={`p-6 rounded-3xl border hover:shadow-md transition relative overflow-hidden ${
            peakShift === 'morning'
              ? 'bg-gradient-to-br from-red-50/50 via-white to-amber-50/30 border-red-200/80 shadow-[0_4px_24px_-4px_rgba(239,68,68,0.1)]'
              : 'bg-white border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)]'
          }`}
        >
          <div className="flex items-center justify-between mb-3">
            <span className={`text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 ${peakShift === 'morning' ? 'text-red-950' : 'text-slate-500'}`}>
              <span>Morning Shift</span>
              {peakShift === 'morning' && <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse" />}
            </span>
            <span className={`text-[10px] px-2.5 py-1 rounded-lg font-mono font-bold border ${
              peakShift === 'morning'
                ? 'bg-red-100/90 text-red-800 border-red-200/60'
                : 'bg-slate-100 text-slate-700 border-slate-200/80'
            }`}>
              09:00 AM - 01:00 PM
            </span>
          </div>
          <div className="flex items-baseline gap-2 mb-2">
            <span className={`text-3xl sm:text-4xl font-extrabold font-['Outfit'] ${peakShift === 'morning' ? 'text-red-950' : 'text-slate-900'}`}>{metrics.morningTraffic}</span>
            <span className="text-xs font-semibold text-slate-500">visitors</span>
            {peakShift === 'morning' && (
              <span className="text-xs font-bold text-red-700 bg-red-100/80 px-2 py-0.5 rounded-full">Peak Density</span>
            )}
          </div>
          <p className={`text-xs mb-4 leading-relaxed ${peakShift === 'morning' ? 'text-red-900/80' : 'text-slate-600'}`}>
            Opening-hour walk-ins, early browsing, and scheduled client appointments.
          </p>
          <div className={`w-full h-2.5 rounded-full overflow-hidden ${peakShift === 'morning' ? 'bg-red-100' : 'bg-slate-100'}`}>
            <div
              className={`h-full rounded-full transition-all ${peakShift === 'morning' ? 'bg-red-600' : 'bg-blue-600'}`}
              style={{
                width: `${totalDayTraffic > 0 ? Math.round((metrics.morningTraffic / totalDayTraffic) * 100) : 0}%`,
              }}
            />
          </div>
          <span className={`text-[11px] block mt-2 text-right ${peakShift === 'morning' ? 'font-bold text-red-700' : 'font-semibold text-slate-500'}`}>
            {totalDayTraffic > 0 ? Math.round((metrics.morningTraffic / totalDayTraffic) * 100) : 0}% of total
          </span>
        </div>

        {/* Afternoon */}
        <div
          className={`p-6 rounded-3xl border hover:shadow-md transition relative overflow-hidden ${
            peakShift === 'afternoon'
              ? 'bg-gradient-to-br from-red-50/50 via-white to-amber-50/30 border-red-200/80 shadow-[0_4px_24px_-4px_rgba(239,68,68,0.1)]'
              : 'bg-white border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)]'
          }`}
        >
          <div className="flex items-center justify-between mb-3">
            <span className={`text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 ${peakShift === 'afternoon' ? 'text-red-950' : 'text-slate-500'}`}>
              <span>Afternoon Shift</span>
              {peakShift === 'afternoon' && <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse" />}
            </span>
            <span className={`text-[10px] px-2.5 py-1 rounded-lg font-mono font-bold border ${
              peakShift === 'afternoon'
                ? 'bg-red-100/90 text-red-800 border-red-200/60'
                : 'bg-slate-100 text-slate-700 border-slate-200/80'
            }`}>
              01:00 PM - 05:00 PM
            </span>
          </div>
          <div className="flex items-baseline gap-2 mb-2">
            <span className={`text-3xl sm:text-4xl font-extrabold font-['Outfit'] ${peakShift === 'afternoon' ? 'text-red-950' : 'text-slate-900'}`}>{metrics.afternoonTraffic}</span>
            <span className="text-xs font-semibold text-slate-500">visitors</span>
            {peakShift === 'afternoon' && (
              <span className="text-xs font-bold text-red-700 bg-red-100/80 px-2 py-0.5 rounded-full">Peak Density</span>
            )}
          </div>
          <p className={`text-xs mb-4 leading-relaxed ${peakShift === 'afternoon' ? 'text-red-900/80' : 'text-slate-600'}`}>
            Midday walk-ins, extended product consultations, and family showroom visits.
          </p>
          <div className={`w-full h-2.5 rounded-full overflow-hidden ${peakShift === 'afternoon' ? 'bg-red-100' : 'bg-slate-100'}`}>
            <div
              className={`h-full rounded-full transition-all ${peakShift === 'afternoon' ? 'bg-red-600' : 'bg-indigo-600'}`}
              style={{
                width: `${totalDayTraffic > 0 ? Math.round((metrics.afternoonTraffic / totalDayTraffic) * 100) : 0}%`,
              }}
            />
          </div>
          <span className={`text-[11px] block mt-2 text-right ${peakShift === 'afternoon' ? 'font-bold text-red-700' : 'font-semibold text-slate-500'}`}>
            {totalDayTraffic > 0 ? Math.round((metrics.afternoonTraffic / totalDayTraffic) * 100) : 0}% of total
          </span>
        </div>

        {/* Evening */}
        <div
          className={`p-6 rounded-3xl border hover:shadow-md transition relative overflow-hidden ${
            peakShift === 'evening'
              ? 'bg-gradient-to-br from-red-50/50 via-white to-amber-50/30 border-red-200/80 shadow-[0_4px_24px_-4px_rgba(239,68,68,0.1)]'
              : 'bg-white border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)]'
          }`}
        >
          <div className="flex items-center justify-between mb-3">
            <span className={`text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 ${peakShift === 'evening' ? 'text-red-950' : 'text-slate-500'}`}>
              <span>Evening Shift</span>
              {peakShift === 'evening' && <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse" />}
            </span>
            <span className={`text-[10px] px-2.5 py-1 rounded-lg font-mono font-bold border ${
              peakShift === 'evening'
                ? 'bg-red-100/90 text-red-800 border-red-200/60'
                : 'bg-slate-100 text-slate-700 border-slate-200/80'
            }`}>
              05:00 PM - 09:00 PM
            </span>
          </div>
          <div className="flex items-baseline gap-2 mb-2">
            <span className={`text-3xl sm:text-4xl font-extrabold font-['Outfit'] ${peakShift === 'evening' ? 'text-red-950' : 'text-slate-900'}`}>{metrics.eveningTraffic}</span>
            <span className="text-xs font-semibold text-slate-500">visitors</span>
            {peakShift === 'evening' && (
              <span className="text-xs font-bold text-red-700 bg-red-100/80 px-2 py-0.5 rounded-full">Peak Density</span>
            )}
          </div>
          <p className={`text-xs mb-4 leading-relaxed ${peakShift === 'evening' ? 'text-red-900/80' : 'text-slate-600'}`}>
            After-work showroom visits, high-intent consultations, and purchase closures.
          </p>
          <div className={`w-full h-2.5 rounded-full overflow-hidden ${peakShift === 'evening' ? 'bg-red-100' : 'bg-slate-100'}`}>
            <div
              className={`h-full rounded-full transition-all ${peakShift === 'evening' ? 'bg-red-600' : 'bg-amber-500'}`}
              style={{
                width: `${totalDayTraffic > 0 ? Math.round((metrics.eveningTraffic / totalDayTraffic) * 100) : 0}%`,
              }}
            />
          </div>
          <span className={`text-[11px] block mt-2 text-right ${peakShift === 'evening' ? 'font-bold text-red-700' : 'font-semibold text-slate-500'}`}>
            {totalDayTraffic > 0 ? Math.round((metrics.eveningTraffic / totalDayTraffic) * 100) : 0}% of total
          </span>
        </div>
      </div>

      {/* Comprehensive Hour-by-Hour Footfall Analytics Chart (Optimized) */}
      <div className="bg-white rounded-3xl p-6 sm:p-7 border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)]">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between pb-5 border-b border-slate-100 gap-3 mb-5">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-base sm:text-lg font-bold text-slate-900 font-['Outfit']">
                Complete Hour-by-Hour Footfall & Conversion Telemetry
              </h3>
              <span className="text-[10px] font-bold bg-blue-100 text-blue-800 px-2.5 py-0.5 rounded-full border border-blue-200">
                Optimized Analytics
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Continuous camera footfall tracking, hourly surge detection, and benchmark comparison.
            </p>
          </div>

          {/* Date Filter & View Mode Controls */}
          <div className="flex flex-wrap items-center gap-2.5 self-start lg:self-center">
            <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1.5 shadow-2xs">
              <Calendar className="w-3.5 h-3.5 text-blue-600 shrink-0" />
              <select
                value={dateFilter}
                onChange={(e) => {
                  setDateFilter(e.target.value as DateFilterOption);
                  setUserSelectedIdx(null);
                }}
                className="text-xs font-semibold text-slate-700 bg-transparent outline-none cursor-pointer"
                aria-label="Peak hours date filter"
              >
                <option value="today">Today</option>
                <option value="yesterday">Yesterday</option>
                <option value="last7">Last 7 Days</option>
                <option value="last30">Last 30 Days</option>
                <option value="custom">Custom Range</option>
              </select>
              {dateFilter === 'custom' && (
                <>
                  <input
                    type="date"
                    value={customDateRange.start}
                    max={customDateRange.end || undefined}
                    onChange={(e) => {
                      setCustomDateRange({ ...customDateRange, start: e.target.value });
                      setUserSelectedIdx(null);
                    }}
                    className="text-xs text-slate-700 bg-transparent outline-none border-l border-slate-200 pl-1.5"
                  />
                  <span className="text-xs text-slate-400">–</span>
                  <input
                    type="date"
                    value={customDateRange.end}
                    min={customDateRange.start || undefined}
                    onChange={(e) => {
                      setCustomDateRange({ ...customDateRange, end: e.target.value });
                      setUserSelectedIdx(null);
                    }}
                    className="text-xs text-slate-700 bg-transparent outline-none"
                  />
                </>
              )}
            </div>

            <div className="flex items-center bg-slate-100 p-1 rounded-xl border border-slate-200 shadow-2xs">
              <button
                type="button"
                onClick={() => setChartMode('comparative')}
                className={`px-3 py-1.5 text-xs font-bold rounded-lg transition ${
                  chartMode === 'comparative'
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Dual Comparison
              </button>
              <button
                type="button"
                onClick={() => setChartMode('walkins')}
                className={`px-3 py-1.5 text-xs font-bold rounded-lg transition ${
                  chartMode === 'walkins'
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Walk-ins Only
              </button>
            </div>
          </div>
        </div>

        {/* Selected Hour Telemetry Inspection Card */}
        <div className="mb-5 p-4 bg-gradient-to-r from-blue-50/80 via-slate-50 to-indigo-50/60 rounded-2xl border border-blue-200/80 shadow-2xs flex flex-col md:flex-row md:items-center justify-between gap-4 transition-all">
          <div className="flex items-center gap-3.5">
            <div
              className={`w-11 h-11 rounded-2xl flex items-center justify-center font-bold text-white shadow-md shrink-0 ${
                metrics.busiestHourCount > 0 && selectedSlot.visitors === metrics.busiestHourCount
                  ? 'bg-gradient-to-tr from-red-600 to-amber-500 shadow-red-500/30'
                  : 'bg-gradient-to-tr from-blue-600 to-indigo-600 shadow-blue-500/30'
              }`}
            >
              {metrics.busiestHourCount > 0 && selectedSlot.visitors === metrics.busiestHourCount ? (
                <Flame className="w-5 h-5 text-white animate-pulse" />
              ) : (
                <Clock className="w-5 h-5 text-white" />
              )}
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-extrabold text-slate-900 text-base font-['Outfit']">
                  {selectedSlot.hour}
                </span>
                {metrics.busiestHourCount > 0 && selectedSlot.visitors === metrics.busiestHourCount ? (
                  <span className="px-2.5 py-0.5 bg-red-100 text-red-700 text-[10px] font-extrabold rounded-full border border-red-200 flex items-center gap-1 shadow-2xs">
                    <Flame className="w-3.5 h-3.5 text-red-600" /> Busiest Peak Traffic Window
                  </span>
                ) : (
                  <span className="px-2 py-0.5 bg-blue-100/80 text-blue-700 text-[10px] font-bold rounded-full border border-blue-200/60">
                    Standard Operational Slot
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2.5 text-xs text-slate-600 mt-1 flex-wrap">
                <span><strong>{selectedSlot.visitors}</strong> Total Visitors</span>
                {isMultiDay && (
                  <>
                    <span>•</span>
                    <span><strong>{selectedPerDay}</strong> / day</span>
                  </>
                )}
                <span>•</span>
                <span className="text-amber-700 font-semibold">
                  7-Day Avg: {selectedLast7Avg}{metrics.last7ActiveDays > 0 ? ` (${metrics.last7ActiveDays}d)` : ''}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-4 bg-white/90 p-2.5 px-4 rounded-xl border border-slate-200 shadow-2xs self-start md:self-center">
            <div>
              <span className="text-[10px] font-bold text-slate-500 uppercase block tracking-wider">Day Share</span>
              <span className="text-sm font-extrabold text-slate-900 font-['Outfit']">
                {totalDayTraffic > 0 ? Math.round((selectedSlot.visitors / totalDayTraffic) * 100) : 0}%
              </span>
            </div>
            <div className="h-6 w-px bg-slate-200" />
            <div title="Sales visitors who arrived in this hour and booked in the same visit">
              <span className="text-[10px] font-bold text-slate-500 uppercase block tracking-wider">Booked</span>
              <span className="text-sm font-extrabold text-slate-900 font-['Outfit']">
                {selectedSlot.salesVisitors > 0
                  ? `${selectedSlot.booked}/${selectedSlot.salesVisitors} (${Math.round((selectedSlot.booked / selectedSlot.salesVisitors) * 100)}%)`
                  : '—'}
              </span>
            </div>
            <div className="h-6 w-px bg-slate-200" />
            <div>
              <span className="text-[10px] font-bold text-slate-500 uppercase block tracking-wider">
                {isMultiDay ? 'Daily Avg vs 7-Day' : 'vs 7-Day Avg'}
              </span>
              <span className="text-sm font-extrabold text-slate-900 font-['Outfit']">
                {selectedLast7Avg > 0
                  ? `${selectedPerDay >= selectedLast7Avg ? '+' : ''}${Math.round(((selectedPerDay - selectedLast7Avg) / selectedLast7Avg) * 100)}%`
                  : '—'}
              </span>
            </div>
          </div>
        </div>

        {/* Detailed Modern Chart Canvas with Reference Grid */}
        <div className="relative pt-6 pb-2">
          {/* Soft Reference Gridlines */}
          <div className="absolute inset-x-0 top-10 border-b border-dashed border-slate-200" />
          <div className="absolute inset-x-0 top-24 border-b border-dashed border-slate-200" />
          <div className="absolute inset-x-0 top-38 border-b border-dashed border-slate-200" />

          <div className="h-64 w-full flex items-end gap-2 sm:gap-3 overflow-x-auto relative z-10 px-1">
            {metrics.hourlyChartData.map((slot, i) => {
              const isSelected = selectedHourIdx === i;
              const isPeak = metrics.busiestHourCount > 0 && slot.visitors === metrics.busiestHourCount;
              const avgVal = last7AvgBySlot[i] ?? 0;
              const maxAvg = Math.max(...last7AvgBySlot, 0);
              // Comparative mode plots per-day values (actual / days in period) against the 7-day per-day average
              const isComparative = chartMode === 'comparative';
              const barVal = isComparative ? perDay(slot.visitors) : slot.visitors;
              const maxScale = isComparative
                ? Math.max(perDay(maxVal), maxAvg, isMultiDay ? 1 : 5)
                : Math.max(maxVal, 5);

              const actualHeightPct = barVal > 0 ? Math.max(Math.round((barVal / maxScale) * 100), 8) : 0;
              const avgHeightPct = avgVal > 0 ? Math.max(Math.round((avgVal / maxScale) * 100), 8) : 0;

              return (
                <div
                  key={i}
                  onClick={() => setUserSelectedIdx(i)}
                  className={`flex-1 min-w-[62px] flex flex-col items-center h-full justify-end cursor-pointer group p-1 rounded-2xl transition select-none ${
                    isSelected ? 'bg-blue-50/70 ring-2 ring-blue-500/50 shadow-xs' : 'hover:bg-slate-50'
                  }`}
                >
                  {/* Top Visitor Count Label */}
                  <span
                    className={`text-[11px] font-bold mb-1.5 transition-all ${
                      isSelected
                        ? 'text-blue-700 font-extrabold scale-110'
                        : isPeak
                        ? 'text-red-600 font-bold'
                        : 'text-slate-600 group-hover:text-slate-900'
                    }`}
                  >
                    {isComparative ? barVal : slot.visitors}
                  </span>

                  {/* Bar Geometry Switch */}
                  {chartMode === 'comparative' ? (
                    /* Side-by-Side Dual Pillars: Today Actual vs Target */
                    <div className="w-full flex items-end justify-center gap-1.5 h-full pb-1">
                      {/* Actual Pillar */}
                      <div className="w-1/2 flex flex-col items-center justify-end h-full">
                        <div
                          className={`w-full rounded-t-lg transition-all ${
                            slot.visitors === 0
                              ? 'bg-slate-200'
                              : isPeak
                              ? 'bg-gradient-to-t from-red-600 to-rose-400 shadow-md shadow-red-500/30'
                              : 'bg-gradient-to-t from-blue-700 via-blue-600 to-cyan-400'
                          } ${isSelected ? 'brightness-110 shadow-md' : 'group-hover:brightness-105'}`}
                          style={{ height: slot.visitors > 0 ? `${actualHeightPct}%` : '3px' }}
                        />
                      </div>

                      {/* Last 7-Day Average Pillar */}
                      <div className="w-1/2 flex flex-col items-center justify-end h-full">
                        <div
                          className={`w-full rounded-t-lg transition-all ${
                            avgVal > 0
                              ? 'bg-gradient-to-t from-amber-500 to-yellow-400 opacity-75 group-hover:opacity-100'
                              : 'bg-slate-200'
                          }`}
                          style={{ height: avgVal > 0 ? `${avgHeightPct}%` : '3px' }}
                        />
                      </div>
                    </div>
                  ) : (
                    /* Walk-ins Only */
                    <div
                      className={`w-full max-w-[36px] rounded-t-xl transition-all group-hover:brightness-105 ${
                        slot.visitors === 0
                          ? 'bg-slate-200'
                          : isPeak
                          ? 'bg-gradient-to-t from-red-600 to-rose-400 shadow-md shadow-red-500/30'
                          : 'bg-gradient-to-t from-blue-700 to-cyan-400'
                      }`}
                      style={{ height: slot.visitors > 0 ? `${actualHeightPct}%` : '3px' }}
                    />
                  )}

                  {/* Hour Label */}
                  <span
                    className={`text-[10px] mt-2 font-semibold text-center w-full truncate ${
                      isSelected ? 'text-blue-700 font-bold' : 'text-slate-500 group-hover:text-slate-900'
                    }`}
                  >
                    {slot.hour.replace(' AM', '').replace(' PM', '')}
                  </span>
                </div>
              );
            })}
          </div>

          {/* Legend and Footer */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between pt-4 mt-3 border-t border-slate-200 text-xs text-slate-600 gap-2">
            <div className="flex items-center gap-4 flex-wrap">
              {chartMode === 'comparative' ? (
                <>
                  <span className="flex items-center gap-1.5 font-semibold text-blue-700">
                    <span className="w-2.5 h-2.5 rounded-sm bg-gradient-to-t from-blue-600 to-cyan-400 inline-block shadow-2xs" />
                    {isMultiDay ? 'Actual Walk-ins / day' : 'Actual Walk-ins'}
                  </span>
                  <span className="flex items-center gap-1.5 font-semibold text-amber-700">
                    <span className="w-2.5 h-2.5 rounded-sm bg-gradient-to-t from-amber-500 to-yellow-400 inline-block shadow-2xs" />
                    7-Day Hourly Avg{metrics.last7ActiveDays > 0 ? ` (${metrics.last7ActiveDays}d)` : ''}
                  </span>
                  <span className="flex items-center gap-1.5 font-semibold text-red-600">
                    <span className="w-2.5 h-2.5 rounded-sm bg-red-600 inline-block shadow-2xs" />
                    Peak Surge Hour
                  </span>
                </>
              ) : (
                <>
                  <span className="flex items-center gap-1.5 font-semibold text-blue-700">
                    <span className="w-2.5 h-2.5 rounded-sm bg-blue-600 inline-block" />
                    Walk-ins
                  </span>
                  <span className="flex items-center gap-1.5 font-semibold text-red-600">
                    <span className="w-2.5 h-2.5 rounded-sm bg-red-600 inline-block" />
                    Peak Surge Hour
                  </span>
                </>
              )}
            </div>

            <span className="text-[11px] text-slate-500 font-medium">
              Click any bar to inspect conversion telemetry
            </span>
          </div>
        </div>

        {/* Staffing Recommendation Footer Box */}
        <div className="mt-4 p-4 bg-gradient-to-r from-blue-50/90 to-indigo-50/50 rounded-2xl border border-blue-200/90 flex flex-col sm:flex-row sm:items-center justify-between text-xs text-blue-950 gap-2 shadow-2xs">
          <div className="flex items-center gap-2">
            <Info className="w-4 h-4 text-blue-600 shrink-0" />
            <span>
              <strong>Staffing Recommendation:</strong>{' '}
              {metrics.busiestHourCount > 0
                ? `Peak showroom footfall ${periodLabel} is during ${metrics.busiestHour} (${
                    isMultiDay ? `${perDay(metrics.busiestHourCount)} visitors/day` : `${metrics.busiestHourCount} visitors`
                  }). Ensure maximum sales consultant coverage during this window.`
                : dateFilter === 'today'
                ? 'Awaiting today’s footfall data to generate peak-hour staffing recommendations.'
                : `No visitor footfall recorded ${periodLabel}.`}
            </span>
          </div>
          <span className="font-mono text-blue-800 text-[11px] font-semibold">IST Timezone (+5:30)</span>
        </div>
      </div>
    </div>
  );
};
