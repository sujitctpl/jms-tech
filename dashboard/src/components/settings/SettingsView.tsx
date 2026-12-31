import React, { useEffect, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { Clock, KeyRound, Layers, Settings as SettingsIcon, Tag, Timer, Video, LucideIcon } from 'lucide-react';
import { PageTitle } from '../layout/PageTitle';
import { HeaderActions } from '../layout/HeaderActions';
import { useShowroom } from '../../context/ShowroomContext';
import { useConfirmDialog } from '../common/ConfirmDialog';
import { useAuth } from '../../context/AuthContext';
import { cameraService } from '../../services/cameraService';
import { CameraSettingsSection } from './CameraSettingsSection';
import { ZonesSection } from './ZonesSection';
import { StoreHoursSection } from './StoreHoursSection';
import { WaitingTimeSection } from './WaitingTimeSection';
import { TaggingSettingsSection } from './TaggingSettingsSection';
import { AccountSecuritySection } from './AccountSecuritySection';
import { formatTime12 } from './styles';

type SectionId = 'cameras' | 'zones' | 'hours' | 'waiting' | 'tagging' | 'account';

const SECTIONS: { id: SectionId; label: string; icon: LucideIcon }[] = [
  { id: 'cameras', label: 'Cameras', icon: Video },
  { id: 'zones', label: 'Floor zones', icon: Layers },
  { id: 'waiting', label: 'Waiting time', icon: Timer },
  { id: 'tagging', label: 'Visitor tagging', icon: Tag },
  { id: 'hours', label: 'Store hours', icon: Clock },
  { id: 'account', label: 'Admin password', icon: KeyRound },
];

// Older links used the previous tab names.
const ALIASES: Record<string, SectionId> = { detection: 'zones', schedule: 'hours' };

export const SettingsView: React.FC = () => {
  const { user, hasPermission } = useAuth();
  const isSuperadmin = user?.role === 'superadmin';
  const { storeHours, isStoreCurrentlyOpen, waitingConfig, taggingConfig, departments } = useShowroom();
  const { confirm } = useConfirmDialog();
  const [params, setParams] = useSearchParams();
  const [dirty, setDirty] = useState(false);
  const [cameraCount, setCameraCount] = useState<number | null>(null);

  const canCameras = isSuperadmin && hasPermission('manage_cameras_zones');
  const canStoreSettings = isSuperadmin && hasPermission('manage_store_settings');
  const visibleSections = SECTIONS.filter((s) => {
    if (!isSuperadmin) return false;
    if (s.id === 'cameras' || s.id === 'zones') return canCameras;
    if (s.id === 'hours' || s.id === 'waiting' || s.id === 'tagging') return canStoreSettings;
    return true;
  });

  const raw = params.get('section') || visibleSections[0]?.id || 'account';
  const candidate: SectionId = SECTIONS.some((s) => s.id === raw) ? (raw as SectionId) : ALIASES[raw] || 'account';
  const section: SectionId = visibleSections.some((s) => s.id === candidate) ? candidate : (visibleSections[0]?.id || 'account');

  // Load camera count once when opening Settings on a non-camera tab;
  // when on 'cameras', CameraSettingsSection reports the count on load/save.
  useEffect(() => {
    if (!isSuperadmin || section === 'cameras' || cameraCount !== null) return;
    let cancelled = false;
    cameraService
      .getCameraConfig()
      .then((c) => !cancelled && c?.cameras && setCameraCount(Object.keys(c.cameras).length))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [section, cameraCount]);

  const go = async (id: SectionId) => {
    if (id === section) return;
    if (dirty) {
      const ok = await confirm({
        title: 'Unsaved Changes',
        message: 'You have unsaved changes in this section. Leave without saving?',
        confirmLabel: 'Leave',
        cancelLabel: 'Stay',
        tone: 'warning',
      });
      if (!ok) return;
    }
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
    waiting: `Alert after ${waitingConfig.slaCutoffMinutes} min`,
    tagging: storeName || `${taggingConfig.purposes.filter((p) => p.isActive).length} purposes`,
    account: user?.email || 'Change password',
  };

  if (!isSuperadmin) {
    return <Navigate to="/dashboard" replace />;
  }

  return (
    <div className="w-full space-y-3 pb-6">
      <header className="page-header flex items-center justify-between gap-3">
        <PageTitle icon={SettingsIcon} title="Settings" />
        <HeaderActions className="hidden lg:flex" />
      </header>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[15rem_minmax(0,1fr)] lg:items-start">
        <nav aria-label="Settings sections" className="min-w-0 lg:sticky lg:top-24">
          <ul className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1 lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0 lg:pb-0">
            {visibleSections.map(({ id, label, icon: Icon }) => {
              const on = id === section;
              return (
                <li key={id} className="shrink-0">
                  <button
                    type="button"
                    onClick={() => go(id)}
                    aria-current={on ? 'page' : undefined}
                    className={`group flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors duration-200 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                      on ? 'bg-blue-50 shadow-sm ring-1 ring-blue-300' : 'hover:bg-blue-50 hover:ring-1 hover:ring-blue-200'
                    }`}
                  >
                    <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${on ? 'text-blue-600' : 'text-slate-400 group-hover:text-blue-600'}`} />
                    <span className="min-w-0">
                      <span className={`block whitespace-nowrap text-sm font-semibold ${on ? 'text-blue-900' : 'text-slate-700 group-hover:text-blue-800'}`}>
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
          {section === 'cameras' && (
            <CameraSettingsSection onDirtyChange={setDirty} onCameraCountChange={setCameraCount} />
          )}
          {section === 'zones' && <ZonesSection />}
          {section === 'hours' && <StoreHoursSection onDirtyChange={setDirty} />}
          {section === 'waiting' && <WaitingTimeSection onDirtyChange={setDirty} />}
          {section === 'tagging' && <TaggingSettingsSection onDirtyChange={setDirty} />}
          {section === 'account' && <AccountSecuritySection onDirtyChange={setDirty} />}
        </div>
      </div>
    </div>
  );
};
