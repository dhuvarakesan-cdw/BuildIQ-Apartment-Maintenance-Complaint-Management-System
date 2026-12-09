import { useEffect, useRef, useState } from 'react';
import { createAdminApi } from '../auth/session';
import {
  accessDenied, complaintRoute, formatTime, intakeRoute, optional, readId, readList, readNumber,
  readString, record,
} from '../complaints/api';
import { Badge, Panel, StatusRegion } from '../ui/primitives';
import { usePoll } from './poll';

export const notificationsRoute = '/notifications';
const inboxPath = '/v1/notifications';
const cursorPattern = /^\d{1,18}:[0-9a-f]{32}$/;

function decodeNotification(value: unknown) {
  const item = record(value);
  const reference = readId(item.complaint_reference);
  const href = complaintRoute(reference);
  return {
    id: readId(item.id), href: item.href === href && href !== intakeRoute ? href : null,
    text: readString(item.message), createdAt: readNumber(item.created_at),
    readAt: optional(item.read_at, readNumber),
  };
}

function decodeInbox(value: unknown) {
  const page = record(value);
  const before = optional(page.next_before, readString);
  if (before !== null && !cursorPattern.test(before)) throw new TypeError('Invalid inbox cursor');
  return {
    items: readList(page.items, decodeNotification).filter(({ href }) => href !== null),
    unread: readNumber(page.unread_count), before,
  };
}

type Notification = ReturnType<typeof decodeNotification>;

export function useNotificationInbox(token: string | null, onRevoked: () => void, entry?: object) {
  const [history, setHistory] = useState<{ token: string; entry: object; before: string } | null>(null);
  const cursor = history?.entry === entry && history?.token === token ? history : null;

  async function readPage(signal: AbortSignal, before?: string) {
    if (!token) throw new Error('No signed-in session');
    const api = createAdminApi(token, onRevoked);
    const path = before ? `${inboxPath}?before=${encodeURIComponent(before)}` as const : inboxPath;
    return api.json(path, decodeInbox, { signal });
  }

  const poll = usePoll(token, readPage, undefined, entry);
  const older = usePoll(cursor ? token : null,
    (signal) => readPage(signal, cursor?.before), undefined, cursor ?? undefined);
  const before = cursor ? older.data?.before : poll.data?.before;

  function loadMore() {
    if (!token || !entry || !before || poll.failure || older.failure) return;
    setHistory({ token, entry, before });
  }

  function applyRead(item: Notification, result: Notification | null) {
    const { id } = item;
    function updatedItems(items: Notification[]) {
      return result ? items.map((notice) => (notice.id === id ? result : notice))
        : items.filter((notice) => notice.id !== id);
    }
    poll.update((current) => {
      if (!current.data) return current;
      const { items, unread } = current.data;
      const wasUnread = (items.find((notice) => notice.id === id) ?? item).readAt === null;
      return {
        ...current,
        data: {
          ...current.data,
          items: updatedItems(items),
          unread: wasUnread ? Math.max(0, unread - 1) : unread,
        },
      };
    });
    if (cursor) {
      older.update((current) => current.data ? {
        ...current, data: { ...current.data, items: updatedItems(current.data.items) },
      } : current);
      older.refresh();
    }
    poll.refresh();
  }

  async function open(item: Notification, signal: AbortSignal) {
    if (!token || !item.href) return null;
    const api = createAdminApi(token, onRevoked);
    try {
      const result = await api.json(`${inboxPath}/${encodeURIComponent(item.id)}/read`, decodeNotification,
        { method: 'PATCH', signal });
      if (signal.aborted) return null;
      if (result.id !== item.id || result.href !== item.href || result.readAt === null) {
        applyRead(item, null);
        return null;
      }
      applyRead(item, result);
      return result.href;
    } catch (error) {
      if (!signal.aborted && accessDenied(error)) {
        applyRead(item, null);
        return null;
      }
      throw error;
    }
  }

  const unread = poll.retained?.failure ? null : poll.retained?.data?.unread ?? null;
  return { ...poll, unread, older, browsingHistory: cursor !== null, before, loadMore, open };
}

export default function Notifications({ inbox, onNavigate }: {
  inbox: ReturnType<typeof useNotificationInbox>; onNavigate(href: string): void;
}) {
  const { data, failure, refresh, older, browsingHistory, before, loadMore, open } = inbox;
  const request = useRef<AbortController | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [pagingFocused, setPagingFocused] = useState(false);
  useEffect(() => () => request.current?.abort(), []);

  async function openNotification(item: Notification) {
    if (request.current || failure) return;
    const controller = new AbortController();
    request.current = controller;
    setOpening(item.id);
    setError('');
    try {
      const href = await open(item, controller.signal);
      if (controller.signal.aborted) return;
      if (href) onNavigate(href);
      else setError('This notification is no longer available.');
    } catch {
      if (!controller.signal.aborted) setError('Could not open this notification. Try again.');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setOpening(null);
    }
  }

  const newest = data?.items ?? [];
  const newestIds = new Set(newest.map(({ id }) => id));
  const history = data ? older.data?.items.filter(({ id }) => !newestIds.has(id)) ?? [] : [];
  const rows = [
    ...newest.map((item) => ({ item, hidden: Boolean(failure) })),
    ...history.map((item) => ({ item, hidden: Boolean(failure || older.failure) })),
  ].sort(({ item: first }, { item: second }) => (
    second.createdAt - first.createdAt || second.id.localeCompare(first.id)
  ));
  const loadingHistory = browsingHistory && !older.data && !older.failure;
  const canLoadMore = Boolean(before && !failure && !older.failure && !opening);
  let paginationLabel = 'Show older notifications';
  if (loadingHistory) paginationLabel = 'Loading older notifications…';
  else if (!before && !failure && !older.failure) paginationLabel = 'No older notifications';

  return (
    <Panel title="Notification inbox">
      {error && <p role="alert">{error}</p>}
      {failure && <div role="alert">
        <p>{failure === 'unavailable' ? 'Notifications are not available to your account.' : data
          ? 'Could not refresh notifications. Previous results are hidden until access can be checked.'
          : 'Could not load notifications.'}</p>
        <button type="button" className="button" onClick={refresh}>Retry notifications</button>
      </div>}
      {!failure && !data && <StatusRegion>Loading notifications…</StatusRegion>}
      {!failure && data && !rows.length && !browsingHistory && (
        <StatusRegion>No notifications yet.</StatusRegion>
      )}
      {rows.length > 0 && <ol className="record-list">{rows.map(({ item, hidden }) => (
        <li key={item.id}>
          <button type="button" className="button" aria-disabled={hidden || opening !== null}
            onClick={() => { if (!hidden) void openNotification(item); }}>
            {hidden ? 'Notification unavailable' : opening === item.id ? 'Opening…' : item.text}
          </button>{' '}
          {!hidden && <>
            {item.readAt === null && <Badge>Unread</Badge>}{' '}
            <time dateTime={new Date(item.createdAt * 1000).toISOString()}>{formatTime(item.createdAt)}</time>
          </>}
        </li>
      ))}</ol>}
      {!failure && older.failure && <div role="alert">
        <p>Could not refresh older notifications. Previous results are hidden until access can be checked.</p>
        <button type="button" className="button" onClick={older.refresh}>Retry older notifications</button>
      </div>}
      {data && (data.before || browsingHistory || pagingFocused) && (
        <button className="button" type="button" aria-disabled={!canLoadMore}
          onFocus={() => setPagingFocused(true)} onBlur={() => setPagingFocused(false)}
          onClick={() => { if (canLoadMore) loadMore(); }}>
          {paginationLabel}
        </button>
      )}
    </Panel>
  );
}
