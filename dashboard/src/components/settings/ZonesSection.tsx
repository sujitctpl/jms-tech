import React, { useCallback, useEffect, useState } from 'react';
import { Pencil, Plus, RefreshCw, Trash2, Video } from 'lucide-react';
import { useShowroom } from '../../context/ShowroomContext';
import { cameraService, CameraModel, DepartmentModel } from '../../services/cameraService';
import { Field, Modal, NoticeState, Notice, SectionCard, Switch } from './ui';
import { btnIcon, btnIconDanger, btnPrimary, btnSecondary, inputClass } from './styles';

const ZONE_COLORS = ['#00D7FF', '#10B981', '#F59E0B', '#8B5CF6', '#F43F5E', '#3B82F6', '#FF8C00', '#14B8A6'];

const slugify = (name: string) =>
  name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

type ZoneForm = { id: string; name: string; color: string; cameraId: string; isActive: boolean };
const EMPTY_FORM: ZoneForm = { id: '', name: '', color: ZONE_COLORS[0], cameraId: '', isActive: true };

export const ZonesSection: React.FC = () => {
  const { refreshDepartments } = useShowroom();
  const [zones, setZones] = useState<DepartmentModel[]>([]);
  const [cameras, setCameras] = useState<CameraModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<NoticeState>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ZoneForm | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const flash = (n: NoticeState) => {
    setNotice(n);
    if (n?.tone === 'success') setTimeout(() => setNotice(null), 3500);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [z, c] = await Promise.all([cameraService.listDepartments(), cameraService.listCameras()]);
      setZones(z || []);
      setCameras(c || []);
    } catch {
      setNotice({ tone: 'error', text: 'Couldn’t load floor zones. Check the backend is running, then reload.' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const openAdd = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setFormError(null);
  };

  const openEdit = (z: DepartmentModel) => {
    setEditingId(z.id);
    setForm({ id: z.id, name: z.name, color: z.color || ZONE_COLORS[0], cameraId: z.camera_id || '', isActive: z.is_active });
    setFormError(null);
  };

  const closeForm = useCallback(() => setForm(null), []);

  const saveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    const name = form.name.trim();
    if (!name) return setFormError('Enter a zone name.');
    if (!editingId && !form.id) return setFormError('Enter a zone ID using letters, numbers and underscores.');
    if (!editingId && zones.some((z) => z.id === form.id)) return setFormError(`A zone with the ID "${form.id}" already exists.`);

    setSaving(true);
    try {
      if (editingId) {
        const updated = await cameraService.updateDepartment(editingId, {
          name,
          color: form.color,
          camera_id: form.cameraId || null,
          is_active: form.isActive,
        });
        if (updated) setZones((prev) => prev.map((z) => (z.id === editingId ? { ...z, ...updated } : z)));
        flash({ tone: 'success', text: `Saved “${name}”.` });
      } else {
        const created = await cameraService.createDepartment({
          id: form.id,
          name,
          color: form.color,
          camera_id: form.cameraId || null,
          is_active: form.isActive,
        });
        if (created) setZones((prev) => [...prev, created]);
        flash({ tone: 'success', text: `Added “${name}”. Draw its area on the detector screen next.` });
      }
      setForm(null);
      refreshDepartments();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Couldn’t save the zone. Try again.');
    } finally {
      setSaving(false);
    }
  };

  const toggleZone = async (z: DepartmentModel) => {
    try {
      const updated = await cameraService.updateDepartment(z.id, { is_active: !z.is_active });
      if (updated) {
        setZones((prev) => prev.map((d) => (d.id === z.id ? { ...d, is_active: !d.is_active } : d)));
        refreshDepartments();
      }
    } catch {
      flash({ tone: 'error', text: `Couldn’t turn ${z.is_active ? 'off' : 'on'} “${z.name}”. Try again.` });
    }
  };

  const deleteZone = async (z: DepartmentModel) => {
    if (!window.confirm(`Delete “${z.name}”? Its area will be removed from the detector screen.`)) return;
    try {
      const ok = await cameraService.deleteDepartment(z.id);
      if (ok) {
        setZones((prev) => prev.filter((d) => d.id !== z.id));
        refreshDepartments();
        flash({ tone: 'success', text: `Deleted “${z.name}”.` });
      }
    } catch {
      flash({ tone: 'error', text: `Couldn’t delete “${z.name}”. Try again.` });
    }
  };

  const activeIds = zones.filter((z) => z.is_active).map((z) => z.id);

  return (
    <>
      <SectionCard
        title="Floor zones"
        description="Areas of the showroom, such as the sales desk or service counter. Time spent in each zone appears on visitor records."
        actions={
          <>
            <button type="button" onClick={load} className={btnIcon} aria-label="Reload zones" title="Reload zones">
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin motion-reduce:animate-none' : ''}`} />
            </button>
            <button type="button" onClick={openAdd} className={btnPrimary}>
              <Plus className="h-4 w-4" />
              Add zone
            </button>
          </>
        }
        notice={notice && <Notice notice={notice} onDismiss={() => setNotice(null)} />}
      >
        <div className="py-4">
          {loading && zones.length === 0 ? (
            <p className="py-10 text-center text-sm text-slate-500">Loading zones…</p>
          ) : zones.length === 0 ? (
            <div className="py-12 text-center">
              <p className="text-sm font-medium text-slate-800">No floor zones yet</p>
              <p className="mx-auto mt-1 max-w-sm text-[13px] text-slate-500">
                Add your first zone, for example Sales desk or Service counter, then draw its area on the detector screen.
              </p>
              <button type="button" onClick={openAdd} className={`${btnPrimary} mt-4`}>
                <Plus className="h-4 w-4" />
                Add zone
              </button>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {zones.map((z) => {
                const cam = cameras.find((c) => c.id === z.camera_id);
                const keyIdx = activeIds.indexOf(z.id);
                const drawn = !!z.box && z.box.some((b) => b > 0);
                return (
                  <li key={z.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3.5">
                    <span
                      className="h-8 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: z.color || ZONE_COLORS[0], opacity: z.is_active ? 1 : 0.35 }}
                      aria-hidden
                    />
                    <div className="min-w-[10rem] flex-1">
                      <p className={`text-sm font-semibold ${z.is_active ? 'text-slate-900' : 'text-slate-400'}`}>{z.name}</p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-500">
                        <span className="inline-flex items-center gap-1">
                          <Video className="h-3 w-3" />
                          {cam ? cam.name : 'All cameras'}
                        </span>
                        {drawn ? (
                          <span>Area drawn</span>
                        ) : (
                          <span className="text-amber-700">Area not drawn yet</span>
                        )}
                        {keyIdx >= 0 && <span>Detector key {keyIdx + 2}</span>}
                      </p>
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={z.is_active}
                        aria-label={`${z.is_active ? 'Turn off' : 'Turn on'} ${z.name}`}
                        title={z.is_active ? 'On' : 'Off'}
                        onClick={() => toggleZone(z)}
                        className={`relative mr-2 inline-flex h-6 w-10 shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 ${
                          z.is_active ? 'bg-blue-600' : 'bg-slate-300'
                        }`}
                      >
                        <span
                          className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${
                            z.is_active ? 'translate-x-4' : ''
                          }`}
                        />
                      </button>
                      <button type="button" onClick={() => openEdit(z)} className={btnIcon} aria-label={`Edit ${z.name}`}>
                        <Pencil className="h-4 w-4" />
                      </button>
                      <button type="button" onClick={() => deleteZone(z)} className={btnIconDanger} aria-label={`Delete ${z.name}`}>
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="py-5 text-[13px] leading-relaxed text-slate-500">
          <span className="font-medium text-slate-700">Drawing a zone’s area: </span>
          on the detector window, press the zone’s key (shown above), then click and drag a box over that part of the floor.
          It saves automatically.
        </div>
      </SectionCard>

      {form && (
        <Modal
          title={editingId ? `Edit ${form.name || 'zone'}` : 'Add floor zone'}
          description={editingId ? undefined : 'After adding it, draw the zone’s area on the detector screen.'}
          onClose={closeForm}
        >
          <form onSubmit={saveForm} className="space-y-4">
            <Field label="Name" htmlFor="zone-name">
              <input
                id="zone-name"
                autoFocus
                value={form.name}
                onChange={(e) =>
                  setForm({ ...form, name: e.target.value, id: editingId ? form.id : slugify(e.target.value) })
                }
                placeholder="For example, Sales desk"
                className={inputClass}
              />
            </Field>

            <Field
              label="Zone ID"
              htmlFor="zone-id"
              hint={editingId ? 'The ID can’t be changed after the zone is created.' : 'Used in reports. Filled in from the name.'}
            >
              <input
                id="zone-id"
                value={form.id}
                disabled={!!editingId}
                onChange={(e) => setForm({ ...form, id: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })}
                placeholder="sales_desk"
                className={`${inputClass} font-mono text-[13px]`}
              />
            </Field>

            <Field label="Colour on the detector screen">
              <div className="flex flex-wrap items-center gap-2">
                {ZONE_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setForm({ ...form, color: c })}
                    aria-label={`Colour ${c}`}
                    aria-pressed={form.color.toLowerCase() === c.toLowerCase()}
                    className={`h-7 w-7 rounded-full border-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                      form.color.toLowerCase() === c.toLowerCase() ? 'border-slate-900' : 'border-white ring-1 ring-slate-200'
                    }`}
                    style={{ backgroundColor: c }}
                  />
                ))}
                <label className="relative ml-1 inline-flex h-7 cursor-pointer items-center rounded-full border border-dashed border-slate-300 px-2.5 text-xs text-slate-600 hover:border-slate-400">
                  Custom
                  <input
                    type="color"
                    value={form.color}
                    onChange={(e) => setForm({ ...form, color: e.target.value })}
                    className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                  />
                </label>
              </div>
            </Field>

            <Field label="Camera" htmlFor="zone-camera" hint="Pick the camera that sees this area, or leave it on all cameras.">
              <select
                id="zone-camera"
                value={form.cameraId}
                onChange={(e) => setForm({ ...form, cameraId: e.target.value })}
                className={inputClass}
              >
                <option value="">All cameras</option>
                {cameras.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.location ? ` (${c.location})` : ''}
                  </option>
                ))}
              </select>
            </Field>

            <Switch
              id="zone-active"
              checked={form.isActive}
              onChange={(v) => setForm({ ...form, isActive: v })}
              label="Zone is on"
              description="Turned-off zones stay saved but aren’t tracked."
            />

            {formError && <Notice notice={{ tone: 'error', text: formError }} />}

            <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
              <button type="button" onClick={closeForm} className={btnSecondary}>
                Cancel
              </button>
              <button type="submit" disabled={saving} className={btnPrimary}>
                {saving ? 'Saving…' : editingId ? 'Save zone' : 'Add zone'}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
};
