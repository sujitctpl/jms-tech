import React, { useEffect } from 'react';
export type { SettingsSectionProps } from './useReportDirty';
import { AlertCircle, CheckCircle2, X } from 'lucide-react';
import { btnIcon } from './styles';

export type NoticeState = { tone: 'success' | 'error'; text: string } | null;

export const Notice: React.FC<{ notice: NoticeState; onDismiss?: () => void }> = ({ notice, onDismiss }) => {
  if (!notice) return null;
  const ok = notice.tone === 'success';
  return (
    <div
      role={ok ? 'status' : 'alert'}
      className={`flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm ${
        ok ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-red-200 bg-red-50 text-red-900'
      }`}
    >
      {ok ? (
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
      ) : (
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
      )}
      <span className="flex-1">{notice.text}</span>
      {onDismiss && (
        <button type="button" onClick={onDismiss} aria-label="Dismiss" className="-my-1 -mr-1.5 rounded p-1 opacity-60 hover:opacity-100">
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
};

export const SectionCard: React.FC<{
  title: string;
  description: React.ReactNode;
  actions?: React.ReactNode;
  notice?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, description, actions, notice, children }) => (
  <section className="rounded-2xl border border-slate-200 bg-white transition-[border-color,box-shadow] duration-200 ease-out hover:border-blue-300 hover:shadow-[0_4px_20px_-8px_rgba(37,99,235,0.25)]" aria-labelledby={`settings-${title}`}>
    <header className="flex flex-col gap-3 border-b border-slate-100 px-5 py-5 sm:flex-row sm:items-start sm:justify-between sm:px-7">
      <div className="min-w-0">
        <h2 id={`settings-${title}`} className="font-['Outfit'] text-xl font-semibold text-slate-900">
          {title}
        </h2>
        <p className="mt-1 max-w-[62ch] text-sm leading-relaxed text-slate-500">{description}</p>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
    {notice && <div className="px-5 pt-5 sm:px-7">{notice}</div>}
    <div className="divide-y divide-slate-100 px-5 sm:px-7">{children}</div>
  </section>
);

/** One settings group: explanation on the left, controls on the right (stacked on small screens). */
export const SettingRow: React.FC<{
  title: string;
  description?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, description, children }) => (
  <div className="group/row -mx-5 last:rounded-b-2xl grid gap-4 px-5 py-6 sm:-mx-7 sm:px-7 lg:grid-cols-[minmax(0,15rem)_minmax(0,1fr)] lg:gap-10 transition-colors duration-200 ease-out hover:bg-blue-50/40">
    <div>
      <h3 className="text-sm font-semibold text-slate-900 transition-colors duration-200 ease-out group-hover/row:text-blue-800">{title}</h3>
      {description && <p className="mt-1 text-[13px] leading-relaxed text-slate-500">{description}</p>}
    </div>
    <div className="min-w-0 space-y-4">{children}</div>
  </div>
);

export const Field: React.FC<{
  label: string;
  htmlFor?: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}> = ({ label, htmlFor, hint, children }) => (
  <div>
    <label htmlFor={htmlFor} className="mb-1.5 block text-[13px] font-medium text-slate-700">
      {label}
    </label>
    {children}
    {hint && <p className="mt-1.5 text-xs leading-relaxed text-slate-500">{hint}</p>}
  </div>
);

export const Switch: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: React.ReactNode;
  id?: string;
}> = ({ checked, onChange, label, description, id }) => (
  <div className="flex items-start justify-between gap-4">
    <div>
      <label htmlFor={id} className="text-sm font-medium text-slate-800">
        {label}
      </label>
      {description && <p className="mt-0.5 text-[13px] leading-relaxed text-slate-500">{description}</p>}
    </div>
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`relative mt-0.5 inline-flex h-6 w-10 shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 ${
        checked ? 'bg-blue-600' : 'bg-slate-300'
      }`}
    >
      <span
        className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none ${
          checked ? 'translate-x-4' : ''
        }`}
      />
    </button>
  </div>
);

/** Quick-pick values shown under a number input. */
export function ChoiceChips<T extends string | number>({
  options,
  value,
  onChange,
  format,
  label,
}: {
  options: T[];
  value: T;
  onChange: (v: T) => void;
  format: (v: T) => string;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {options.map((o) => {
        const on = o === value;
        return (
          <button
            key={String(o)}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(o)}
            className={`rounded-lg border px-3 py-1.5 text-[13px] font-medium tabular-nums transition-colors duration-200 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              on
                ? 'border-blue-600 bg-blue-50 text-blue-700'
                : 'border-slate-200 bg-white text-slate-600 hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700'
            }`}
          >
            {format(o)}
          </button>
        );
      })}
    </div>
  );
}

/** Floating bar that appears while a section has unsaved edits. */
export const SaveBar: React.FC<{
  visible: boolean;
  saving: boolean;
  onSave: () => void;
  onDiscard: () => void;
  saveLabel?: string;
  problem?: string | null;
}> = ({ visible, saving, onSave, onDiscard, saveLabel = 'Save changes', problem }) => {
  if (!visible) return null;
  return (
    <div className="sticky bottom-4 z-20 mt-4">
      <div
        role="region"
        aria-label="Unsaved changes"
        className="flex flex-col gap-3 rounded-xl bg-slate-900 px-4 py-3 text-white shadow-lg shadow-slate-900/25 motion-safe:animate-[settingsBarIn_180ms_ease-out] sm:flex-row sm:items-center sm:justify-between"
      >
        <p className={`text-sm ${problem ? 'text-amber-300' : 'text-slate-200'}`}>
          {problem || 'You have unsaved changes.'}
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onDiscard}
            disabled={saving}
            className="rounded-lg px-3 py-1.5 text-sm font-medium text-slate-300 hover:bg-white/10 hover:text-white"
          >
            Discard
          </button>
          <button
            type="button"
            onClick={onSave}
            disabled={saving || !!problem}
            className="rounded-lg bg-white px-4 py-1.5 text-sm font-semibold text-slate-900 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            {saving ? 'Saving…' : saveLabel}
          </button>
        </div>
      </div>
    </div>
  );
};

export const Modal: React.FC<{
  title: string;
  description?: string;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ title, description, onClose, children }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div role="dialog" aria-modal="true" aria-label={title} className="relative w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl">
        <button type="button" onClick={onClose} aria-label="Close" className={`${btnIcon} absolute right-4 top-4`}>
          <X className="h-4 w-4" />
        </button>
        <h3 className="pr-8 font-['Outfit'] text-lg font-semibold text-slate-900">{title}</h3>
        {description && <p className="mt-1 text-sm text-slate-500">{description}</p>}
        <div className="mt-5">{children}</div>
      </div>
    </div>
  );
};
