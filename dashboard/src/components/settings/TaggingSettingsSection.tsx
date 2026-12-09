import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Eye, EyeOff, Pencil, Plus, TrendingUp, X } from 'lucide-react';
import { useShowroom } from '../../context/ShowroomContext';
import { StoreProfile, VisitPurposeOption } from '../../types';
import { isSalesPurpose, makeTaggingId, nextTaggingColor } from '../../data/taggingPresets';
import { Field, Notice, SectionCard, SettingRow, SettingsSectionProps } from './ui';
import { useNotice } from './useNotice';
import { useReportDirty } from './useReportDirty';
import { btnPrimary, btnSecondary, inputClass } from './styles';

// Labels are stored in person_identities.visit_purpose, a String(50) column.
const MAX_PURPOSE_LABEL = 50;
const MAX_STORE_NAME = 60;

/** Small inline text input used for adding and renaming purposes. */
const InlineInput: React.FC<{
  placeholder: string;
  maxLength: number;
  initial?: string;
  submitLabel: string;
  ariaLabel: string;
  onSubmit: (value: string) => boolean | void;
  onCancel: () => void;
}> = ({ placeholder, maxLength, initial = '', submitLabel, ariaLabel, onSubmit, onCancel }) => {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);

  const submit = () => {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (onSubmit(trimmed) !== false) setValue('');
  };

  return (
    <div className="inline-flex items-center gap-1 rounded-full border border-blue-600 bg-white py-1 pl-3 pr-1 ring-2 ring-blue-600/15">
      <input
        ref={ref}
        aria-label={ariaLabel}
        value={value}
        maxLength={maxLength}
        placeholder={placeholder}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            submit();
          } else if (e.key === 'Escape') {
            onCancel();
          }
        }}
        className="w-44 bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400"
      />
      <button
        type="button"
        onClick={submit}
        disabled={!value.trim()}
        className="rounded-full bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-40 transition-colors duration-200 ease-out"
      >
        {submitLabel}
      </button>
      <button type="button" onClick={onCancel} aria-label="Cancel" className="rounded-full p-1 text-slate-400 hover:bg-blue-50 hover:text-blue-700 transition-colors duration-200 ease-out">
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};

type Draft = { id: string; name: string; purposes: VisitPurposeOption[]; isNew: boolean };

export const TaggingSettingsSection: React.FC<SettingsSectionProps> = ({ onDirtyChange }) => {
  const { taggingConfig, updateTaggingConfig } = useShowroom();
  const { presetId: activeId, purposes: activePurposes } = taggingConfig;

  // Saved profiles, with the active store's live categories folded in (top-level `purposes` is authoritative).
  const profiles = useMemo<StoreProfile[]>(
    () => taggingConfig.storeProfiles.map((p) => (p.id === activeId ? { ...p, purposes: activePurposes } : p)),
    [taggingConfig.storeProfiles, activeId, activePurposes],
  );
  const activeProfile = profiles.find((p) => p.id === activeId);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [addingPurpose, setAddingPurpose] = useState(false);
  const [editingPurposeId, setEditingPurposeId] = useState<string | null>(null);
  const [notice, flash] = useNotice(4000);
  const setNotice = flash;
  const [isSaving, setIsSaving] = useState(false);

  const isEditing = draft !== null;
  const draftChanged =
    !!draft &&
    (draft.isNew ||
      draft.name !== activeProfile?.name ||
      JSON.stringify(draft.purposes) !== JSON.stringify(activePurposes));
  useReportDirty(draftChanged, onDirtyChange);

  const showError = (text: string) => {
    setNotice({ tone: 'error', text });
    return false as const;
  };
  const showSuccess = (text: string) => setNotice({ tone: 'success', text });

  const persist = async (
    next: { presetId: string; storeProfiles: StoreProfile[]; purposes: VisitPurposeOption[] },
    okMsg: string,
  ) => {
    setIsSaving(true);
    const result = await updateTaggingConfig(next);
    setIsSaving(false);
    if (!result.ok) return showError(result.error || 'Couldn’t save visitor tagging. Try again.');
    showSuccess(okMsg);
    return true;
  };

  // ---- Store types (saved straight away) ----
  const switchStore = async (id: string) => {
    if (id === activeId || draft || isSaving) return;
    const target = profiles.find((p) => p.id === id);
    if (!target) return;
    if (!target.purposes.some((p) => p.isActive)) {
      showError(`“${target.name}” has no visible purposes yet. Switch to it after adding some.`);
      return;
    }
    await persist({ presetId: id, storeProfiles: profiles, purposes: target.purposes }, `Switched to ${target.name}.`);
  };

  const deleteStore = async (id: string) => {
    const store = profiles.find((p) => p.id === id);
    if (!store || id === activeId || draft || isSaving) return;
    if (!window.confirm(`Delete the store type “${store.name}” and its purposes? Past visitors keep their tags.`)) return;
    await persist(
      { presetId: activeId, storeProfiles: profiles.filter((p) => p.id !== id), purposes: activePurposes },
      `Deleted ${store.name}.`,
    );
  };

  // ---- Edit mode ----
  const startEdit = () => {
    if (!activeProfile) return;
    setDraft({ id: activeProfile.id, name: activeProfile.name, purposes: activePurposes.map((p) => ({ ...p })), isNew: false });
    setAddingPurpose(false);
    setEditingPurposeId(null);
    setNotice(null);
  };

  const startNewStore = () => {
    setDraft({ id: makeTaggingId('store'), name: '', purposes: [], isNew: true });
    setAddingPurpose(false);
    setEditingPurposeId(null);
    setNotice(null);
  };

  const cancelEdit = () => {
    setDraft(null);
    setAddingPurpose(false);
    setEditingPurposeId(null);
    setNotice(null);
  };

  const setDraftPurposes = (fn: (prev: VisitPurposeOption[]) => VisitPurposeOption[]) =>
    setDraft((d) => (d ? { ...d, purposes: fn(d.purposes) } : d));

  const labelTaken = (label: string, exceptId?: string) =>
    !!draft?.purposes.some((p) => p.id !== exceptId && p.label.trim().toLowerCase() === label.toLowerCase());

  const addPurpose = (label: string) => {
    if (!draft) return false;
    if (labelTaken(label)) return showError(`“${label}” is already in the list.`);
    const color = nextTaggingColor(draft.purposes.map((p) => p.color));
    setDraftPurposes((prev) => [...prev, { id: makeTaggingId(label), label, color, isActive: true }]);
    setNotice(null);
  };

  const updatePurpose = (id: string, patch: Partial<VisitPurposeOption>) =>
    setDraftPurposes((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));

  const renamePurpose = (id: string, label: string) => {
    if (labelTaken(label, id)) return showError(`“${label}” is already in the list.`);
    updatePurpose(id, { label });
    setEditingPurposeId(null);
    setNotice(null);
  };

  const saveDraft = async () => {
    if (!draft || isSaving) return;
    const name = draft.name.trim();
    if (!name) return showError('Give the store type a name.');
    if (profiles.some((p) => p.id !== draft.id && p.name.trim().toLowerCase() === name.toLowerCase())) {
      return showError(`There’s already a store type called “${name}”.`);
    }
    if (draft.purposes.length === 0) return showError('Add at least one visit purpose.');
    if (!draft.purposes.some((p) => p.isActive)) return showError('Keep at least one purpose visible so staff can tag visitors.');

    const edited: StoreProfile = { id: draft.id, name, purposes: draft.purposes };
    const storeProfiles = draft.isNew ? [...profiles, edited] : profiles.map((p) => (p.id === draft.id ? edited : p));
    const ok = await persist(
      { presetId: draft.id, storeProfiles, purposes: draft.purposes },
      draft.isNew ? `Created ${name}. Staff now see its purposes when tagging.` : `Saved ${name}.`,
    );
    if (ok) cancelEdit();
  };

  const shown = draft ? draft.purposes : activePurposes;
  const visible = shown.filter((p) => p.isActive).length;
  const hidden = shown.length - visible;

  const pill = (on: boolean) =>
    `inline-flex items-center gap-1 rounded-full border py-1 text-sm font-medium ${
      on ? 'border-blue-600 bg-blue-600 pl-3 pr-3 text-white' : 'border-slate-200 bg-white pl-3 pr-1 text-slate-700 hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700'
    }`;

  return (
    <SectionCard
      title="Visitor tagging"
      description="The visit purposes staff choose from when tagging a visitor. Each store type keeps its own list."
      notice={notice && <Notice notice={notice} onDismiss={() => setNotice(null)} />}
    >
      <SettingRow title="Store type" description="Switching changes the purposes staff see straight away.">
        <div className={`flex flex-wrap items-center gap-2 ${isEditing ? 'pointer-events-none opacity-50' : ''}`} aria-disabled={isEditing}>
          {profiles.map((p) => {
            const on = p.id === activeId;
            return (
              <div key={p.id} className={pill(on)}>
                <button
                  type="button"
                  onClick={() => switchStore(p.id)}
                  disabled={isSaving}
                  aria-pressed={on}
                  title={on ? 'Current store type' : `Switch to ${p.name}`}
                  className="flex items-center gap-1.5 focus-visible:outline-none focus-visible:underline"
                >
                  {on && <Check className="h-3.5 w-3.5" />}
                  {p.name}
                </button>
                {!on && (
                  <button
                    type="button"
                    onClick={() => deleteStore(p.id)}
                    aria-label={`Delete ${p.name}`}
                    className="rounded-full p-1 text-slate-300 hover:bg-red-50 hover:text-red-600 transition-colors duration-200 ease-out"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}
          <button
            type="button"
            onClick={startNewStore}
            className="inline-flex items-center gap-1 rounded-full border border-dashed border-slate-300 px-3 py-1 text-sm font-medium text-slate-500 hover:border-blue-600 hover:bg-blue-50 hover:text-blue-700 transition-colors duration-200 ease-out"
          >
            <Plus className="h-3.5 w-3.5" />
            New store type
          </button>
        </div>
      </SettingRow>

      <SettingRow
        title={draft?.isNew ? 'New store type' : 'Visit purposes'}
        description={
          isEditing
            ? 'Click a purpose to rename it or its dot to change colour. Hidden purposes stay on past visitors but can’t be picked.'
            : `What staff can pick for ${activeProfile?.name ?? 'this store'}.`
        }
      >
        {isEditing && (
          <Field label="Store type name" htmlFor="store-name">
            <input
              id="store-name"
              value={draft.name}
              maxLength={MAX_STORE_NAME}
              autoFocus={draft.isNew}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              placeholder="For example, Furniture store"
              className={`${inputClass} sm:max-w-sm`}
            />
          </Field>
        )}

        <div
          className={`rounded-xl border p-4 ${isEditing ? 'border-blue-600/40 bg-white ring-4 ring-blue-600/5' : 'border-slate-200 bg-slate-50/60'}`}
        >
          <div className="mb-3 flex items-center justify-between gap-3">
            <p className="text-[13px] text-slate-500">
              {visible} visible{hidden > 0 && `, ${hidden} hidden`}
              <span className="ml-2 inline-flex items-center gap-1 text-emerald-700">
                <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
                = sales visit, counted in booking conversion
              </span>
            </p>
            {!isEditing && (
              <button type="button" onClick={startEdit} className={btnSecondary}>
                <Pencil className="h-3.5 w-3.5" />
                Edit purposes
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {shown.length === 0 && !addingPurpose && (
              <p className="text-sm text-slate-500">No purposes yet. Add the reasons customers visit, such as Test ride or Service.</p>
            )}
            {shown.map((p) => {
              if (isEditing && editingPurposeId === p.id) {
                return (
                  <InlineInput
                    key={p.id}
                    ariaLabel={`Rename ${p.label}`}
                    initial={p.label}
                    placeholder="Purpose name"
                    maxLength={MAX_PURPOSE_LABEL}
                    submitLabel="Rename"
                    onSubmit={(label) => renamePurpose(p.id, label)}
                    onCancel={() => setEditingPurposeId(null)}
                  />
                );
              }
              const dot = (
                <span className="block h-3 w-3 rounded-full" style={{ backgroundColor: p.color, opacity: p.isActive ? 1 : 0.4 }} />
              );
              return (
                <div
                  key={p.id}
                  className={`inline-flex items-center gap-1.5 rounded-full border bg-white py-1 pl-2.5 text-sm ${isEditing ? 'pr-1' : 'pr-3'} ${
                    p.isActive ? 'border-slate-200 text-slate-800' : 'border-dashed border-slate-300 text-slate-400'
                  }`}
                >
                  {isEditing ? (
                    <label className="relative shrink-0 cursor-pointer" title="Change colour">
                      {dot}
                      <input
                        type="color"
                        value={p.color}
                        onChange={(e) => updatePurpose(p.id, { color: e.target.value })}
                        aria-label={`Colour for ${p.label}`}
                        className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                      />
                    </label>
                  ) : (
                    dot
                  )}
                  {isEditing ? (
                    <button
                      type="button"
                      onClick={() => setEditingPurposeId(p.id)}
                      title="Rename"
                      className={`cursor-text ${p.isActive ? '' : 'line-through'}`}
                    >
                      {p.label}
                    </button>
                  ) : (
                    <span className={p.isActive ? '' : 'line-through'}>{p.label}</span>
                  )}
                  {isEditing ? (
                    <button
                      type="button"
                      onClick={() => updatePurpose(p.id, { isSales: !isSalesPurpose(p) })}
                      aria-pressed={isSalesPurpose(p)}
                      title={isSalesPurpose(p) ? 'Sales visit: counted in booking conversion' : 'Not a sales visit: excluded from booking conversion'}
                      aria-label={isSalesPurpose(p) ? `${p.label} is a sales visit` : `${p.label} is not a sales visit`}
                      className={`rounded-full p-1 ${isSalesPurpose(p) ? 'text-emerald-600 hover:bg-emerald-50' : 'text-slate-300 hover:bg-blue-50 hover:text-blue-600'}`}
                    >
                      <TrendingUp className="h-3.5 w-3.5" />
                    </button>
                  ) : (
                    isSalesPurpose(p) && (
                      <TrendingUp className="h-3.5 w-3.5 text-emerald-600" aria-label="Sales visit" />
                    )
                  )}
                  {isEditing && (
                    <>
                      <button
                        type="button"
                        onClick={() => updatePurpose(p.id, { isActive: !p.isActive })}
                        title={p.isActive ? 'Hide from tagging' : 'Show in tagging'}
                        aria-label={p.isActive ? `Hide ${p.label}` : `Show ${p.label}`}
                        className="rounded-full p-1 text-slate-400 hover:bg-blue-50 hover:text-blue-700 transition-colors duration-200 ease-out"
                      >
                        {p.isActive ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => setDraftPurposes((prev) => prev.filter((x) => x.id !== p.id))}
                        aria-label={`Remove ${p.label}`}
                        className="rounded-full p-1 text-slate-300 hover:bg-red-50 hover:text-red-600 transition-colors duration-200 ease-out"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                </div>
              );
            })}
            {isEditing &&
              (addingPurpose ? (
                <InlineInput
                  ariaLabel="New purpose name"
                  placeholder="For example, Test ride"
                  maxLength={MAX_PURPOSE_LABEL}
                  submitLabel="Add"
                  onSubmit={addPurpose}
                  onCancel={() => setAddingPurpose(false)}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => setAddingPurpose(true)}
                  className="inline-flex items-center gap-1 rounded-full border border-dashed border-slate-300 bg-white px-3 py-1 text-sm font-medium text-slate-500 hover:border-blue-600 hover:bg-blue-50 hover:text-blue-700 transition-colors duration-200 ease-out"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add purpose
                </button>
              ))}
          </div>
        </div>

        {isEditing && (
          <div className="flex justify-end gap-2">
            <button type="button" onClick={cancelEdit} disabled={isSaving} className={btnSecondary}>
              Cancel
            </button>
            <button type="button" onClick={saveDraft} disabled={isSaving} className={btnPrimary}>
              {isSaving ? 'Saving…' : draft.isNew ? 'Create store type' : 'Save purposes'}
            </button>
          </div>
        )}
      </SettingRow>
    </SectionCard>
  );
};
