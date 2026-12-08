import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AdminApi } from '../auth/session';
import Accounts from './Accounts';
import Property from './Property';
import { accountsPath, propertyPath } from './data';
import type { ManagedAccount, Unit } from './data';

jest.mock('../api/client', () => ({ ApiError: class extends Error {} }));

type AdminRequest = (path: Parameters<AdminApi['json']>[0],
  options?: Parameters<AdminApi['json']>[2]) => Promise<unknown>;

function makeApi(request: AdminRequest): AdminApi {
  return { json: async (path, decode, options) => decode(await request(path, options)) };
}

function stubDialog() {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) { this.setAttribute('open', ''); },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) { this.removeAttribute('open'); },
    },
  });
}

function makeUnit(id: string, building: string): Unit {
  return {
    id, kind: 'units', name: null, number: '101', parent_id: `${id}-floor`,
    occupancy_state: 'occupied',
    path: { building_name: building, block_name: 'A', floor_number: '1', unit_number: '101' },
  };
}

/** 2ac5bac6fe4f4d9890fdb9a7176c6a9b / TASK-002 / AC-003: verifies explicit unit selection,
 * invitation retry without duplicate creation, and occupancy reloaded by unit ID after a move. */
test('invites and moves a verified resident between identically numbered units', async () => {
  stubDialog();
  const user = userEvent.setup();
  const east = makeUnit('east-101', 'East');
  const west = makeUnit('west-101', 'West');
  const accounts: ManagedAccount[] = [];
  const apiRequest = jest.fn<ReturnType<AdminRequest>, Parameters<AdminRequest>>(async (path, options) => {
    if (path === accountsPath && options?.method === 'POST') {
      const account = { ...(options.json as Pick<ManagedAccount,
        'name' | 'email' | 'role' | 'unit_id' | 'onboarding_approved'>),
        id: 'resident-1', state: 'invited', can_reenable: false, can_reissue_invitation: true,
      } as const;
      accounts.push(account);
      return account;
    }
    if (path === `${accountsPath}/resident-1/invite`) {
      const attempts = apiRequest.mock.calls.filter(([url]) => url === path).length;
      if (attempts === 1) throw new Error('Relay unavailable');
      return { status: 'relay_accepted' };
    }
    if (path === `${accountsPath}/resident-1` && options?.method === 'PATCH') {
      accounts[0] = { ...accounts[0], ...(options.json as Pick<ManagedAccount, 'unit_id'>) };
      return accounts[0];
    }
    if (path === accountsPath) return [...accounts];
    if (path === `${propertyPath}/units`) return [east, west];
    const unit = [east, west].find(({ id }) => path === `${propertyPath}/units/${id}`);
    if (unit) {
      return { ...unit, residents: accounts.filter(({ unit_id: id }) => id === unit.id)
        .map(({ id, name, state }) => ({ account_id: id, name, state })) };
    }
    return [];
  });
  const api = makeApi(apiRequest);

  const directory = render(<Property api={api} />);
  expect((await screen.findByRole('link', { name: 'East / A / Floor 1 / Unit 101' }))
    .getAttribute('href')).toBe('/admin/property/units/east-101');
  expect(screen.getByRole('link', { name: 'West / A / Floor 1 / Unit 101' })
    .getAttribute('href')).toBe('/admin/property/units/west-101');
  directory.unmount();

  const page = render(<Accounts api={api} accountId={null} clearAccount={jest.fn()} />);
  await user.click(await screen.findByRole('button', { name: 'Invite resident' }));
  const invite = within(screen.getByRole('dialog', { name: 'Invite resident' }));
  const units = invite.getByRole<HTMLSelectElement>('combobox', { name: 'Verified unit' });
  expect(units.value).toBe('');
  await user.type(invite.getByLabelText('Name'), 'Sam Resident');
  await user.type(invite.getByLabelText('Email'), 'sam@example.com');
  await user.selectOptions(units, west.id);
  await user.click(invite.getByRole('button', { name: 'Send invitation' }));
  expect(accounts).toHaveLength(0);
  await user.click(invite.getByRole('checkbox', { name: /I verified/ }));
  await user.click(invite.getByRole('button', { name: 'Send invitation' }));
  expect((await invite.findByRole('alert')).textContent).toMatch(/account was saved/);
  await user.click(invite.getByRole('button', { name: 'Retry invitation' }));
  const resident = await screen.findByRole('row', { name: /Sam Resident/ });
  expect(resident.textContent).toContain('West / A / Floor 1 / Unit 101');
  expect(resident.textContent).toContain('Invited');
  expect(apiRequest.mock.calls.filter(([url, options]) => (
    url === accountsPath && options?.method === 'POST'
  ))).toHaveLength(1);

  const opener = within(resident).getByRole('button', { name: /Manage account/ });
  await user.click(opener);
  const manage = within(screen.getByRole('dialog', { name: 'Manage account: Sam Resident' }));
  await user.selectOptions(manage.getByLabelText('Verified unit'), east.id);
  await user.click(manage.getByRole('checkbox', { name: /I verified/ }));
  await user.click(manage.getByRole('button', { name: 'Save account' }));
  await waitFor(() => expect(screen.getByRole('row', { name: /Sam Resident/ }).textContent)
    .toContain('East / A / Floor 1 / Unit 101'));
  expect(screen.getByRole('status').textContent).toMatch(/old activation link no longer works.*Reissue invitation/);
  expect(document.activeElement).toBe(opener);
  expect(apiRequest.mock.calls.filter(([url]) => url.endsWith('/invite'))).toHaveLength(2);
  page.unmount();

  const oldUnit = render(<Property api={api} unitId={west.id} />);
  await screen.findByText('No residents are linked to this unit.');
  oldUnit.unmount();
  render(<Property api={api} unitId={east.id} />);
  const linked = await screen.findByRole('table', { name: 'Linked residents' });
  expect(within(linked).getByRole('row', { name: /Sam Resident/ }).textContent).toContain('Invited');
});

test('shows only eligible actions and refreshes persisted status after an unconfirmed reissue', async () => {
  stubDialog();
  const user = userEvent.setup();
  let pending: ManagedAccount = {
    id: 'pending', name: 'Pending Resident', email: 'pending@example.com', role: 'resident',
    state: 'deactivated', unit_id: 'east', onboarding_approved: false,
    can_reenable: false, can_reissue_invitation: true,
  };
  let former: ManagedAccount = {
    ...pending, id: 'former', name: 'Former Resident', email: 'former@example.com',
    can_reenable: true, can_reissue_invitation: false,
  };
  let handoffs = 0;
  const api = makeApi(async (path, options) => {
    if (path === accountsPath) return [pending, former];
    if (path === `${propertyPath}/units`) return [makeUnit('east', 'East')];
    if (path === `${accountsPath}/pending/invite`) {
      pending = { ...pending, state: 'invited' };
      handoffs += 1;
      return { status: handoffs === 1 ? 'unconfirmed' : 'relay_accepted' };
    }
    if (path === `${accountsPath}/former` && options?.method === 'PATCH') {
      former = { ...former, state: 'active', can_reenable: false };
      return former;
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  render(<Accounts api={api} accountId={null} clearAccount={jest.fn()} />);
  const opener = await screen.findByRole('button', { name: 'Manage account: Pending Resident' });
  await user.click(opener);
  const pendingDialog = within(screen.getByRole('dialog'));
  expect(pendingDialog.queryByRole('button', { name: 'Re-enable account' })).toBeNull();
  await user.click(pendingDialog.getByRole('button', { name: 'Reissue invitation' }));
  expect((await pendingDialog.findByRole('alert')).textContent).toContain('handoff was not confirmed');
  await pendingDialog.findByText('Resident · Invited');
  await user.click(pendingDialog.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('row', { name: /Pending Resident/ }).textContent).toContain('Invited');
  expect(document.activeElement).toBe(opener);
  await user.click(opener);
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reissue invitation' }));
  await screen.findByText('Invitation handed to the email relay.');

  await user.click(screen.getByRole('button', { name: 'Manage account: Former Resident' }));
  const formerDialog = within(screen.getByRole('dialog'));
  expect(formerDialog.queryByRole('button', { name: 'Reissue invitation' })).toBeNull();
  await user.click(formerDialog.getByRole('button', { name: 'Re-enable account' }));
  await waitFor(() => expect(screen.getByRole('row', { name: /Former Resident/ }).textContent)
    .toContain('Active'));
});

test('a malformed account list provides a working retry', async () => {
  const user = userEvent.setup();
  const responses = jest.fn().mockReturnValueOnce([{ id: 'missing-fields' }]).mockReturnValue([]);
  const api = makeApi(async (path) => (path === accountsPath ? responses() : []));
  render(<Accounts api={api} accountId={null} clearAccount={jest.fn()} />);
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load accounts');
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('No accounts to display.');
});

test('retries a malformed unit detail and retains its editor opener during a refresh', async () => {
  stubDialog();
  const user = userEvent.setup();
  const unit = makeUnit('east', 'East');
  let reads = 0;
  let updated = unit;
  const api = makeApi(async (path, options) => {
    if (path === `${propertyPath}/floors`) {
      return [{ id: unit.parent_id, kind: 'floors', parent_id: 'block', name: null, number: '1' }];
    }
    if (path !== `${propertyPath}/units/${unit.id}`) return [];
    if (options?.method === 'PATCH') {
      expect(options.json).toEqual({ parent_id: unit.parent_id, number: '101', occupancy_state: 'vacant' });
      updated = { ...unit, occupancy_state: 'vacant' };
      return updated;
    }
    reads += 1;
    return reads === 1 ? unit : { ...updated, residents: [] };
  });

  render(<Property api={api} unitId={unit.id} />);
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load this property');
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  const opener = await screen.findByRole('button', { name: 'Edit Unit' });
  await user.click(opener);
  const editor = within(screen.getByRole('dialog', { name: 'Edit Unit' }));
  await user.selectOptions(editor.getByLabelText('Occupancy status'), 'vacant');
  await user.click(editor.getByRole('button', { name: 'Save unit' }));
  await screen.findByText('Vacant');
  expect(document.activeElement).toBe(opener);
});

test('a property hierarchy save can be retried without discarding the edit', async () => {
  stubDialog();
  const user = userEvent.setup();
  let name = 'East';
  let saves = 0;
  const api = makeApi(async (path, options) => {
    if (path === `${propertyPath}/buildings/east` && options?.method === 'PATCH') {
      saves += 1;
      if (saves === 1) throw new Error('Unavailable');
      expect(options.json).toEqual({ name: 'East Annex' });
      name = 'East Annex';
      return { id: 'east', kind: 'buildings', name, number: null, parent_id: null };
    }
    if (path === `${propertyPath}/buildings`) {
      return [{ id: 'east', kind: 'buildings', name, number: null, parent_id: null }];
    }
    if (path === `${propertyPath}/blocks`) {
      return [{ id: 'block', kind: 'blocks', name: 'A', number: null, parent_id: 'east' }];
    }
    return [];
  });

  render(<Property api={api} />);
  await screen.findByText('No units have been added.');
  expect(screen.getByRole('button', { name: 'Edit Block: East / A' })).not.toBeNull();
  await user.click(screen.getByRole('button', { name: 'Edit Building: East' }));
  const editor = within(screen.getByRole('dialog', { name: 'Edit Building' }));
  const nameInput = editor.getByLabelText<HTMLInputElement>('Building name');
  await user.type(nameInput, ' Annex');
  const save = editor.getByRole('button', { name: 'Save building' });
  await user.click(save);
  expect((await editor.findByRole('alert')).textContent).toContain('Could not save this location');
  expect(nameInput.value).toBe('East Annex');
  await user.click(save);
  await screen.findByRole('button', { name: 'Edit Block: East Annex / A' });
  expect(screen.getByRole('status').textContent).toBe('Building saved.');
});
