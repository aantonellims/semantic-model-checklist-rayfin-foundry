import { useEffect, useRef } from 'react';
import type { PageProps } from '@/page-contracts';

/**
 * Tells the shell what this page is doing, so that it asks before the person leaves, and how many proposals wait for review, for the tab.
 * Both calls are optional on the shell's side. A value is sent only when it changes; the reason is cleared when the page goes away,
 * and the count is left as it was, so that the tab keeps showing it while another page is open.
 */
export function useShellReports(props: Pick<PageProps, 'setBusy' | 'reportCount'>, reason: string | null, count: number | null) {
  const latest = useRef(props);
  useEffect(() => { latest.current = props; });
  const sentReason = useRef<string | null>(null);
  const sentCount = useRef<number | null | undefined>(undefined);

  useEffect(() => {
    if (sentReason.current === reason) return;
    sentReason.current = reason;
    latest.current.setBusy?.(reason);
  }, [reason]);

  useEffect(() => {
    if (sentCount.current === count) return;
    sentCount.current = count;
    latest.current.reportCount?.(count);
  }, [count]);

  useEffect(() => () => {
    sentReason.current = null;
    latest.current.setBusy?.(null);
  }, []);
}
