import { act, fireEvent, render, screen, within } from '@testing-library/react';
import App from '../App';
import { ApiError, requestJson } from '../api/client';
import { complaintPath } from '../complaints/api';
import { POLL_INTERVAL_MS } from './poll';

jest.mock('../api/client', () => ({
  requestJson: jest.fn(),
  ApiError: class MockApiError extends Error {
    readonly kind: string;
    readonly status?: number;

    constructor(kind: string, message: string, status?: number) {
      super(message);
      this.kind = kind;
      this.status = status;
    }
  },
}));

const json = jest.mocked(requestJson);
const reference = 'CMP-thread';
const detailPath = complaintPath(reference);
const threadPath = `${detailPath}/messages`;
const inboxPath = '/v1/notifications';
const account = {
  id: 'resident-id', name: 'Pat Example', role: 'resident', state: 'active',
  email: 'pat@example.com', unit_id: 'unit-1',
};
const complaint = {
  reference, title: 'Leaking tap', description: 'Water beneath the sink', location: 'Kitchen',
  category_name: 'Plumbing', priority_name: 'Routine', status: 'Submitted', unit_id: 'unit-1',
  channel: 'Portal', submitted_at: 100, due_at: 200, updated_at: 110, revision: 1,
  history: [], attachments: [], notes: [], resolutions: [],
};
const firstMessage = {
  id: 1, text: '<b>Looking into it</b>', sender: { name: 'Property Team', role: 'admin' }, created_at: 111,
};
const secondMessage = { ...firstMessage, id: 2, text: 'The technician is on the way.', created_at: 112 };
const firstNotice = {
  id: 'first', href: '/complaints/CMP-thread', complaint_reference: reference,
  message: 'Your complaint was submitted.', created_at: 110, read_at: null,
};
const secondNotice = {
  ...firstNotice, id: 'second', message: 'Your complaint status changed.', created_at: 112,
};

function signInAt(path: string) {
  window.history.replaceState(null, '', path);
  window.sessionStorage.setItem('maintenance:session', JSON.stringify({
    token: 'resident-test', expiresAt: Date.now() + 600_000,
  }));
}

async function advance(milliseconds: number) {
  await act(async () => { await jest.advanceTimersByTimeAsync(milliseconds); });
}

afterEach(() => {
  jest.useRealTimers();
  json.mockReset();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

/** 2563ad4f26d246598ff327b8c5e93f66 / TASK-003 / AC-003: inbox backoff does not interrupt detail polling, focus, or drafts. */
test('polls detail and conversation even while the inbox backs off', async () => {
  jest.useFakeTimers();
  signInAt(firstNotice.href);
  let inboxReads = 0;
  let detailReads = 0;
  json.mockImplementation(async (path, decode) => {
    if (path === '/v1/auth/me') return decode(account);
    if (path === inboxPath) {
      inboxReads += 1;
      if (inboxReads === 2) throw new ApiError('network', 'Connection lost');
      return decode({ items: [firstNotice], unread_count: inboxReads === 1 ? 1 : 2 });
    }
    if (path === detailPath) {
      detailReads += 1;
      const statuses = ['Submitted', 'Under Review', 'In Progress'];
      return decode({ ...complaint, revision: detailReads, status: statuses[Math.min(detailReads - 1, 2)] });
    }
    if (path === threadPath) return decode({ items: detailReads > 1
      ? [firstMessage, secondMessage] : [firstMessage] });
    throw new Error(`Unexpected request: ${path}`);
  });

  const view = render(<App />);
  await screen.findByText(firstMessage.text);
  const message = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  message.focus();
  fireEvent.change(message, { target: { value: 'Draft about the sink' } });
  expect(screen.getByRole('link', { name: 'Notifications 1 unread' })).toBeTruthy();

  await advance(POLL_INTERVAL_MS);
  expect(screen.getByRole('link', { name: 'Notifications Unread count unavailable' })).toBeTruthy();
  expect(within(screen.getByRole('region', { name: complaint.title })).getByText('Under Review')).toBeTruthy();
  expect(screen.getByText(secondMessage.text)).toBeTruthy();

  await advance(POLL_INTERVAL_MS);
  expect(inboxReads).toBe(2);
  expect(within(screen.getByRole('region', { name: complaint.title })).getByText('In Progress')).toBeTruthy();
  expect(screen.getAllByText(firstMessage.text)).toHaveLength(1);
  expect(screen.getAllByText(secondMessage.text)).toHaveLength(1);
  expect(message.value).toBe('Draft about the sink');
  expect(document.activeElement).toBe(message);

  await advance(POLL_INTERVAL_MS);
  expect(screen.getByRole('link', { name: 'Notifications 2 unread' })).toBeTruthy();
  expect(document.activeElement).toBe(message);
  view.unmount();
  const calls = json.mock.calls.length;
  await advance(POLL_INTERVAL_MS * 4);
  expect(json).toHaveBeenCalledTimes(calls);
});

/** 2563ad4f26d246598ff327b8c5e93f66 / TASK-003 / AC-003: failed sends are never replayed; successful sends deduplicate. */
test('keeps a failed draft and appends a successful send exactly once', async () => {
  jest.useFakeTimers();
  signInAt(firstNotice.href);
  let sends = 0;
  const written = { ...secondMessage, text: 'Please use the side entrance.' };
  json.mockImplementation(async (path, decode, options) => {
    if (path === '/v1/auth/me') return decode(account);
    if (path === detailPath) return decode(complaint);
    if (path === inboxPath) return decode({ items: [], unread_count: 0 });
    if (path === threadPath && options?.method === 'POST') {
      sends += 1;
      expect(options.json).toEqual({ text: written.text });
      if (sends === 1) throw new ApiError('network', 'Connection lost');
      return decode(written);
    }
    if (path === threadPath) return decode({ items: sends < 2 ? [] : [written] });
    throw new Error(`Unexpected request: ${path}`);
  });

  render(<App />);
  await screen.findByText('No messages yet.');
  const message = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  fireEvent.change(message, { target: { value: written.text } });
  const send = screen.getByRole('button', { name: 'Send message' });
  fireEvent.click(send);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(message.value).toBe(written.text);
  expect(screen.queryByText(written.text, { selector: 'p' })).toBeNull();
  fireEvent(window, new Event('online'));
  await advance(POLL_INTERVAL_MS);
  expect(sends).toBe(1);

  fireEvent.click(send);
  expect(await screen.findByText('Message sent.')).toBeTruthy();
  await advance(POLL_INTERVAL_MS);
  expect(screen.getAllByText(written.text)).toHaveLength(1);
  expect(message.value).toBe('');
});

/** 2563ad4f26d246598ff327b8c5e93f66 / TASK-003 / AC-003: inbox refresh removes revoked items and opens only reauthorized links. */
test('drops a notification denied on open and follows an authorized read receipt', async () => {
  signInAt('/notifications');
  let revoked = false;
  let opened = false;
  json.mockImplementation(async (path, decode, options) => {
    if (path === '/v1/auth/me') return decode(account);
    if (path === inboxPath) {
      const current = opened ? { ...firstNotice, read_at: 120 } : firstNotice;
      return decode({ items: revoked ? [current] : [secondNotice, current],
        unread_count: revoked ? Number(!opened) : 2 });
    }
    if (path === `${inboxPath}/second/read` && options?.method === 'PATCH') {
      revoked = true;
      throw new ApiError('response', 'Not found', 404);
    }
    if (path === `${inboxPath}/first/read` && options?.method === 'PATCH') {
      opened = true;
      return decode({ ...firstNotice, read_at: 120 });
    }
    if (path === detailPath) return decode(complaint);
    if (path === threadPath) return decode({ items: [] });
    throw new Error(`Unexpected request: ${path}`);
  });

  render(<App />);
  const inbox = within(await screen.findByRole('region', { name: 'Notification inbox' }));
  const list = within(await inbox.findByRole('list'));
  const denied = await screen.findByRole('button', { name: secondNotice.message });
  const allowed = screen.getByRole('button', { name: firstNotice.message });
  expect(list.getAllByRole('button')).toEqual([denied, allowed]);
  fireEvent.click(denied);
  expect(await screen.findByText('This notification is no longer available.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: secondNotice.message })).toBeNull();
  expect(window.location.pathname).toBe('/notifications');
  fireEvent.click(allowed);
  expect(await screen.findByRole('heading', { name: 'Complaint details' })).toBeTruthy();
  expect(window.location.pathname).toBe(firstNotice.href);
  expect(screen.getByRole('link', { name: 'Notifications 0 unread' })).toBeTruthy();
});
