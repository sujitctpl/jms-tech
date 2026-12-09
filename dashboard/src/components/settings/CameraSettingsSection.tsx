import React, { useCallback, useEffect, useState } from 'react';
import { Activity, Eye, EyeOff, Plus, Star, Trash2 } from 'lucide-react';
import {
  cameraService,
  DynamicCameraConfig,
  CameraChannelConfig,
  DEFAULT_CAMERA_CONFIG,
  StreamTestResult,
} from '../../services/cameraService';
import {
  Field,
  Modal,
  Notice,
  SaveBar,
  SectionCard,
  SettingRow,
  SettingsSectionProps,
  Switch } from './ui';
import { useNotice } from './useNotice';
import { useReportDirty } from './useReportDirty';
import { btnGhost, btnPrimary, btnSecondary, inputClass } from './styles';

type EntryLine = NonNullable<CameraChannelConfig['entry_line']>;
// Points are 0..1 fractions of the camera frame, so the line fits any stream resolution.
const DEFAULT_LINE: EntryLine = { enabled: true, p1: [0.15, 0.7], p2: [0.8, 0.7], direction: 'both' };

const MODELS = [
  {
    model: 'models/yolo26s.pt',
    imgsz: 1024,
    title: 'Standard',
    body: 'Faster. Right for entrance cameras and normal-sized floors.',
    meta: 'YOLO26 small · 1024 px',
  },
  {
    model: 'models/yolo26m.pt',
    imgsz: 1280,
    title: 'High accuracy',
    body: 'Better at spotting people far from the camera or on large floors. Needs a stronger computer.',
    meta: 'YOLO26 medium · 1280 px',
  },
];

const newCamera = (ch: string): CameraChannelConfig => ({
  name: `Camera ${ch}`,
  source: '',
  location: '',
  confidence: DEFAULT_CAMERA_CONFIG.confidence,
  min_feet_y: 0.08,
  allow_standalone_faces: false,
  is_active: true,
  entry_line: DEFAULT_LINE,
});

/**
 * The backend owns `archived_camera_profiles` (removing a camera archives its calibration there).
 * Sending the copy loaded with the page would overwrite archives made since, so it is never sent.
 */
const toPayload = (c: DynamicCameraConfig): DynamicCameraConfig => {
  const { archived_camera_profiles: _archived, ...rest } = c;
  return rest as DynamicCameraConfig;
};

// Unset means the detector's default: only channel 101 is an entrance.
const isEntranceCam = (ch: string, c?: CameraChannelConfig) => c?.is_entrance ?? ch === '101';

// Only one camera can be the entry camera (it alone counts walk-ins and visitor exits). Marking one
// unmarks the others; the backend enforces the same rule on save.
const withSingleEntrance = (cameras: Record<string, CameraChannelConfig>, entrance: string) =>
  Object.fromEntries(
    Object.entries(cameras).map(([ch, c]) => [ch, { ...c, is_entrance: ch === entrance }]),
  ) as Record<string, CameraChannelConfig>;

export const CameraSettingsSection: React.FC<SettingsSectionProps> = ({ onDirtyChange }) => {
  const [config, setConfig] = useState<DynamicCameraConfig>(DEFAULT_CAMERA_CONFIG);
  const [savedJson, setSavedJson] = useState<string>(JSON.stringify(DEFAULT_CAMERA_CONFIG));
  const [selected, setSelected] = useState<string>('101');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, flash] = useNotice();

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<StreamTestResult | null>(null);
  const [showSource, setShowSource] = useState(false);

  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState({ channel: '', name: '', source: '', location: '', isEntrance: false });
  const [addError, setAddError] = useState<string | null>(null);

  const dirty = !loading && JSON.stringify(config) !== savedJson;
  useReportDirty(dirty, onDirtyChange);

  const markSaved = (c: DynamicCameraConfig) => {
    setConfig(c);
    setSavedJson(JSON.stringify(c));
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await cameraService.getCameraConfig();
      if (data?.cameras) {
        markSaved(data);
        const channels = Object.keys(data.cameras);
        setSelected((cur) => (data.cameras[cur] ? cur : data.default_channel || channels[0]));
      }
    } catch {
      flash({ tone: 'error', text: 'Couldn’t load camera settings. Check the backend is running, then reload the page.' });
    } finally {
      setLoading(false);
    }
  }, [flash]);

  useEffect(() => {
    load();
  }, [load]);

  const channels = Object.keys(config.cameras);
  const cam: CameraChannelConfig = config.cameras[selected] || newCamera(selected);
  const entranceChannel = channels.find((ch) => isEntranceCam(ch, config.cameras[ch]));
  const entranceName = (ch?: string) => (ch ? config.cameras[ch]?.name || `Camera ${ch}` : '');

  const setEntrance = (on: boolean) => {
    if (!on) return updateCam({ is_entrance: false });
    const previous = entranceChannel && entranceChannel !== selected ? entranceChannel : undefined;
    setConfig((prev) => ({
      ...prev,
      cameras: withSingleEntrance({ ...prev.cameras, [selected]: { ...cam, is_exit: false } }, selected),
    }));
    if (previous) {
      flash({
        tone: 'success',
        text: `Entry camera moved from “${entranceName(previous)}” to “${cam.name || `Camera ${selected}`}”. Save to apply, then restart both detectors.`,
      });
    }
  };

  const updateCam = (updates: Partial<CameraChannelConfig>) =>
    setConfig((prev) => ({ ...prev, cameras: { ...prev.cameras, [selected]: { ...cam, ...updates } } }));

  const selectChannel = (ch: string) => {
    setSelected(ch);
    setTestResult(null);
    setShowSource(false);
  };

  const saveAll = async () => {
    setSaving(true);
    try {
      const res = await cameraService.saveCameraConfig(toPayload(config));
      if (res.success) {
        markSaved(res.config || config);
        flash({ tone: 'success', text: 'Camera settings saved. Running detectors pick them up automatically.' });
      } else {
        flash({ tone: 'error', text: res.message || 'Couldn’t save camera settings. Try again.' });
      }
    } catch (err) {
      flash({ tone: 'error', text: err instanceof Error ? err.message : 'Couldn’t save camera settings. Try again.' });
    } finally {
      setSaving(false);
    }
  };

  const testStream = async () => {
    if (!cam.source) {
      setTestResult({ online: false, error: 'Enter a stream address first.' });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await cameraService.testStream(cam.source));
    } catch (err) {
      setTestResult({ online: false, error: err instanceof Error ? err.message : 'The connection test didn’t respond.' });
    } finally {
      setTesting(false);
    }
  };

  const deleteChannel = async () => {
    if (channels.length <= 1) {
      flash({ tone: 'error', text: 'You need at least one camera. Add another before removing this one.' });
      return;
    }
    if (!window.confirm(`Remove “${cam.name}” (channel ${selected})? Its line and zone settings are kept in case you add it back.`)) return;
    const cameras = { ...config.cameras };
    delete cameras[selected];
    const remaining = Object.keys(cameras);
    const next: DynamicCameraConfig = {
      ...config,
      cameras,
      default_channel: config.default_channel === selected ? remaining[0] : config.default_channel,
    };
    const removedName = cam.name;
    const removedChannel = selected;
    // Archives the camera's calibration on the backend; the save below must not overwrite that archive.
    if (!(await cameraService.deleteCameraChannel(removedChannel))) {
      flash({ tone: 'error', text: `Couldn’t remove “${removedName}”. Check the backend is running and try again.` });
      return;
    }
    selectChannel(remaining[0]);
    const res = await cameraService.saveCameraConfig(toPayload(next));
    if (!res.success) {
      markSaved(next);
      flash({ tone: 'error', text: `Removed “${removedName}”, but the default camera wasn’t updated: ${res.message}` });
      return;
    }
    markSaved(res.config || next);
    flash({ tone: 'success', text: `Removed “${removedName}”.` });
  };

  const openAdd = () => {
    setAddForm({ channel: '', name: '', source: '', location: '', isEntrance: false });
    setAddError(null);
    setAddOpen(true);
  };
  const closeAdd = useCallback(() => setAddOpen(false), []);

  const submitAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const ch = addForm.channel.trim().replace(/[^a-zA-Z0-9_]/g, '');
    if (!ch) return setAddError('Enter a channel number, for example 501.');
    if (config.cameras[ch]) return setAddError(`Channel ${ch} is already set up.`);
    if (!addForm.source.trim()) return setAddError('Enter the stream address.');

    // Reuse an archived profile (or the built-in template) so a re-added camera keeps its calibration.
    const archived = config.archived_camera_profiles?.[ch];
    const template = DEFAULT_CAMERA_CONFIG.cameras[ch];
    const base = archived || template;
    const added: CameraChannelConfig = {
      ...newCamera(ch),
      name: addForm.name.trim() || base?.name || `Camera ${ch}`,
      camera_id: base?.camera_id,
      source: addForm.source.trim(),
      location: addForm.location.trim() || base?.location || '',
      confidence: base?.confidence ?? config.confidence,
      min_feet_y: base?.min_feet_y ?? 0.08,
      is_entrance: addForm.isEntrance,
      is_exit: false,
      entry_line: base?.entry_line || DEFAULT_LINE,
      exclusion_zones: base?.exclusion_zones || [],
      sections: base?.sections || [],
    };
    const withAdded = { ...config.cameras, [ch]: added };
    const replaced = addForm.isEntrance && entranceChannel ? entranceChannel : undefined;
    const next: DynamicCameraConfig = {
      ...config,
      cameras: addForm.isEntrance ? withSingleEntrance(withAdded, ch) : withAdded,
    };
    const res = await cameraService.saveCameraConfig(toPayload(next));
    if (!res.success) {
      // Keep the dialog open with what was typed, so nothing is lost.
      setAddError(res.message || 'Couldn’t add the camera. Try again.');
      return;
    }
    setAddOpen(false);
    selectChannel(ch);
    markSaved(res.config || next);
    flash({
      tone: 'success',
      text: replaced
        ? `Added “${added.name}” as the entry camera; “${entranceName(replaced)}” is now a floor camera. Restart both detectors.`
        : `Added “${added.name}”. Start a detector for channel ${ch} to begin counting.`,
    });
  };

  const activeModel = config.model || MODELS[0].model;

  return (
    <>
      <SectionCard
        title="Cameras"
        description="Connect your CCTV cameras and set where visitors are counted as they walk in."
        actions={
          <button type="button" onClick={openAdd} className={btnPrimary}>
            <Plus className="h-4 w-4" />
            Add camera
          </button>
        }
        notice={notice && <Notice notice={notice} onDismiss={() => flash(null)} />}
      >
        {/* Camera picker */}
        <div className="py-5">
          <div role="tablist" aria-label="Cameras" className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {channels.map((ch) => {
              const c = config.cameras[ch];
              const on = ch === selected;
              return (
                <button
                  key={ch}
                  type="button"
                  role="tab"
                  aria-selected={on}
                  onClick={() => selectChannel(ch)}
                  className={`min-w-0 rounded-xl border px-3.5 py-2.5 text-left transition-[border-color,background-color,color,box-shadow] duration-200 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                    on ? 'border-blue-600 bg-blue-50/60 ring-1 ring-blue-600' : 'border-slate-200 bg-white hover:border-blue-400 hover:bg-blue-50/50'
                  }`}
                >
                  <span className={`block truncate text-sm font-semibold ${on ? 'text-blue-800' : 'text-slate-800'}`}>
                    {c?.name || `Camera ${ch}`}
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-xs text-slate-500">
                    Channel {ch}
                    {config.default_channel === ch && <Star className="h-3 w-3 fill-current text-amber-500" aria-label="Default" />}
                    {isEntranceCam(ch, c) && (
                      <span className="rounded bg-emerald-100 px-1.5 text-[11px] font-medium text-emerald-800">Entrance</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <SettingRow title="Camera details" description="How this camera appears across the dashboard.">
          <div className="grid gap-4">
            <Field label="Name" htmlFor="cam-name">
              <input
                id="cam-name"
                value={cam.name}
                onChange={(e) => updateCam({ name: e.target.value })}
                placeholder="Main entrance"
                className={inputClass}
              />
            </Field>
            <Field label="Location" htmlFor="cam-location">
              <input
                id="cam-location"
                value={cam.location || ''}
                onChange={(e) => updateCam({ location: e.target.value })}
                placeholder="Glass doors, ground floor"
                className={inputClass}
              />
            </Field>
          </div>
          <Switch
            id="cam-entrance"
            checked={isEntranceCam(selected, cam)}
            onChange={setEntrance}
            label="Entry camera"
            description={`Visitors are counted in and out as they cross this camera's entry line. Only one camera can be the entry camera${
              entranceChannel && entranceChannel !== selected ? `: turning this on turns it off on “${entranceName(entranceChannel)}”` : ''
            }. Off: this camera only follows visitors already inside. Restart the camera's detector after changing this.`}
          />
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {config.default_channel === selected ? (
              <span className="inline-flex items-center gap-1.5 text-[13px] text-slate-600">
                <Star className="h-3.5 w-3.5 fill-current text-amber-500" />
                Default camera: opens first on the detector
              </span>
            ) : (
              <button
                type="button"
                className={btnSecondary}
                onClick={() => setConfig((p) => ({ ...p, default_channel: selected }))}
              >
                <Star className="h-4 w-4" />
                Make default camera
              </button>
            )}
            <button type="button" onClick={deleteChannel} className={`${btnGhost} ml-auto text-red-600 hover:bg-red-50 hover:text-red-700`}>
              <Trash2 className="h-4 w-4" />
              Remove camera
            </button>
          </div>
        </SettingRow>

        <SettingRow
          title="Video stream"
          description="The RTSP address from your recorder, a USB camera number such as 0, or a video file path."
        >
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <input
                aria-label="Stream address"
                type={showSource ? 'text' : 'password'}
                value={cam.source}
                onChange={(e) => {
                  updateCam({ source: e.target.value });
                  setTestResult(null);
                }}
                placeholder="rtsp://user:password@192.168.1.10:554/Streaming/Channels/101"
                autoComplete="off"
                className={`${inputClass} pr-10 font-mono text-[13px]`}
              />
              <button
                type="button"
                onClick={() => setShowSource((s) => !s)}
                aria-label={showSource ? 'Hide stream address' : 'Show stream address'}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-400 hover:text-blue-700 transition-colors duration-200 ease-out"
              >
                {showSource ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            <button type="button" onClick={testStream} disabled={testing} className={btnSecondary}>
              <Activity className={`h-4 w-4 ${testing ? 'animate-pulse' : ''}`} />
              {testing ? 'Testing…' : 'Test connection'}
            </button>
          </div>
          {testResult && (
            <Notice
              notice={{
                tone: testResult.online ? 'success' : 'error',
                text: testResult.online
                  ? `Connected${testResult.resolution ? `: ${testResult.resolution[0]}×${testResult.resolution[1]}` : ''}${
                      testResult.fps ? ` at ${testResult.fps} fps` : ''
                    }.`
                  : testResult.error || testResult.message || 'Couldn’t connect. Check the address, username and password.',
              }}
            />
          )}
        </SettingRow>

        <SettingRow
          title="Detection model"
          description="Applies to every camera. Restart the detectors after switching."
        >
          <div role="radiogroup" aria-label="Detection model" className="grid gap-3 sm:grid-cols-2">
            {MODELS.map((m) => {
              const on = activeModel === m.model;
              return (
                <label
                  key={m.model}
                  className={`flex cursor-pointer gap-3 rounded-xl border p-4 transition-[border-color,background-color,color,box-shadow] duration-200 ease-out focus-within:ring-2 focus-within:ring-blue-600 ${
                    on ? 'border-blue-600 bg-blue-50/50 ring-1 ring-blue-600' : 'border-slate-200 hover:border-blue-400 hover:bg-blue-50/50'
                  }`}
                >
                  <input
                    type="radio"
                    name="detection-model"
                    checked={on}
                    onChange={() => setConfig((p) => ({ ...p, model: m.model, imgsz: m.imgsz }))}
                    className="mt-1 h-4 w-4 accent-blue-600"
                  />
                  <span>
                    <span className="block text-sm font-semibold text-slate-900">{m.title}</span>
                    <span className="mt-1 block text-[13px] leading-relaxed text-slate-600">{m.body}</span>
                    <span className="mt-2 block text-xs text-slate-400">{m.meta}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </SettingRow>
      </SectionCard>

      <SaveBar visible={dirty} saving={saving} onSave={saveAll} onDiscard={() => setConfig(JSON.parse(savedJson))} />

      {addOpen && (
        <Modal title="Add camera" description="Connect another CCTV channel to visitor counting." onClose={closeAdd}>
          <form onSubmit={submitAdd} className="space-y-4">
            <fieldset>
              <legend className="mb-1.5 text-[13px] font-medium text-slate-700">Camera type</legend>
              <div className="grid grid-cols-2 gap-2">
                {[
                  {
                    entrance: true,
                    title: 'Entry camera',
                    body: entranceChannel
                      ? `Counts visitors in and out. Replaces “${entranceName(entranceChannel)}”`
                      : 'Counts visitors in and out',
                  },
                  { entrance: false, title: 'Floor camera', body: 'Follows visitors already inside' },
                ].map((t) => (
                  <label
                    key={t.title}
                    className={`cursor-pointer rounded-lg border p-3 focus-within:ring-2 focus-within:ring-blue-600 ${
                      addForm.isEntrance === t.entrance ? 'border-blue-600 bg-blue-50/50 ring-1 ring-blue-600' : 'border-slate-200 hover:border-blue-400 hover:bg-blue-50/50'
                    }`}
                  >
                    <input
                      type="radio"
                      name="camera-type"
                      className="sr-only"
                      checked={addForm.isEntrance === t.entrance}
                      onChange={() => setAddForm({ ...addForm, isEntrance: t.entrance })}
                    />
                    <span className="block text-sm font-semibold text-slate-900">{t.title}</span>
                    <span className="mt-0.5 block text-xs text-slate-500">{t.body}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="grid grid-cols-[7rem_1fr] gap-3">
              <Field label="Channel" htmlFor="add-ch">
                <input
                  id="add-ch"
                  autoFocus
                  value={addForm.channel}
                  onChange={(e) => setAddForm({ ...addForm, channel: e.target.value })}
                  placeholder="501"
                  className={`${inputClass} font-mono`}
                />
              </Field>
              <Field label="Name" htmlFor="add-name">
                <input
                  id="add-name"
                  value={addForm.name}
                  onChange={(e) => setAddForm({ ...addForm, name: e.target.value })}
                  placeholder="Service bay"
                  className={inputClass}
                />
              </Field>
            </div>
            <Field label="Stream address" htmlFor="add-source" hint="RTSP address, USB camera number (0) or a video file path.">
              <input
                id="add-source"
                value={addForm.source}
                onChange={(e) => setAddForm({ ...addForm, source: e.target.value })}
                placeholder="rtsp://user:password@192.168.1.10:554/Streaming/Channels/501"
                autoComplete="off"
                className={`${inputClass} font-mono text-[13px]`}
              />
            </Field>
            <Field label="Location (optional)" htmlFor="add-location">
              <input
                id="add-location"
                value={addForm.location}
                onChange={(e) => setAddForm({ ...addForm, location: e.target.value })}
                placeholder="Workshop entrance"
                className={inputClass}
              />
            </Field>
            {addError && <Notice notice={{ tone: 'error', text: addError }} />}
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
              <button type="button" onClick={closeAdd} className={btnSecondary}>
                Cancel
              </button>
              <button type="submit" className={btnPrimary}>
                Add camera
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
};
