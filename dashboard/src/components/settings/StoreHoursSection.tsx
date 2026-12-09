import React, { useState } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { Field, Notice, SaveBar, SectionCard, SettingRow, SettingsSectionProps } from './ui';
import { useNotice } from './useNotice';
import { useReportDirty } from './useReportDirty';
import { inputClass } from './styles';

const DAYS_OF_WEEK: { day: number; short: string; label: string }[] = [
  { day: 1, short: 'M', label: 'Monday' },
  { day: 2, short: 'T', label: 'Tuesday' },
  { day: 3, short: 'W', label: 'Wednesday' },
  { day: 4, short: 'T', label: 'Thursday' },
  { day: 5, short: 'F', label: 'Friday' },
  { day: 6, short: 'S', label: 'Saturday' },
  { day: 0, short: 'S', label: 'Sunday' },
];

export const StoreHoursSection: React.FC<SettingsSectionProps> = ({ onDirtyChange }) => {
  const { storeHours, updateStoreHours, isStoreCurrentlyOpen } = useShowroom();

  const savedOpenDays = Array.isArray(storeHours.openDays)
    ? [...storeHours.openDays].sort((a, b) => a - b)
    : storeHours.isOpenSunday !== false
      ? [0, 1, 2, 3, 4, 5, 6]
      : [1, 2, 3, 4, 5, 6];

  const saved = {
    openingTime: storeHours.openingTime,
    closingTime: storeHours.closingTime,
    openDays: savedOpenDays,
  };
  type Hours = typeof saved;
  // Only the fields the user changed: hours that load from the backend after this section opens
  // still show, instead of being frozen at the first render (which a save would then write back).
  const [edits, setEdits] = useState<Partial<Hours>>({});
  const draft: Hours = { ...saved, ...edits };
  const [notice, flash] = useNotice();

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  useReportDirty(dirty, onDirtyChange);

  const set = <K extends keyof Hours>(key: K, value: Hours[K]) => setEdits((e) => ({ ...e, [key]: value }));

  const toggleDay = (day: number) => {
    const exists = draft.openDays.includes(day);
    const next = exists
      ? draft.openDays.filter((d) => d !== day)
      : [...draft.openDays, day].sort((a, b) => a - b);
    set('openDays', next);
  };

  const problem =
    !draft.openingTime || !draft.closingTime
      ? 'Enter both an opening and a closing time.'
      : draft.openingTime === draft.closingTime
        ? 'Opening and closing times can’t be the same.'
        : null;

  const save = () => {
    if (problem) return;
    updateStoreHours({
      openingTime: draft.openingTime,
      closingTime: draft.closingTime,
      openDays: draft.openDays,
      isOpenSunday: draft.openDays.includes(0),
    });
    setEdits({});
    flash({ tone: 'success', text: 'Store hours saved.' });
  };

  return (
    <>
      <SectionCard
        title="Store hours"
        description="Visitors are counted, and the showroom shows as open, only between these times."
        actions={
          <span
            className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[13px] font-medium ${
              isStoreCurrentlyOpen
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-slate-200 bg-slate-50 text-slate-600'
            }`}
          >
            <span className={`h-2 w-2 rounded-full ${isStoreCurrentlyOpen ? 'bg-emerald-500' : 'bg-slate-400'}`} />
            {isStoreCurrentlyOpen ? 'Open now' : 'Closed now'}
          </span>
        }
        notice={notice && <Notice notice={notice} onDismiss={() => flash(null)} />}
      >
        <SettingRow title="Opening hours" description="The same hours apply on every selected open day.">
          <div className="grid max-w-md grid-cols-2 gap-4">
            <Field label="Opens at" htmlFor="hours-open">
              <input
                id="hours-open"
                type="time"
                value={draft.openingTime}
                onChange={(e) => set('openingTime', e.target.value)}
                className={inputClass}
              />
            </Field>
            <Field label="Closes at" htmlFor="hours-close">
              <input
                id="hours-close"
                type="time"
                value={draft.closingTime}
                onChange={(e) => set('closingTime', e.target.value)}
                className={inputClass}
              />
            </Field>
          </div>
          <div className="pt-1">
            <p className="mb-2 text-[13px] font-medium text-slate-700">Open days</p>
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Open days of the week">
              {DAYS_OF_WEEK.map(({ day, short, label }) => {
                const active = draft.openDays.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    aria-label={label}
                    aria-pressed={active}
                    title={label}
                    onClick={() => toggleDay(day)}
                    className={`flex h-9 w-9 items-center justify-center rounded-full border text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-blue-600 focus:ring-offset-1 ${
                      active
                        ? 'border-blue-600 bg-blue-600 text-white shadow-xs'
                        : 'border-slate-200 bg-white text-slate-600 hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700'
                    }`}
                  >
                    {short}
                  </button>
                );
              })}
            </div>
          </div>
        </SettingRow>
      </SectionCard>

      <SaveBar visible={dirty} saving={false} problem={problem} onSave={save} onDiscard={() => setEdits({})} />
    </>
  );
};
