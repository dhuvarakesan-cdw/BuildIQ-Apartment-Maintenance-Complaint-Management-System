import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../App';
import { ApiError, requestBlob, requestJson } from '../api/client';
import type { Role } from '../auth/session';
import {
  assignmentHistoryPath, complaintPath, completionUploadPolicyPath, queuePath, staffPath, staffProfilePath,
} from '../complaints/api';

jest.mock('../api/client', () => ({
  requestJson: jest.fn(),
  requestBlob: jest.fn(),
  ApiError: class extends Error {
    kind: string;
    status: number;
    fields: readonly { path: string; message: string }[];
    constructor(kind: string, message: string, status: number, fields = []) {
      super(message);
      this.kind = kind;
      this.status = status;
      this.fields = fields;
    }
  },
}));

const json = jest.mocked(requestJson);
const reference = 'CMP-work';
const path = complaintPath(reference);
const base = {
  reference, title: 'Leaking pipe', description: 'Water below the pipe', location: 'Kitchen',
  category_name: 'Plumbing', priority_name: 'Routine', status: 'Assigned', unit_id: 'unit-1',
  channel: 'Portal', submitted_at: 100, due_at: 200, updated_at: 110, revision: 2,
  assigned_staff_id: 'staff-id', history: [], attachments: [], notes: [], resolutions: [],
};

function signIn(role: Role, location: string) {
  window.history.replaceState(null, '', location);
  window.sessionStorage.setItem('maintenance:session', JSON.stringify({
    token: `${role}-test`, expiresAt: Date.now() + 60_000,
  }));
  return { id: `${role}-id`, role, name: 'Pat Example', state: 'active', email: 'pat@example.com',
    unit_id: null, onboarding_approved: true };
}

beforeAll(() => {
  if (!HTMLDialogElement.prototype.showModal) {
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true, value(this: HTMLDialogElement) { this.setAttribute('open', ''); } },
      close: { configurable: true, value(this: HTMLDialogElement) { this.removeAttribute('open'); } },
    });
  }
});

afterEach(() => {
  json.mockReset();
  jest.mocked(requestBlob).mockReset();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: staff retain a stale draft but lose detail on denial. */
test('staff can reconsider an updated complaint, then loses access after a denied retry', async () => {
  const account = signIn('staff', '/tasks');
  const reason = 'Need the building water supply isolated';
  let mutationCount = 0;
  let revision = 2;
  json.mockImplementation(async (request, decode, options) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === queuePath('')) return decode([{ ...base, status: 'In Progress' }]);
    if (request === path) return decode({ ...base, status: 'In Progress', revision });
    if (request === `${path}/actions/hold`) {
      expect(options?.json).toEqual({ reason, expected_revision: revision });
      mutationCount += 1;
      if (mutationCount === 1) {
        revision = 3;
        throw new ApiError('conflict', 'Stale', 409);
      }
      throw new ApiError('forbidden', 'Denied', 403);
    }
    throw new Error(`Unexpected request: ${request}`);
  });

  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('link', { name: /Leaking pipe/ }));
  await user.click(await screen.findByRole('button', { name: 'Place on hold' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Place on hold' }));
  const input = dialog.getByRole<HTMLTextAreaElement>('textbox', { name: 'Reason' });
  await user.type(input, reason);
  await user.click(dialog.getByRole('button', { name: 'Place on hold' }));
  expect((await dialog.findByRole('alert')).textContent).toMatch(/complaint was refreshed/i);
  expect(input.value).toBe(reason);
  expect(mutationCount).toBe(1);
  expect(dialog.getByText('Status: In Progress')).toBeTruthy();
  const retry = dialog.getByRole<HTMLButtonElement>('button', { name: 'Place on hold' });
  expect(retry.disabled).toBe(true);
  await user.click(dialog.getByRole('checkbox', { name: /reviewed the refreshed complaint/i }));
  await user.click(dialog.getByRole('button', { name: 'Place on hold' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not open this complaint/i);
  expect(screen.queryByText(base.description)).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: an empty admin candidate list cannot be submitted. */
test('admin follow-up queue flags expired responses and assignment handles no candidates', async () => {
  const account = signIn('admin', '/complaints');
  json.mockImplementation(async (request, decode) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === queuePath('')) return decode([{ ...base, status: 'Under Review', assigned_staff_id: null }]);
    if (request === queuePath('follow-up')) return decode([{ ...base, status: 'Resolved', response_expired: true }]);
    if (request === path) return decode({ ...base, status: 'Under Review', assigned_staff_id: null });
    if (request === staffPath) return decode([]);
    throw new Error(`Unexpected request: ${request}`);
  });

  const user = userEvent.setup();
  render(<App />);
  const filter = await screen.findByRole('combobox', { name: 'Follow-up filter' });
  await user.selectOptions(filter, 'follow-up');
  expect(await screen.findByText('Response expired')).not.toBeNull();
  await user.selectOptions(filter, '');
  await user.click(await screen.findByRole('link', { name: /Leaking pipe/ }));
  await user.click(await screen.findByRole('button', { name: 'Assign' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Assign' }));
  expect(await dialog.findByText(/no eligible staff/i)).not.toBeNull();
  expect(dialog.getByRole<HTMLButtonElement>('button', { name: 'Assign' }).disabled).toBe(true);
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: overdue hold stays visible; former history has no links. */
test('staff overdue work includes a dated on-hold assignment and history does not link to former work', async () => {
  const account = signIn('staff', '/overdue');
  json.mockImplementation(async (request, decode) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === queuePath('overdue')) return decode([{ ...base, status: 'On Hold', overdue: true }]);
    if (request === assignmentHistoryPath) return decode([{
      id: 'previous-assignment', complaint_reference: 'CMP-former', assigned_at: 100, ended_at: 160,
    }]);
    throw new Error(`Unexpected request: ${request}`);
  });

  const user = userEvent.setup();
  render(<App />);
  expect(await screen.findByText('On Hold', { exact: true })).not.toBeNull();
  expect(screen.getByText('Overdue', { exact: true }).closest('td')?.querySelector('time')?.dateTime)
    .toBe(new Date(base.due_at * 1000).toISOString());
  await user.click(screen.getByRole('link', { name: 'Assignment history' }));
  expect(await screen.findByText('CMP-former')).not.toBeNull();
  expect(screen.queryByRole('link', { name: 'CMP-former' })).toBeNull();
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: resident closure needs no feedback; rework needs a reason. */
test('resident can confirm closure without feedback after reviewing the request-more-work form', async () => {
  const account = signIn('resident', '/complaints');
  json.mockImplementation(async (request, decode, options) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === queuePath('')) return decode([{ ...base, status: 'Resolved' }]);
    if (request === path) return decode({ ...base, status: 'Resolved', resolutions: [{
      id: 'resolution-1', summary: 'The pipe was replaced.', resolved_at: 120, response_expires_at: 240,
    }] });
    if (request === `${path}/actions/confirm`) {
      expect(options?.json).toEqual({ expected_revision: 2 });
      return decode({ ...base, status: 'Closed', revision: 3 });
    }
    throw new Error(`Unexpected request: ${request}`);
  });

  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('link', { name: /Leaking pipe/ }));
  await user.click(await screen.findByRole('button', { name: 'Request more work' }));
  const rework = within(screen.getByRole('dialog', { name: 'Request more work' }));
  expect(rework.getByRole<HTMLTextAreaElement>('textbox', { name: 'Reason' }).required).toBe(true);
  await user.click(rework.getByRole('button', { name: 'Cancel' }));
  await user.click(screen.getByRole('button', { name: 'Confirm closure' }));
  const closure = within(screen.getByRole('dialog', { name: 'Confirm closure' }));
  expect(closure.queryByRole('textbox')).toBeNull();
  await user.click(closure.getByRole('button', { name: 'Confirm closure' }));
  expect(await screen.findByText('Confirm closure: saved.')).not.toBeNull();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: completion evidence stays private by default. */
test('staff can resolve with one private evidence image and separate public and internal text', async () => {
  const account = signIn('staff', '/complaints/CMP-work');
  const image = new File(['image'], 'repair.png', { type: 'image/png' });
  json.mockImplementation(async (request, decode, options) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === path) return decode({ ...base, status: 'In Progress' });
    if (request === completionUploadPolicyPath) {
      return decode({ allowed_formats: ['PNG'], max_file_bytes: 16 });
    }
    if (request === `${path}/actions/resolve`) {
      expect(options?.form?.get('purpose')).toBe('completion_evidence');
      expect(options?.form?.get('files')).toEqual(image);
      expect(JSON.parse(String(options?.form?.get('payload')))).toEqual({
        expected_revision: 2, summary: 'Pipe repaired', note: 'Used a spare connector', completion_image: true,
      });
      return decode({ ...base, status: 'Resolved', revision: 3,
        resolutions: [{ id: 'resolution', summary: 'Pipe repaired', resolved_at: 120, response_expires_at: 240 }],
        notes: [{ id: 'note', note: 'Used a spare connector', occurred_at: 120, shared: false, actor_id: 'staff-id' }],
        attachments: [{ id: 'repair', filename: image.name, purpose: 'completion_evidence', size_bytes: image.size }],
      });
    }
    throw new Error(`Unexpected request: ${request}`);
  });

  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Resolve' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Resolve' }));
  expect(await dialog.findByText('One PNG image, up to 16 bytes.')).toBeTruthy();
  expect(dialog.getByRole<HTMLInputElement>('checkbox', { name: /share this image/i }).checked).toBe(false);
  await user.type(dialog.getByRole('textbox', { name: 'Resident-visible summary' }), 'Pipe repaired');
  await user.type(dialog.getByRole('textbox', { name: /internal work note/i }), 'Used a spare connector');
  const picker = dialog.getByLabelText<HTMLInputElement>(/completion evidence/i);
  expect(picker.accept).toBe('image/png,.png');
  await user.upload(picker, new File([''], 'empty.png', { type: 'image/png' }));
  await user.click(dialog.getByRole('button', { name: 'Resolve' }));
  expect(dialog.getByRole('alert').textContent).toMatch(/nonempty/);
  await user.upload(picker, new File(['x'.repeat(17)], 'large.png', { type: 'image/png' }));
  await user.click(dialog.getByRole('button', { name: 'Resolve' }));
  expect(dialog.getByRole('alert').textContent).toMatch(/no larger than 16 bytes/);
  await user.upload(picker, image);
  await user.click(dialog.getByRole('button', { name: 'Resolve' }));
  expect(await screen.findByText('Resolve: saved.')).not.toBeNull();
  expect(within(screen.getByRole('region', { name: 'Resident-visible summary' }))
    .queryByText('Used a spare connector')).toBeNull();
  expect(within(screen.getByRole('region', { name: 'Internal work record' }))
    .getByText('Used a spare connector')).not.toBeNull();
  expect(json.mock.calls.some(([request]) => request.endsWith('/visibility'))).toBe(false);
});

const staffProfile = {
  id: 'staff-id', name: 'Pat Plumber', state: 'active', skills: ['Plumbing'],
  available: true, active_count: 1, responsibilities: 'Pipe repair',
};

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: an admin reviews the new owner before retrying. */
test('stale reassignment shows the latest owner with the original reason intact', async () => {
  const account = signIn('admin', '/complaints/CMP-work');
  const newOwner = { ...staffProfile, id: 'new-owner', name: 'Robin Repair' };
  const candidate = { ...staffProfile, id: 'candidate', name: 'Alex Technician', available: null };
  let updated = false;
  json.mockImplementation(async (request, decode, options) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === path) return decode(updated
      ? { ...base, status: 'Accepted', revision: 3, assigned_staff_id: newOwner.id } : base);
    if (request === staffPath) return decode([staffProfile, newOwner, candidate]);
    if (request === staffProfilePath(staffProfile.id)) return decode(staffProfile);
    if (request === staffProfilePath(newOwner.id)) return decode(newOwner);
    if (request === `${path}/actions/reassign`) {
      expect(options?.json).toEqual({ expected_revision: 2, staff_id: candidate.id, reason: 'Shift change' });
      updated = true;
      throw new ApiError('conflict', 'Stale', 409);
    }
    throw new Error(`Unexpected request: ${request}`);
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Reassign' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Reassign' }));
  await user.click(await dialog.findByRole('radio', { name: /Alex Technician/ }));
  const reason = dialog.getByRole<HTMLTextAreaElement>('textbox', { name: 'Reason' });
  await user.type(reason, 'Shift change');
  await user.click(dialog.getByRole('button', { name: 'Reassign' }));
  const refreshed = within(await dialog.findByRole('group', { name: 'Refreshed complaint' }));
  expect(refreshed.getByText('Status: Accepted')).toBeTruthy();
  expect(await refreshed.findByText('Current owner: Robin Repair')).toBeTruthy();
  expect(reason.value).toBe('Shift change');
  expect(dialog.queryByRole('radio', { name: /Robin Repair/ })).toBeNull();
  await user.click(await dialog.findByRole('radio', { name: /Alex Technician/ }));
  const retry = dialog.getByRole<HTMLButtonElement>('button', { name: 'Reassign' });
  expect(retry.disabled).toBe(true);
  await user.click(refreshed.getByRole('checkbox', { name: /reviewed the refreshed complaint/i }));
  expect(retry.disabled).toBe(false);
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: item denial hides only the affected content until scoped refresh. */
test.each([true, false])('handles note sharing denial with complaint access retained: %s', async (allowed) => {
  const account = signIn('staff', '/complaints/CMP-work');
  const note = { id: 'new-note', note: 'Private repair notes', occurred_at: 140, shared: false, actor_id: account.id };
  const existingNote = { ...note, id: 'old-note', note: 'Existing repair record', occurred_at: 120 };
  let saved = false;
  let checkComplaint: (() => void) | undefined;
  const previous = { ...base, status: 'In Progress', notes: [existingNote] };
  const current = { ...previous, revision: 3, notes: [existingNote, note] };
  json.mockImplementation(async (request, decode, options) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === path) {
      if (!saved) return decode(previous);
      await new Promise<void>((resolve) => { checkComplaint = resolve; });
      if (!allowed) throw new ApiError('forbidden', 'Denied', 403);
      return decode(current);
    }
    if (request === `${path}/actions/progress-note`) return decode(current);
    if (request === `${path}/actions/note-visibility`) {
      expect(options?.json).toEqual({ expected_revision: 3, note_id: note.id, shared: true });
      saved = true;
      throw new ApiError('response', 'Missing item', 404);
    }
    throw new Error(`Unexpected request: ${request}`);
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Record progress' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Record progress' }));
  await user.type(dialog.getByRole('textbox', { name: 'Progress note' }), note.note);
  await user.click(dialog.getByRole('checkbox', { name: /share this note/i }));
  await user.click(dialog.getByRole('button', { name: 'Record progress' }));
  const record = within(screen.getByRole('region', { name: 'Internal work record' }));
  await waitFor(() => expect(checkComplaint).toBeDefined());
  expect(record.queryByText(note.note)).toBeNull();
  expect(record.getByText(existingNote.note)).toBeTruthy();
  checkComplaint?.();
  if (allowed) {
    expect(await screen.findByText('The work was saved, but sharing was denied for this item.')).toBeTruthy();
    expect(record.queryByText(note.note)).toBeNull();
    expect(screen.getByText(base.description)).toBeTruthy();
  } else {
    expect(await screen.findByRole('heading', { name: 'Complaint unavailable' })).toBeTruthy();
    expect(screen.queryByText(base.description)).toBeNull();
  }
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: staff can retry only their server-authorized evidence share. */
test('resolution survives a sharing conflict and offers an item-scoped retry', async () => {
  const account = signIn('staff', '/complaints/CMP-work');
  const image = new File(['image'], 'repair.webp', { type: 'image/webp' });
  const otherItem = { id: 'other', filename: 'older.webp', purpose: 'completion_evidence', size_bytes: 6 };
  const newItem = { ...otherItem, id: 'repair', filename: image.name, can_change_visibility: true };
  const visiblePath = `${path}/attachments/${newItem.id}/visibility`;
  let shareAttempts = 0;
  const previous = { ...base, status: 'In Progress', attachments: [otherItem] };
  const resolved = { ...previous, status: 'Resolved', revision: 3, attachments: [otherItem, newItem] };
  json.mockImplementation(async (request, decode, options) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === path) return decode(shareAttempts ? { ...resolved, revision: 4 } : previous);
    if (request === completionUploadPolicyPath) return decode({ allowed_formats: ['WEBP'], max_file_bytes: 16 });
    if (request === `${path}/actions/resolve`) return decode(resolved);
    if (request === visiblePath) {
      expect(options?.json).toEqual({ expected_revision: 3 + shareAttempts, visibility: 'complaint' });
      shareAttempts += 1;
      if (shareAttempts === 1) throw new ApiError('conflict', 'Stale', 409);
      return decode({ revision: 5 });
    }
    throw new Error(`Unexpected request: ${request}`);
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Resolve' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Resolve' }));
  expect(await dialog.findByText('One WEBP image, up to 16 bytes.')).toBeTruthy();
  await user.type(dialog.getByRole('textbox', { name: 'Resident-visible summary' }), 'Fixed');
  await user.upload(dialog.getByLabelText(/completion evidence/i), image);
  await user.click(dialog.getByRole('checkbox', { name: /share this image/i }));
  await user.click(dialog.getByRole('button', { name: 'Resolve' }));
  expect(await screen.findByText('The work was saved, but the requested sharing was not confirmed.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Change visibility: older.webp/ })).toBeNull();
  await user.click(screen.getByRole('button', { name: `Change visibility: ${image.name}` }));
  const retry = within(screen.getByRole('dialog', { name: 'Change evidence visibility' }));
  await user.click(retry.getByRole('checkbox', { name: /share this item/i }));
  await user.click(retry.getByRole('button', { name: 'Change evidence visibility' }));
  expect(await screen.findByText('Change evidence visibility: saved.')).toBeTruthy();
  expect(shareAttempts).toBe(2);
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: admin closure depends on refreshed server eligibility. */
test('admin detail refreshes at the response deadline before allowing closure', async () => {
  jest.useFakeTimers();
  try {
    const account = signIn('admin', '/complaints/CMP-work');
    const expiresAt = Math.ceil(Date.now() / 1000) + 2;
    let responseExpired = false;
    json.mockImplementation(async (request, decode) => {
      if (request === '/v1/auth/me') return decode(account);
      if (request === path) return decode({ ...base, status: 'Resolved', assigned_staff_id: null,
        response_expired: responseExpired,
        resolutions: [{ id: 'resolution', summary: 'Fixed', resolved_at: 120, response_expires_at: expiresAt }],
      });
      throw new Error(`Unexpected request: ${request}`);
    });
    render(<App />);
    await screen.findByText('Fixed');
    expect(screen.queryByRole('button', { name: 'Close complaint' })).toBeNull();
    responseExpired = true;
    await act(async () => { jest.advanceTimersByTime(3000); });
    expect(await screen.findByText('The resident response window has expired.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close complaint' })).toBeTruthy();
  } finally {
    jest.useRealTimers();
  }
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: directory, workload, history, and profile editing are linked. */
test('administrator can inspect a staff profile and update availability', async () => {
  const account = signIn('admin', '/admin/staff');
  const profilePath = staffProfilePath(staffProfile.id);
  json.mockImplementation(async (request, decode, options) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === staffPath && options?.method === 'PATCH') {
      expect(options.json).toEqual({ staff_id: staffProfile.id, available: false });
      return decode({ ...staffProfile, available: false });
    }
    if (request === staffPath) return decode([staffProfile]);
    if (request === profilePath) return decode(staffProfile);
    if (request === queuePath('active')) return decode([base]);
    if (request === `${profilePath}/history`) return decode([{
      id: 'prior', complaint_reference: 'CMP-prior', assigned_at: 100,
      accepted_at: 110, resolved_at: 160, ended_at: 170,
    }]);
    throw new Error(`Unexpected request: ${request}`);
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('link', { name: staffProfile.name }));
  expect(await screen.findByRole('link', { name: /Leaking pipe/ })).toBeTruthy();
  expect(await screen.findByRole('rowheader', { name: 'CMP-prior' })).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Edit profile' }));
  const edit = within(screen.getByRole('dialog'));
  await user.click(edit.getByRole('button', { name: 'Save profile' }));
  expect(edit.getByRole('alert').textContent).toBe('No profile changes to save.');
  await user.selectOptions(edit.getByRole('combobox', { name: 'Availability' }), 'no');
  await user.click(edit.getByRole('button', { name: 'Save profile' }));
  expect(await screen.findByText('Staff profile saved.')).toBeTruthy();
  expect(screen.getByText('Unavailable')).toBeTruthy();
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: deadline updates require a valid new local date and reason. */
test('deadline override validates unchanged and whitespace inputs before saving an instant', async () => {
  const account = signIn('admin', '/complaints/CMP-work');
  const original = '2030-05-01T10:30';
  const replacement = '2030-05-01T11:30';
  const due = new Date(original).getTime() / 1000;
  const nextDue = new Date(replacement).getTime() / 1000;
  const unchanged = { ...base, status: 'Under Review', assigned_staff_id: null, due_at: due };
  json.mockImplementation(async (request, decode, options) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === path) return decode(unchanged);
    if (request === `${path}/actions/override-due`) {
      expect(options?.json).toEqual({ reason: 'Access delayed', due_at: nextDue, expected_revision: 2 });
      return decode({ ...unchanged, revision: 3, due_at: nextDue });
    }
    throw new Error(`Unexpected request: ${request}`);
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Change deadline' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Change deadline' }));
  const date = dialog.getByLabelText(/New deadline/);
  const reason = dialog.getByRole('textbox', { name: 'Reason' });
  const save = dialog.getByRole('button', { name: 'Change deadline' });
  expect(dialog.getByText(/Current deadline/).textContent).toContain(
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  await user.type(date, original);
  await user.type(reason, '   ');
  await user.click(save);
  expect(dialog.getByRole('alert').textContent).toBe('Enter a reason.');
  await user.clear(reason);
  await user.type(reason, 'Access delayed');
  await user.click(save);
  expect(dialog.getByRole('alert').textContent).toMatch(/different, unambiguous/);
  await user.clear(date);
  await user.type(date, replacement);
  await user.click(save);
  expect(await screen.findByText('Change deadline: saved.')).toBeTruthy();
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: file denial does not imply denial of the complaint. */
test('a denied attachment download keeps the complaint and removes the unavailable file', async () => {
  const account = signIn('staff', '/complaints/CMP-work');
  const attachment = { id: 'proof', filename: 'proof.png', purpose: 'completion_evidence', size_bytes: 6 };
  const download = jest.mocked(requestBlob);
  download.mockRejectedValueOnce(new ApiError('response', 'Network failure', 500));
  download.mockRejectedValueOnce(new ApiError('response', 'Missing file', 404));
  json.mockImplementation(async (request, decode) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === path) return decode({ ...base, attachments: download.mock.calls.length < 2 ? [attachment] : [] });
    throw new Error(`Unexpected request: ${request}`);
  });
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Download proof.png' }));
  expect(await screen.findByText('Download failed. Try again.')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Download proof.png' }));
  expect(await screen.findByText('No attachments are available.')).toBeTruthy();
  expect(screen.getByText(base.description)).toBeTruthy();
  expect(download.mock.calls[1][0]).toBe('/v1/attachments/proof');
});

/** a8cf7e5bfd854f92a29160b9eee6e03d / TASK-002 / AC-003: unfinished staff work keeps role-appropriate next actions. */
test('staff can accept, start, hold, and resume from the complaint detail', async () => {
  const account = signIn('staff', '/complaints/CMP-work');
  const transitions = [
    { label: 'Accept', command: 'accept', status: 'Accepted' },
    { label: 'Start work', command: 'start', status: 'In Progress' },
    { label: 'Place on hold', command: 'hold', status: 'On Hold', reason: 'Awaiting parts' },
    { label: 'Resume work', command: 'resume', status: 'In Progress' },
  ];
  let index = 0;
  json.mockImplementation(async (request, decode, options) => {
    if (request === '/v1/auth/me') return decode(account);
    if (request === path) return decode(base);
    const transition = transitions[index];
    if (request === `${path}/actions/${transition.command}`) {
      expect(options?.json).toEqual({ expected_revision: base.revision + index,
        ...(transition.reason && { reason: transition.reason }) });
      index += 1;
      return decode({ ...base, revision: base.revision + index, status: transition.status });
    }
    throw new Error(`Unexpected request: ${request}`);
  });
  const user = userEvent.setup();
  render(<App />);
  for (const transition of transitions) {
    await user.click(await screen.findByRole('button', { name: transition.label }));
    const dialog = within(screen.getByRole('dialog', { name: transition.label }));
    if (transition.reason) await user.type(dialog.getByRole('textbox', { name: 'Reason' }), transition.reason);
    await user.click(dialog.getByRole('button', { name: transition.label }));
    expect(await screen.findByText(`${transition.label}: saved.`)).toBeTruthy();
  }
  expect(await screen.findByRole('button', { name: 'Resolve' })).toBeTruthy();
});
