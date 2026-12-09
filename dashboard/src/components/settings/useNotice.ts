import { useCallback, useEffect, useRef, useState } from 'react';
import type { NoticeState } from './ui';

/**
 * Section notice with one timer: a new notice cancels the previous one's auto-hide, so an old timer
 * can't clear a newer message. Success hides after `successMs`; errors stay until dismissed.
 */
export const useNotice = (successMs = 3500) => {
  const [notice, setNotice] = useState<NoticeState>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = useCallback(
    (n: NoticeState) => {
      clearTimeout(timer.current);
      setNotice(n);
      if (n?.tone === 'success') timer.current = setTimeout(() => setNotice(null), successMs);
    },
    [successMs],
  );
  return [notice, show] as const;
};
