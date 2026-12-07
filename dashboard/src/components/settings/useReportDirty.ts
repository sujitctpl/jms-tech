import { useEffect } from 'react';

/** Props every settings section accepts, so the page can warn before leaving unsaved edits. */
export interface SettingsSectionProps {
  onDirtyChange?: (dirty: boolean) => void;
}

/** Reports `dirty` to the page and warns on tab close while there are unsaved edits. */
export const useReportDirty = (dirty: boolean, onDirtyChange?: (dirty: boolean) => void) => {
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);
};
