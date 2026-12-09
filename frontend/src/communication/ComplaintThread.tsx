import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError } from '../api/client';
import { roleLabels } from '../auth/session';
import type { AdminApi, Role } from '../auth/session';
import {
  accessDenied, complaintPath, formatTime, optional, readList, readNumber, readString, record,
} from '../complaints/api';
import { Panel, StatusRegion } from '../ui/primitives';
import { usePoll } from './poll';

const MAX_MESSAGE_LENGTH = 4000;

type Message = { id: number; text: string; createdAt: number; name: string; role: Role };

function decodeMessage(value: unknown): Message {
  const data = record(value);
  const sender = record(data.sender);
  const role = readString(sender.role);
  if (role !== 'admin' && role !== 'staff' && role !== 'resident') {
    throw new TypeError('Invalid message sender');
  }
  return {
    id: readNumber(data.id), text: readString(data.text), createdAt: readNumber(data.created_at),
    name: readString(sender.name), role,
  };
}

function decodeThread(value: unknown) {
  const data = record(value);
  return {
    items: readList(data.items, decodeMessage), nextBefore: optional(data.next_before, readNumber),
    sent: [] as Message[],
  };
}

type Thread = ReturnType<typeof decodeThread>;

function mergeMessages(previous: Message[], current: Message[]) {
  const byId = new Map([...previous, ...current].map((message) => [message.id, message]));
  return Array.from(byId.values()).sort((first, second) => first.id - second.id);
}

function reconcileThread(previous: Thread | null, current: Thread): Thread {
  const currentLast = current.items.at(-1)?.id ?? 0;
  const sent = previous?.sent.filter(({ id }) => id > currentLast) ?? [];
  const latest = { ...current, sent };
  if (!previous?.items.length || !current.items.length) return latest;
  const previousFirst = previous.items[0].id;
  const currentFirst = current.items[0].id;
  const previousLast = previous.items[previous.items.length - 1].id;
  if (currentFirst > previousLast) return latest;
  return {
    ...latest,
    items: mergeMessages(previous.items, current.items),
    nextBefore: previousFirst < currentFirst ? previous.nextBefore : current.nextBefore,
  };
}

export default function ComplaintThread({ api, reference }: { api: AdminApi; reference: string }) {
  const path = `${complaintPath(reference)}/messages` as const;
  const fieldId = useId();
  const post = useRef<AbortController | null>(null);
  const previousPage = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState('');
  const [pageError, setPageError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const { data, failure, refresh, update } = usePoll(path,
    (signal) => api.json(path, decodeThread, { signal }), reconcileThread);

  useEffect(() => () => {
    post.current?.abort();
    previousPage.current?.abort();
  }, []);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (post.current || !data || failure === 'unavailable') return;
    setConfirmation('');
    if (!draft.trim() || draft.includes('\0') || Array.from(draft).length > MAX_MESSAGE_LENGTH) {
      setInvalid(true);
      setError('Enter a plain-text message of 1 to 4,000 characters.');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    post.current = controller;
    setInvalid(false);
    setError('');
    setSending(true);
    try {
      const message = await api.json(path, decodeMessage, {
        method: 'POST', json: { text: draft }, signal,
      });
      if (signal.aborted) return;
      update((current) => current.data ? {
        ...current,
        data: { ...current.data, sent: mergeMessages(current.data.sent, [message]) },
      } : current);
      setDraft((current) => current === draft ? '' : current);
      setConfirmation('Message sent.');
      refresh();
    } catch (requestError) {
      if (signal.aborted) return;
      if (accessDenied(requestError)) update(() => ({ data: null, failure: 'unavailable' }));
      const rejected = requestError instanceof ApiError && requestError.kind === 'validation';
      setInvalid(rejected);
      setError(rejected ? 'The message was rejected. Check the text and try again.'
        : 'Could not confirm that your message was sent. Your draft is still here.');
    } finally {
      post.current = null;
      if (!signal.aborted) setSending(false);
    }
  }

  async function loadEarlier() {
    const before = data?.nextBefore;
    if (previousPage.current || before == null) return;
    const controller = new AbortController();
    const { signal } = controller;
    previousPage.current = controller;
    setLoadingEarlier(true);
    setPageError('');
    try {
      const page = await api.json(`${path}?before=${before}`, decodeThread, { signal });
      if (signal.aborted) return;
      update((current) => current.data?.nextBefore === before ? {
        ...current,
        data: { ...current.data, items: mergeMessages(current.data.items, page.items), nextBefore: page.nextBefore },
      } : current);
    } catch (requestError) {
      if (signal.aborted) return;
      if (accessDenied(requestError)) update(() => ({ data: null, failure: 'unavailable' }));
      else setPageError('Could not load earlier messages. Try again.');
    } finally {
      previousPage.current = null;
      if (!signal.aborted) setLoadingEarlier(false);
    }
  }

  const messages = data ? mergeMessages(data.sent, data.items) : [];
  const latest = messages.at(-1);
  const count = `${messages.length} ${messages.length === 1 ? 'message' : 'messages'} shown.`;
  return (
    <Panel title="Messages">
      <StatusRegion>{latest ? `${count} Latest: ${latest.name}, ${formatTime(latest.createdAt)}.` : ''}</StatusRegion>
      {failure && <div role="alert">
        <p>{failure === 'unavailable' ? 'Messages are not available to your account.' : data
          ? 'Could not refresh messages. Showing the last loaded messages.' : 'Could not load messages.'}</p>
        <button type="button" className="button" onClick={refresh}>Retry messages</button>
      </div>}
      {!failure && !data && <StatusRegion>Loading messages…</StatusRegion>}
      {!failure && data && !messages.length && <p>No messages yet.</p>}
      {data?.nextBefore != null && <button type="button" className="button" aria-disabled={loadingEarlier}
        onClick={() => void loadEarlier()}>{loadingEarlier ? 'Loading earlier messages…' : 'Load earlier messages'}
      </button>}
      {pageError && <p role="alert">{pageError}</p>}
      {messages.length > 0 && <ol className="record-list">{messages.map((message) => (
        <li key={message.id}>
          <strong>{message.name}</strong> · {roleLabels[message.role]} ·{' '}
          <time dateTime={new Date(message.createdAt * 1000).toISOString()}>{formatTime(message.createdAt)}</time>
          <p className="complaint-text">{message.text}</p>
        </li>
      ))}</ol>}
      <form className="complaint-fields" onSubmit={(event) => void send(event)}>
        <label className="field" htmlFor={fieldId}>Message
          <textarea id={fieldId} rows={3} value={draft} aria-invalid={invalid || undefined}
            aria-describedby={`${fieldId}-hint${invalid ? ` ${fieldId}-error` : ''}`}
            readOnly={failure === 'unavailable'} onChange={(event) => setDraft(event.target.value)} />
        </label>
        <p id={`${fieldId}-hint`}>Visible to the resident, management, and currently assigned staff with access.</p>
        <div><button className="button button-primary" type="submit" aria-disabled={sending || !data}>
          {sending ? 'Sending…' : 'Send message'}
        </button></div>
        {error && <p id={`${fieldId}-error`} role="alert">{error}</p>}
        <StatusRegion>{confirmation}</StatusRegion>
      </form>
    </Panel>
  );
}
