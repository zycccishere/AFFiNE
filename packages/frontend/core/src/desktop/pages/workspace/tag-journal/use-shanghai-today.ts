import { getShanghaiDateKey } from '@affine/core/modules/tag-journal';
import { useEffect, useState } from 'react';

/**
 * Re-evaluates the Beijing calendar day after midnight, focus, visibility
 * changes, and sleep/wake. Existing section editors keep their explicit date.
 */
export function useShanghaiToday() {
  const [today, setToday] = useState(getShanghaiDateKey);

  useEffect(() => {
    const refresh = () => setToday(getShanghaiDateKey());
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  return today;
}
