import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../App';
import { requestJson } from '../api/client';
import type { AdminApi, Role } from '../auth/session';
import { complaintRoute, staffPath } from '../complaints/api';
import Dashboard from './Dashboard';
import { dashboardPath } from './api';

jest.mock('../api/client', () => ({
  ApiError: class extends Error {},
  requestJson: jest.fn(),
}));

const json = jest.mocked(requestJson);
const reference = 'AC-104';
const asOf = 1_800_000_000;
const cases: { role: Role; title: string; action: string; href: string; preview: string;
  more: string; moreHref: string; metrics: Record<string, string> }[] = [
  {
    role: 'admin', title: 'Maintenance dashboard', action: 'Log assisted complaint', href: '/complaints/new',
    preview: 'Complaint queue preview', more: 'View complaint queue', moreHref: '/complaints',
    metrics: { total: 'Total complaints', pending: 'Pending', in_progress: 'In progress',
      resolved: 'Resolved', overdue: 'Overdue' },
  },
  {
    role: 'resident', title: 'My maintenance dashboard', action: 'Report an issue', href: '/complaints/new',
    preview: 'Recent updates', more: 'View history', moreHref: '/complaints',
    metrics: { total_submitted: 'Total submitted', open: 'Open', in_progress: 'In progress',
      resolved: 'Resolved' },
  },
  {
    role: 'staff', title: 'Maintenance work dashboard', action: 'View my assignments', href: '/tasks',
    preview: 'Recent assignments', more: 'View assignments', moreHref: '/tasks',
    metrics: { assigned: 'Assigned', pending: 'Pending', in_progress: 'In progress',
      completed: 'Completed', overdue: 'Overdue' },
  },
];

function payload(role: Role, metrics: Record<string, string>, title = 'Leaking tap') {
  return {
    role, as_of: asOf,
    metrics: Object.fromEntries(Object.entries(metrics).map(([key, label]) => [key, { label, count: 21 }])),
    recent: [{ reference, title, status: 'Assigned', priority_name: 'High',
      updated_at: asOf - 60, due_at: asOf + 60 }],
    staff_workload: [{ staff_id: 'staff-1', name: 'Jordan', active_count: 6 }],
    category_counts: [{ category_id: 'plumbing', name: 'Plumbing', count: 8 }],
  };
}

afterEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  jest.resetAllMocks();
});

/** 44ba3fb03c58436fb35a71e7f2ed3586 / TASK-002 / AC-002: role data, scoped links and keyboard entry. */
test.each(cases)('$role sees its own home and can open a recent complaint by keyboard', async (entry) => {
  const { role, title, action, href, preview, more, moreHref, metrics } = entry;
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/?role=admin');
  window.sessionStorage.setItem('maintenance:session', JSON.stringify({
    token: 'a'.repeat(48), expiresAt: Date.now() + 3600_000,
  }));
  json.mockImplementation(async (path, decode, options) => {
    if (path === '/v1/auth/me') return decode({ id: 'member', name: 'Sam', role, state: 'active' });
    if (path === dashboardPath) {
      expect(new Headers(options?.headers).get('Authorization')).toBe(`Bearer ${'a'.repeat(48)}`);
      return decode(payload(role, metrics));
    }
    if (path === staffPath) {
      return decode([{ id: 'staff-1', name: 'Jordan', state: 'active', skills: ['Plumbing repairs'],
        active_count: 99 }]);
    }
    throw new Error('Not part of the dashboard fixture');
  });

  render(<App />);
  await screen.findByRole('heading', { level: 1, name: title });
  expect(screen.getByRole('link', { name: action }).getAttribute('href')).toBe(href);
  expect(screen.getByRole('link', { name: more }).getAttribute('href')).toBe(moreHref);

  const table = await screen.findByRole('table', { name: preview });
  const glance = screen.getByRole('region', { name: 'At a glance' });
  expect(Array.from(glance.querySelectorAll('dt'), (term) => term.textContent)).toEqual(Object.values(metrics));
  expect(within(glance).getAllByText('21')).toHaveLength(Object.keys(metrics).length);
  expect(within(table).getByText('Assigned')).toBeTruthy();
  expect(within(table).getByText('High')).toBeTruthy();
  expect(Boolean(within(table).queryByRole('columnheader', { name: 'Due date' }))).toBe(role !== 'resident');
  if (role === 'admin') {
    const workload = screen.getByRole('region', { name: 'Staff workload' });
    expect(await within(workload).findByText('Plumbing repairs')).toBeTruthy();
    expect(within(workload).getByText('6 active')).toBeTruthy();
    expect(within(workload).getByRole('link', { name: 'Profiles' }).getAttribute('href')).toBe('/admin/staff');
    expect(within(screen.getByRole('region', { name: 'By category' })).getByText('8')).toBeTruthy();
  } else {
    expect(screen.queryByRole('region', { name: 'Staff workload' })).toBeNull();
    expect(json.mock.calls.some(([path]) => path === staffPath)).toBe(false);
  }

  const scrollRegion = table.parentElement;
  expect(scrollRegion?.getAttribute('aria-label')).toBe(preview);
  const recent = within(table).getByRole('link', { name: `${reference} Leaking tap` });
  expect(recent.getAttribute('href')).toBe(complaintRoute(reference));
  scrollRegion?.focus();
  await user.tab();
  expect(document.activeElement).toBe(recent);
  await user.keyboard('{Enter}');
  expect(window.location.pathname).toBe(complaintRoute(reference));
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: 'Complaint details' }));
});

/** 44ba3fb03c58436fb35a71e7f2ed3586 / TASK-002 / AC-002: failed initial reads are not empty or zero. */
test('distinguishes loading, a failed read, and a successful empty snapshot', async () => {
  const user = userEvent.setup();
  const empty = payload('resident', cases[1].metrics);
  const api: AdminApi = { json: async (_path, decode) => decode({ ...empty, recent: [] }) };
  const read = jest.spyOn(api, 'json').mockRejectedValueOnce(new Error('Offline'));
  render(<Dashboard api={api} role="resident" />);
  expect(screen.getByText('Loading dashboard…')).toBeTruthy();
  expect((await screen.findByRole('alert')).textContent).toBe('Could not load the dashboard.');
  expect(screen.queryByText('Total submitted')).toBeNull();
  expect(screen.queryByText('No complaint updates yet.')).toBeNull();
  const retry = screen.getByRole('button', { name: 'Retry' });
  retry.focus();
  await user.keyboard(' ');
  expect(await screen.findByText('No complaint updates yet.')).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Refresh' }));
});

/** 44ba3fb03c58436fb35a71e7f2ed3586 / TASK-002 / AC-002: refresh preserves focused recent links. */
test('keeps the last scoped snapshot and link focus during a failed background refresh', async () => {
  const snapshot = payload('staff', cases[2].metrics);
  const api: AdminApi = { json: async (_path, decode) => decode(snapshot) };
  const read = jest.spyOn(api, 'json');
  render(<Dashboard api={api} role="staff" />);
  const recent = await screen.findByRole('link', { name: `${reference} Leaking tap` });
  recent.focus();
  read.mockRejectedValueOnce(new Error('Offline'));
  fireEvent(window, new Event('online'));
  expect((await screen.findByRole('alert')).textContent).toContain('last loaded snapshot');
  expect(document.activeElement).toBe(recent);
  read.mockImplementationOnce(async (_path, decode) => decode(payload('staff', cases[2].metrics, 'Tap fixed')));
  fireEvent(window, new Event('online'));
  expect(await screen.findByRole('link', { name: `${reference} Tap fixed` })).toBe(recent);
  expect(document.activeElement).toBe(recent);
});
