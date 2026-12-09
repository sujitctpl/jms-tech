import React, { useState } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { cameraService } from '../../services/cameraService';
import {
  ChoiceChips,
  Notice,
  SaveBar,
  SectionCard,
  SettingRow,
  SettingsSectionProps,
  Switch } from './ui';
import { useNotice } from './useNotice';
import { useReportDirty } from './useReportDirty';
import { btnSecondary, inputBase } from './styles';

const DEFAULTS = {
  slaCutoffMinutes: 15,
  warningThresholdMinutes: 5,
  staffProximityMeters: 2.2,
  soundAlertEnabled: true,
  excludeDepartmentZones: true,
};

/** The waiting clock: green until the amber warning, amber until the red alert, red after. */
const WaitClock: React.FC<{ warn: number; sla: number }> = ({ warn, sla }) => {
  const safeSla = Math.max(sla, 1);
  const ordered = warn > 0 && warn < safeSla;
  const safeWarn = ordered ? warn : safeSla;
  const max = Math.max(safeSla + 5, Math.ceil(safeSla * 1.35));
  const warnPct = (safeWarn / max) * 100;
  const slaPct = (safeSla / max) * 100;
  const showWarnLabel = ordered && warnPct >= 8 && slaPct - warnPct >= 9;
  const seg = 'h-full transition-[width] duration-300 motion-reduce:transition-none';

  return (
    <figure aria-label={`Amber after ${warn} minutes, red after ${sla} minutes`}>
      <div className="flex h-3 overflow-hidden rounded-full bg-red-500">
        <div className={`${seg} bg-emerald-500`} style={{ width: `${warnPct}%` }} />
        <div className={`${seg} bg-amber-400`} style={{ width: `${slaPct - warnPct}%` }} />
      </div>
      <div className="relative mt-2 h-5 text-xs tabular-nums text-slate-500">
        <span className="absolute left-0">0</span>
        {showWarnLabel && (
          <span className="absolute -translate-x-1/2 font-medium text-amber-700" style={{ left: `${warnPct}%` }}>
            {warn} min
          </span>
        )}
        <span className="absolute -translate-x-1/2 font-medium text-red-700" style={{ left: `${slaPct}%` }}>
          {sla} min
        </span>
      </div>
      {!ordered && Number.isFinite(warn) && (
        <p className="mt-2 text-[13px] text-amber-700">
          The amber warning ({warn} min) is set at or after the red alert ({sla} min), so it never shows. Set it below {sla} min.
        </p>
      )}
      <figcaption className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-[13px] text-slate-600">
        <span className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" /> Just arrived
        </span>
        <span className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-full bg-amber-400" /> Needs attention
        </span>
        <span className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-full bg-red-500" /> Waited too long
        </span>
      </figcaption>
    </figure>
  );
};

const NumberWithUnit: React.FC<{
  id: string;
  value: number;
  unit: string;
  step?: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}> = ({ id, value, unit, step = 1, min, max, onChange }) => (
  <div className="flex items-center gap-2">
    <input
      id={id}
      type="number"
      inputMode="decimal"
      step={step}
      min={min}
      max={max}
      value={Number.isFinite(value) ? value : ''}
      onChange={(e) => onChange(e.target.value === '' ? NaN : Number(e.target.value))}
      className={`${inputBase} w-24 text-center tabular-nums`}
    />
    <span className="text-sm text-slate-500">{unit}</span>
  </div>
);

export const WaitingTimeSection: React.FC<SettingsSectionProps> = ({ onDirtyChange }) => {
  const { waitingConfig, updateWaitingConfig } = useShowroom();
  const saved = {
    slaCutoffMinutes: waitingConfig.slaCutoffMinutes,
    warningThresholdMinutes: waitingConfig.warningThresholdMinutes,
    staffProximityMeters: waitingConfig.staffProximityMeters,
    soundAlertEnabled: waitingConfig.soundAlertEnabled,
    excludeDepartmentZones: waitingConfig.excludeDepartmentZones,
  };
  type Waiting = typeof saved;
  // Only the fields the user changed, so settings that load after this section opens still show.
  const [edits, setEdits] = useState<Partial<Waiting>>({});
  const draft: Waiting = { ...saved, ...edits };
  const [saving, setSaving] = useState(false);
  const [notice, flash] = useNotice(5000);

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  useReportDirty(dirty, onDirtyChange);

  const set = <K extends keyof Waiting>(key: K, value: Waiting[K]) => setEdits((e) => ({ ...e, [key]: value }));

  const { slaCutoffMinutes: sla, warningThresholdMinutes: warn, staffProximityMeters: prox } = draft;
  const problem =
    !Number.isFinite(sla) || sla < 1 || sla > 120
      ? 'The red alert time must be between 1 and 120 minutes.'
      : !Number.isFinite(warn) || warn < 1
        ? 'The amber warning time must be at least 1 minute.'
        : warn >= sla
          ? `The amber warning (${warn} min) must come before the red alert (${sla} min).`
          : !Number.isFinite(prox) || prox < 0.5 || prox > 10
            ? 'Staff distance must be between 0.5 and 10 metres.'
            : null;

  const save = async () => {
    if (problem) return;
    setSaving(true);
    updateWaitingConfig(draft);
    setEdits({});
    // The edge detector reads the cutoff from camera_config.json. saveCameraConfig reports failure
    // through `success` rather than throwing.
    const res = await cameraService.saveCameraConfig({ waiting_cutoff_seconds: sla * 60 } as never);
    setSaving(false);
    flash(
      res.success
        ? { tone: 'success', text: 'Waiting time settings saved and sent to the cameras.' }
        : {
            tone: 'error',
            text: 'Saved here, but the cameras didn’t receive the new red alert time. Check the backend is running and save again.',
          },
    );
  };

  return (
    <>
      <SectionCard
        title="Waiting time"
        description="Flag customers on the floor who haven’t been attended to by staff."
        actions={
          <button type="button" className={btnSecondary} onClick={() => setEdits(DEFAULTS)}>
            Restore defaults
          </button>
        }
        notice={notice && <Notice notice={notice} onDismiss={() => flash(null)} />}
      >
        <SettingRow
          title="How it works"
          description="The clock starts when a visitor enters and stops once a staff member is close to them."
        >
          <WaitClock warn={Number.isFinite(warn) ? warn : 0} sla={Number.isFinite(sla) ? sla : 1} />
        </SettingRow>

        <SettingRow
          title="Red alert"
          description="An unattended customer counts as a missed service after this long. Breaches show on the dashboard and reports."
        >
          <NumberWithUnit id="wait-sla" value={sla} unit="minutes" min={1} max={120} onChange={(v) => set('slaCutoffMinutes', v)} />
          <ChoiceChips
            label="Common red alert times"
            options={[10, 15, 20, 30]}
            value={sla}
            onChange={(v) => set('slaCutoffMinutes', v)}
            format={(v) => `${v} min`}
          />
        </SettingRow>

        <SettingRow
          title="Amber warning"
          description="Highlights the customer early so staff can reach them before the red alert."
        >
          <NumberWithUnit
            id="wait-warn"
            value={warn}
            unit="minutes"
            min={1}
            max={Math.max(1, sla - 1)}
            onChange={(v) => set('warningThresholdMinutes', v)}
          />
          <ChoiceChips
            label="Common amber warning times"
            options={[3, 5, 7, 10]}
            value={warn}
            onChange={(v) => set('warningThresholdMinutes', v)}
            format={(v) => `${v} min`}
          />
        </SettingRow>

        <SettingRow
          title="Staff distance"
          description="A customer counts as attended when a staff member is within this distance of them."
        >
          <NumberWithUnit
            id="wait-prox"
            value={prox}
            unit="metres"
            step={0.1}
            min={0.5}
            max={10}
            onChange={(v) => set('staffProximityMeters', v)}
          />
          <ChoiceChips
            label="Common staff distances"
            options={[1.5, 2.2, 3]}
            value={prox}
            onChange={(v) => set('staffProximityMeters', v)}
            format={(v) => `${v} m`}
          />
        </SettingRow>

        <SettingRow title="Options">
          <Switch
            id="wait-zones"
            checked={draft.excludeDepartmentZones}
            onChange={(v) => set('excludeDepartmentZones', v)}
            label="Count customers in floor zones as attended"
            description="Someone at the sales desk or accounts counter isn’t waiting, so their clock pauses."
          />
          <Switch
            id="wait-sound"
            checked={draft.soundAlertEnabled}
            onChange={(v) => set('soundAlertEnabled', v)}
            label="Play a sound on red alert"
            description="The dashboard chimes when a customer reaches the red alert time."
          />
        </SettingRow>
      </SectionCard>

      <SaveBar visible={dirty} saving={saving} problem={problem} onSave={save} onDiscard={() => setEdits({})} />
    </>
  );
};
