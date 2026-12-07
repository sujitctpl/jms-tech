import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Clock, Layers, Tag, Timer, Video, LucideIcon } from 'lucide-react';
import { useShowroom } from '../../context/ShowroomContext';
import { useAuth } from '../../context/AuthContext';
import { cameraService } from '../../services/cameraService';
import { CameraSettingsSection } from './CameraSettingsSection';
import { ZonesSection } from './ZonesSection';
import { StoreHoursSection } from './StoreHoursSection';
import { WaitingTimeSection } from './WaitingTimeSection';
import { TaggingSettingsSection } from './TaggingSettingsSection';
import { formatTime12 } from './styles';

type SectionId = 'cameras' | 'zones' | 'hours' | 'waiting' | 'tagging';

const SECTIONS: { id: SectionId; label: string; icon: LucideIcon }[] = [
  { id: 'cameras', label: 'Cameras', icon: Video },
  { id: 'zones', label: 'Floor zones', icon: Layers },
  { id: 'hours', label: 'Store hours', icon: Clock },
  { id: 'waiting', label: 'Waiting time', icon: Timer },
  { id: 'tagging', label: 'Visitor tagging', icon: Tag },
];

// Older links used the previous tab names.
const ALIASES: Record<string, SectionId> = { detection: 'zones', schedule: 'hours' };

export const SettingsView: React.FC = () => {
  const { user } = useAuth();
  const { storeHours, isStoreCurrentlyOpen, waitingConfig, taggingConfig, departments } = useShowroom();
  const [params, setParams] = useSearchParams();
  const [dirty, setDirty] = useState(false);
  const [cameraCount, setCameraCount] = useState<number | null>(null);

  const raw = params.get('section') || 'cameras';
  const section: SectionId = SECTIONS.some((s) => s.id === raw) ? (raw as SectionId) : ALIASES[raw] || 'cameras';

  // Camera count for the side list; refreshed whenever a section finishes saving.
  useEffect(() => {
    if (dirty) return;
    let cancelled = false;
    cameraService
      .getCameraConfig()
      .then((c) => !cancelled && c?.cameras && setCameraCount(Object.keys(c.cameras).length))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [section, dirty]);

  const go = (id: SectionId) => {
    if (id === section) return;
    if (dirty && !window.confirm('You have unsaved changes in this section. Leave without saving?')) return;
    setDirty(false);
    setParams({ section: id }, { replace: true });
  };

  const activeZones = departments.filter((d) => d.is_active).length;
  const storeName = taggingConfig.storeProfiles.find((p) => p.id === taggingConfig.presetId)?.name;

  const summary: Record<SectionId, React.ReactNode> = {
    cameras: cameraCount === null ? '…' : `${cameraCount} camera${cameraCount === 1 ? '' : 's'}`,
    zones: departments.length ? `${activeZones} of ${departments.length} on` : 'None yet',
    hours: (
      <span className="inline-flex items-center gap-1.5">
        <span className={`h-1.5 w-1.5 rounded-full ${isStoreCurrentlyOpen ? 'bg-emerald-500' : 'bg-slate-400'}`} aria-hidden />
        {formatTime12(storeHours.openingTime)} – {formatTime12(storeHours.closingTime)}
      </span>
    ),
    waiting: `Red alert at ${waitingConfig.slaCutoffMinutes} min`,
    tagging: storeName || `${taggingConfig.purposes.filter((p) => p.isActive).length} purposes`,
  };

  return (
    <div className="mx-auto max-w-6xl pb-16">
      <header className="page-header">
        <h1 className="font-['Outfit'] text-[26px] font-semibold leading-tight text-slate-900">Settings</h1>
        <p className="mt-1 text-sm text-slate-500">
          Set up cameras, floor zones, opening hours and visitor tagging
          {user?.showroomName ? ` for ${user.showroomName}` : ''}.
        </p>
      </header>

      <div className="mt-6 grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[15rem_minmax(0,1fr)] lg:items-start">
        <nav aria-label="Settings sections" className="min-w-0 lg:sticky lg:top-24">
          <ul className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1 lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0 lg:pb-0">
            {SECTIONS.map(({ id, label, icon: Icon }) => {
              const on = id === section;
              return (
                <li key={id} className="shrink-0">
                  <button
                    type="button"
                    onClick={() => go(id)}
                    aria-current={on ? 'page' : undefined}
                    className={`group flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                      on ? 'bg-white shadow-sm ring-1 ring-slate-200' : 'hover:bg-slate-100'
                    }`}
                  >
                    <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${on ? 'text-blue-600' : 'text-slate-400 group-hover:text-slate-600'}`} />
                    <span className="min-w-0">
                      <span className={`block whitespace-nowrap text-sm font-semibold ${on ? 'text-slate-900' : 'text-slate-700'}`}>
                        {label}
                      </span>
                      <span className="mt-0.5 block truncate whitespace-nowrap text-xs text-slate-500">{summary[id]}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="min-w-0">
          {section === 'cameras' && <CameraSettingsSection onDirtyChange={setDirty} />}
          {section === 'zones' && <ZonesSection />}
          {section === 'hours' && <StoreHoursSection onDirtyChange={setDirty} />}
          {section === 'waiting' && <WaitingTimeSection onDirtyChange={setDirty} />}
          {section === 'tagging' && <TaggingSettingsSection onDirtyChange={setDirty} />}
        </div>
      </div>
    </div>
  );
};
