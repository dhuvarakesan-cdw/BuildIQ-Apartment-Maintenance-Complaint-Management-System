import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { accessDenied } from '../complaints/api';

export const POLL_INTERVAL_MS = 30_000;
const READ_TIMEOUT_MS = 15_000;
const MAX_RETRY_MS = 120_000;

type Failure = 'unavailable' | 'stale' | null;
type Snapshot<Result> = { data: Result | null; failure: Failure };

export function usePoll<Result>(
  identity: string | null,
  load: (signal: AbortSignal) => Promise<Result>,
  reconcile?: (previous: Result | null, current: Result) => Result,
  scope?: object,
) {
  const [snapshot, setSnapshot] = useState<(
    Snapshot<Result> & { identity: string; scope?: object }
  ) | null>(null);
  const controls = useRef<{ refresh(): void; invalidate(): void } | null>(null);
  const read = useEffectEvent(load);
  const getReconcile = useEffectEvent(() => reconcile);

  useEffect(() => {
    if (identity === null) return undefined;
    const key: string = identity;
    let timer: number | undefined;
    let pending: AbortController | undefined;
    let failures = 0;

    function schedule(delay: number) {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void fetchSnapshot(), delay);
    }

    async function fetchSnapshot() {
      if (pending || document.visibilityState === 'hidden') return;
      window.clearTimeout(timer);
      const controller = new AbortController();
      const { signal } = controller;
      pending = controller;
      const timeout = window.setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
      const aborted = new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      try {
        const current = await Promise.race([aborted, Promise.resolve().then(() => {
          signal.throwIfAborted();
          return read(signal);
        })]);
        if (pending !== controller) return;
        failures = 0;
        const combine = getReconcile();
        setSnapshot((previous) => ({
          identity: key,
          scope,
          data: combine ? combine(
            previous?.identity === key && previous.scope === scope ? previous.data : null, current,
          ) : current,
          failure: null,
        }));
      } catch (error) {
        if (pending !== controller) return;
        const denied = accessDenied(error);
        failures = denied ? 0 : failures + 1;
        setSnapshot((previous) => ({
          identity: key,
          scope,
          data: !denied && previous?.identity === key && previous.scope === scope ? previous.data : null,
          failure: denied ? 'unavailable' : 'stale',
        }));
      } finally {
        window.clearTimeout(timeout);
        if (pending === controller) {
          pending = undefined;
          schedule(Math.min(POLL_INTERVAL_MS * 2 ** failures, MAX_RETRY_MS));
        }
      }
    }

    function refresh() { void fetchSnapshot(); }
    controls.current = {
      refresh,
      invalidate() {
        pending?.abort();
        pending = undefined;
        failures = 0;
        schedule(POLL_INTERVAL_MS);
      },
    };
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    refresh();
    return () => {
      pending?.abort();
      pending = undefined;
      window.clearTimeout(timer);
      controls.current = null;
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [identity, scope]);

  function refresh() { controls.current?.refresh(); }

  function restart() {
    controls.current?.invalidate();
    refresh();
  }

  function update(transform: (current: Snapshot<Result>) => Snapshot<Result>) {
    if (identity === null) return;
    controls.current?.invalidate();
    setSnapshot((previous) => ({
      ...transform(previous?.identity === identity && previous.scope === scope
        ? previous : { data: null, failure: null }),
      identity,
      scope,
    }));
  }

  const retained = snapshot?.identity === identity ? snapshot : null;
  const current = retained?.scope === scope ? retained : null;
  return {
    data: current?.data ?? null, failure: current?.failure ?? null,
    retained, refresh, restart, update,
  };
}
