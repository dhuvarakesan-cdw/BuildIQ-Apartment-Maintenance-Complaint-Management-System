import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../App';
import { accountsPath, propertyPath } from '../admin/data';
import { ApiError, requestJson } from '../api/client';
import type { Account } from '../auth/session';
import {
  complaintListRoute, complaintsPath, complaintRoute, configurationRoute, directoryPath, intakeRoute,
} from './api';

jest.mock('../api/client', () => ({
  requestJson: jest.fn(),
  ApiError: class extends Error {
    kind: string;
    status: number | undefined;
    fields: { path: string; message: string }[];

    constructor(
      kind: string, message: string, status?: number,
      fields: { path: string; message: string }[] = [],
    ) {
      super(message);
      this.kind = kind;
      this.status = status;
      this.fields = fields;
    }
  },
}));

const json = jest.mocked(requestJson);
const complaint = {
  reference: 'CMP-shared', title: 'Leaking tap', description: 'The tap drips continuously.',
  location: 'Kitchen', channel: 'Phone', unit_id: 'unit-101', status: 'Submitted',
  category_name: 'Plumbing', priority_name: 'Routine', submitted_at: 1_800_000_000,
  due_at: 1_800_003_600, updated_at: 1_800_000_600,
};
const options = {
  categories: [{ id: 'plumbing', name: 'Plumbing', active: true }],
  priorities: [{ id: 'routine', name: 'Routine', active: true, target_seconds: 3600 }],
  emergency_notice: 'Complaint intake does not request emergency response.', emergency_guidance: null,
  upload_policy: { allowed_formats: ['PNG'], max_file_bytes: 16 },
};

function signInAs(role: Account['role'], path: string) {
  window.history.replaceState(null, '', path);
  window.sessionStorage.setItem('maintenance:session', JSON.stringify({
    token: `${role}-test`, expiresAt: Date.now() + 60_000,
  }));
  return {
    id: `${role}-id`, role, name: 'Test User', state: 'active', email: 'user@example.com',
    unit_id: role === 'resident' ? complaint.unit_id : null,
  };
}

beforeEach(() => json.mockReset());
afterEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

/** 4a927cd1ee3b418dbeec0aa6f325fa5c / TASK-003 / AC-003: both permitted lists open the same detail by keyboard. */
test.each(['admin', 'resident'] as const)('%s opens the shared complaint from their scoped list', async (role) => {
  const account = signInAs(role, `/${role}`);
  json.mockImplementation(async (path, decode) => {
    if (path === '/v1/auth/me') return decode(account);
    if (path === complaintsPath) return decode([complaint]);
    if (path === `${complaintsPath}/${complaint.reference}`) {
      return decode({ ...complaint, attachments: [], history: [] });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  const user = userEvent.setup();
  const list = role === 'admin' ? 'Complaint queue' : 'Complaint history';
  render(<App />);
  const nav = await screen.findByRole('link', { name: list });
  nav.focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: list }));
  const table = await screen.findByRole('table', { name: list });
  expect(within(table).getByRole('columnheader', { name: role === 'admin' ? 'Due date' : 'Updated' }))
    .toBeTruthy();
  const timestamp = role === 'admin' ? complaint.due_at : complaint.updated_at;
  expect(table.querySelector('time')?.dateTime).toBe(new Date(timestamp * 1000).toISOString());
  const link = within(table).getByRole('link', { name: /Leaking tap.*CMP-shared/ });
  link.focus();
  await user.keyboard('{Enter}');
  expect(window.location.pathname).toBe(complaintRoute(complaint.reference));
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Complaint details' }));
  expect(await screen.findByText(complaint.description)).toBeTruthy();
});

/** 4a927cd1ee3b418dbeec0aa6f325fa5c / TASK-003 / AC-003: rejected uploads focus errors; retry reuses the draft and key. */
test('recovers from upload rejection and an uncertain commit without losing the complaint', async () => {
  const account = signInAs('resident', intakeRoute);
  const keys: (string | null)[] = [];
  const bodies: FormData[] = [];
  json.mockImplementation(async (path, decode, request) => {
    if (path === '/v1/auth/me') return decode(account);
    if (path === `${complaintsPath}/intake-options`) return decode(options);
    if (path === complaintsPath && request?.method === 'POST' && request.form) {
      keys.push(new Headers(request.headers).get('Idempotency-Key'));
      bodies.push(request.form);
      if (keys.length === 1) {
        throw new ApiError('validation', 'Invalid submission', 422,
          [{ path: 'files.0', message: 'Invalid value.' }]);
      }
      if (keys.length === 2) throw new ApiError('network', 'Connection lost');
      return decode(complaint);
    }
    if (path === `${complaintsPath}/${complaint.reference}`) {
      return decode({ ...complaint, attachments: [], history: [] });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  const user = userEvent.setup({ applyAccept: false });
  render(<App />);
  await screen.findByRole('option', { name: 'Routine' });
  const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Title' });
  await user.type(title, complaint.title);
  await user.type(screen.getByRole('textbox', { name: 'Description' }), complaint.description);
  await user.type(screen.getByRole('textbox', { name: 'Location' }), complaint.location);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Category' }), 'plumbing');
  await user.selectOptions(screen.getByRole('combobox', { name: 'Priority' }), 'routine');
  const upload = screen.getByLabelText<HTMLInputElement>('Attachment (optional)');
  expect(upload.accept).toBe('.png');
  expect(screen.getByText('One PNG image, up to 16 bytes.')).toBeTruthy();
  const submit = screen.getByRole('button', { name: 'Submit complaint' });
  await user.upload(upload, new File(['unsupported'], 'tap.jpg', { type: 'image/jpeg' }));
  await user.click(submit);
  expect(screen.getByRole('link', { name: /enabled format/ })).toBeTruthy();
  await user.upload(upload, new File(['a'.repeat(17)], 'large.png', { type: 'image/png' }));
  await user.click(submit);
  expect(screen.getByRole('link', { name: /no larger than 16 bytes/ })).toBeTruthy();
  expect(keys).toHaveLength(0);
  await user.upload(upload, new File(['bad'], 'bad.png', { type: 'image/png' }));
  submit.focus();
  await user.keyboard('{Enter}');
  const summary = await screen.findByRole('region', { name: 'Check the submitted information' });
  expect(document.activeElement).toBe(summary);
  expect(within(summary).getByRole('link', { name: /bad\.png.*rejected/ }).getAttribute('href'))
    .toBe(`#${upload.id}`);
  expect(upload.getAttribute('aria-invalid')).toBe('true');
  expect(title.value).toBe(complaint.title);

  const replacement = new File(['replacement'], 'tap.png', { type: 'image/png' });
  await user.upload(upload, replacement);
  await user.click(submit);
  await user.click(await screen.findByRole('link', { name: 'Check complaints' }));
  expect(window.location.pathname).toBe(complaintListRoute);
  await user.click(screen.getByRole('link', { name: 'Resume pending submission' }));
  const retry = await screen.findByRole('button', { name: 'Retry submission' });
  const resumedTitle = screen.getByRole<HTMLInputElement>('textbox', { name: 'Title' });
  expect(resumedTitle.value).toBe(complaint.title);
  expect(resumedTitle.matches(':disabled')).toBe(true);
  expect(screen.getByText('Selected attachment: tap.png')).toBeTruthy();
  retry.focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(window.location.pathname).toBe(complaintRoute(complaint.reference)));
  expect(await screen.findByText(`Complaint submitted. Reference: ${complaint.reference}.`))
    .toBeTruthy();
  expect(keys).toEqual([expect.any(String), expect.any(String), keys[1]]);
  expect(keys[0]).not.toBe(keys[1]);
  expect(bodies[2].get('payload')).toBe(bodies[1].get('payload'));
  expect(bodies[2].get('files')).toBe(replacement);
});

/** 4a927cd1ee3b418dbeec0aa6f325fa5c / TASK-003 / AC-003: an administrator can edit intake options
 * and use the refreshed options and verified unit on the permitted assisted path. */
test('edits a priority and reloads the choices in assisted intake', async () => {
  const account = signInAs('admin', configurationRoute);
  const resident = {
    ...account, id: 'resident-id', role: 'resident', name: 'Verified Resident',
    unit_id: complaint.unit_id, onboarding_approved: true, can_reenable: false,
    can_reissue_invitation: false,
  };
  const unit = {
    id: complaint.unit_id, kind: 'units', name: null, number: '101', parent_id: 'floor-1',
    occupancy_state: 'occupied',
    path: { building_name: 'Oak', block_name: 'North', floor_number: '1', unit_number: '101' },
  };
  let [priority] = options.priorities;
  json.mockImplementation(async (path, decode, request) => {
    if (path === '/v1/auth/me') return decode(account);
    if (path === directoryPath('categories')) return decode(options.categories);
    if (path === directoryPath('priorities')) return decode([priority]);
    if (path === `${directoryPath('priorities')}/routine` && request?.method === 'PATCH') {
      expect(request.json).toEqual({ name: 'Urgent', active: true, target_seconds: 7200 });
      priority = { ...priority, name: 'Urgent', target_seconds: 7200 };
      return decode(priority);
    }
    if (path === accountsPath) return decode([resident]);
    if (path === `${propertyPath}/units`) return decode([unit]);
    if (path === complaintsPath) return decode([]);
    if (path === `${complaintsPath}/intake-options`) {
      return decode({ ...options, priorities: [priority] });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  const dialog = HTMLDialogElement.prototype;
  const showModal = Object.getOwnPropertyDescriptor(dialog, 'showModal');
  const close = Object.getOwnPropertyDescriptor(dialog, 'close');
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.setAttribute('open', ''); } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.removeAttribute('open'); } },
  });
  const user = userEvent.setup();
  const app = render(<App />);
  try {
    await user.click(await screen.findByRole('button', { name: 'Edit Routine' }));
    const editor = screen.getByRole('dialog', { name: 'Edit priority' });
    const save = within(editor).getByRole('button', { name: 'Save' });
    const name = within(editor).getByRole('textbox', { name: 'Name' });
    const hours = within(editor).getByRole('spinbutton', { name: 'Target hours' });
    await user.clear(name);
    await user.clear(hours);
    await user.click(save);
    expect(within(editor).getByRole('link', { name: 'Name is required.' })).toBeTruthy();
    await user.type(name, 'Urgent');
    await user.type(hours, '2');
    await user.click(save);
    await screen.findByRole('rowheader', { name: 'Urgent' });
    await user.click(screen.getByRole('link', { name: 'Complaint queue' }));
    await user.click(screen.getByRole('link', { name: 'Log assisted complaint' }));
    await screen.findByRole('option', { name: 'Urgent' });
    const linkedUnit = screen.getByRole<HTMLInputElement>('textbox', { name: 'Verified unit' });
    expect(linkedUnit.value).toBe('');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Verified resident' }), resident.id);
    expect(linkedUnit.readOnly).toBe(true);
    expect(linkedUnit.value).toContain('101');
  } finally {
    app.unmount();
    if (showModal) Object.defineProperty(dialog, 'showModal', showModal);
    else Reflect.deleteProperty(dialog, 'showModal');
    if (close) Object.defineProperty(dialog, 'close', close);
    else Reflect.deleteProperty(dialog, 'close');
  }
});
