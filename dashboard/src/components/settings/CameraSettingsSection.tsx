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
  NoticeState,
  Notice,
  SaveBar,
  SectionCard,
  SettingRow,
  SettingsSectionProps,
  Switch,
} from './ui';
import { useReportDirty } from './useReportDirty';
import { btnGhost, btnPrimary, btnSecondary, inputClass } from './styles';

type EntryLine = NonNullable<CameraChannelConfig['entry_line']>;
const DEFAULT_LINE: EntryLine = { enabled: true, p1: [200, 500], p2: [1000, 500], direction: 'both' };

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

export const CameraSettingsSection: React.FC<SettingsSectionProps> = ({ onDirtyChange }) => {
  const [config, setConfig] = useState<DynamicCameraConfig>(DEFAULT_CAMERA_CONFIG);
  const [savedJson, setSavedJson] = useState<string>(JSON.stringify(DEFAULT_CAMERA_CONFIG));
  const [selected, setSelected] = useState<string>('101');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<NoticeState>(null);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<StreamTestResult | null>(null);
  const [showSource, setShowSource] = useState(false);

  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState({ channel: '', name: '', source: '', location: '', isExit: false });
  const [addError, setAddError] = useState<string | null>(null);

  const dirty = !loading && JSON.stringify(config) !== savedJson;
  useReportDirty(dirty, onDirtyChange);

  const flash = (n: NoticeState) => {
    setNotice(n);
    setTimeout(() => setNotice(null), n?.tone === 'error' ? 6000 : 3500);
  };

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
      setNotice({ tone: 'error', text: 'Couldn’t load camera settings. Check the backend is running, then reload the page.' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const channels = Object.keys(config.cameras);
  const cam: CameraChannelConfig = config.cameras[selected] || newCamera(selected);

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
      const res = await cameraService.saveCameraConfig(config);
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
    selectChannel(remaining[0]);
    await cameraService.deleteCameraChannel(selected);
    await cameraService.saveCameraConfig(next);
    markSaved(next);
    flash({ tone: 'success', text: `Removed “${removedName}”.` });
  };

  const openAdd = () => {
    setAddForm({ channel: '', name: '', source: '', location: '', isExit: false });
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
      name: addForm.name.trim() || base?.name || (addForm.isExit ? `Exit camera ${ch}` : `Camera ${ch}`),
      camera_id: base?.camera_id,
      source: addForm.source.trim(),
      location: addForm.location.trim() || base?.location || '',
      confidence: base?.confidence ?? config.confidence,
      min_feet_y: base?.min_feet_y ?? 0.08,
      is_entrance: addForm.isExit ? false : base?.is_entrance,
      is_exit: addForm.isExit,
      entry_line: base?.entry_line || DEFAULT_LINE,
      exclusion_zones: base?.exclusion_zones || [],
      sections: base?.sections || [],
    };
    const next: DynamicCameraConfig = { ...config, cameras: { ...config.cameras, [ch]: added } };
    setAddOpen(false);
    selectChannel(ch);
    const res = await cameraService.saveCameraConfig(next);
    markSaved(res?.config || next);
    flash({ tone: 'success', text: `Added “${added.name}”. Start a detector for channel ${ch} to begin counting.` });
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
        notice={notice && <Notice notice={notice} onDismiss={() => setNotice(null)} />}
      >
        {/* Camera picker */}
        <div className="py-5">
          <div role="tablist" aria-label="Cameras" className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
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
                  className={`min-w-[9.5rem] max-w-[15rem] shrink-0 rounded-xl border px-3.5 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                    on ? 'border-blue-600 bg-blue-50/60 ring-1 ring-blue-600' : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <span className={`block truncate text-sm font-semibold ${on ? 'text-blue-800' : 'text-slate-800'}`}>
                    {c?.name || `Camera ${ch}`}
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-xs text-slate-500">
                    Channel {ch}
                    {config.default_channel === ch && <Star className="h-3 w-3 fill-current text-amber-500" aria-label="Default" />}
                    {c?.is_exit && <span className="rounded bg-amber-100 px-1.5 text-[11px] font-medium text-amber-800">Exit</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <SettingRow title="Camera details" description="How this camera appears across the dashboard.">
          <div className="grid gap-4 sm:grid-cols-2">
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
            id="cam-exit"
            checked={Boolean(cam.is_exit)}
            onChange={(v) => updateCam({ is_exit: v, ...(v ? { is_entrance: false } : {}) })}
            label="Exit camera"
            description="Staff seen on this camera are checked out automatically."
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
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-400 hover:text-slate-700"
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
                  className={`flex cursor-pointer gap-3 rounded-xl border p-4 focus-within:ring-2 focus-within:ring-blue-600 ${
                    on ? 'border-blue-600 bg-blue-50/50 ring-1 ring-blue-600' : 'border-slate-200 hover:border-slate-300'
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
                  { exit: false, title: 'Entrance or floor', body: 'Counts and follows visitors' },
                  { exit: true, title: 'Exit', body: 'Checks staff out automatically' },
                ].map((t) => (
                  <label
                    key={t.title}
                    className={`cursor-pointer rounded-lg border p-3 focus-within:ring-2 focus-within:ring-blue-600 ${
                      addForm.isExit === t.exit ? 'border-blue-600 bg-blue-50/50 ring-1 ring-blue-600' : 'border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <input
                      type="radio"
                      name="camera-type"
                      className="sr-only"
                      checked={addForm.isExit === t.exit}
                      onChange={() => setAddForm({ ...addForm, isExit: t.exit })}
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
