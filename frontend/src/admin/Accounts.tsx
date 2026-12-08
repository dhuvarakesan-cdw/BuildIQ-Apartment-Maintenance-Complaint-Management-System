import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { accountStates, roleLabels } from '../auth/session';
import type { AdminApi } from '../auth/session';
import { Badge, Modal, Notice, Panel, StatusRegion, TableRegion, TextField } from '../ui/primitives';
import {
  accountsPath, decodeAccounts, decodeInvitation, decodeManagedAccount, decodeUnits,
  propertyPath, requestMessage, unitLocation, useAdminResource,
} from './data';
import type { ManagedAccount, Unit } from './data';

type InviteRole = 'resident' | 'staff';
interface AccountChange {
  name?: string;
  email?: string;
  unit_id?: string | null;
  state?: 'active' | 'deactivated';
}

type Feedback = { text: string; tone: 'success' | 'warning' };
const relayFailure = 'The account was saved, but the invitation handoff was not confirmed.';
const relayAccepted = 'Invitation handed to the email relay.';

function sendInvitation(api: AdminApi, id: string) {
  return api.json(`${accountsPath}/${encodeURIComponent(id)}/invite`, decodeInvitation,
    { method: 'POST' });
}

function UnitSelect({ units, value, onChange, required }: {
  units: Unit[]; value: string; onChange(value: string): void; required: boolean;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>Verified unit</label>
      <select id={id} name="unit" value={value} required={required}
        onChange={(event) => onChange(event.target.value)}>
        <option value="">{required ? 'Choose an occupied unit' : 'No linked unit'}</option>
        {units.filter(({ occupancy_state: state }) => state === 'occupied').map((unit) => (
          <option value={unit.id} key={unit.id}>{unitLocation(unit)}</option>
        ))}
      </select>
    </div>
  );
}

function InviteDialog({ api, role, units, onDismiss, onSaved }: {
  api: AdminApi; role: InviteRole; units: Unit[]; onDismiss(): void; onSaved(feedback: Feedback): void;
}) {
  const [unitId, setUnitId] = useState('');
  const [created, setCreated] = useState<ManagedAccount | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const resident = role === 'resident';
  const noEligibleUnits = !units.some(({ occupancy_state: state }) => state === 'occupied');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) {
      return;
    }
    const form = new FormData(event.currentTarget);
    if (!created && (form.get('confirmed') !== 'on' || (resident && !unitId))) {
      setError('Select a unit if inviting a resident, and confirm verification or approval.');
      return;
    }
    setBusy(true);
    setError('');
    let account = created;
    try {
      if (!account) {
        account = await api.json(accountsPath, decodeManagedAccount, {
          method: 'POST',
          json: {
            name: String(form.get('name') ?? '').trim(), email: String(form.get('email') ?? '').trim(),
            role, unit_id: resident ? unitId : null, onboarding_approved: !resident,
          },
        });
        setCreated(account);
      }
      await sendInvitation(api, account.id);
      onSaved({ text: `Account saved. ${relayAccepted}`, tone: 'success' });
    } catch (failure) {
      setError(account ? `${relayFailure} Retry to issue a new link, not a new account.`
        : requestMessage(failure,
          'That email may already be in use, or the selected unit is no longer eligible.',
          'Could not create the account. Check the details and retry.'));
    } finally {
      setBusy(false);
    }
  }

  function dismiss() {
    if (!busy) {
      if (created) {
        onSaved({ text: `${relayFailure} Reissue it from Manage account.`, tone: 'warning' });
      } else {
        onDismiss();
      }
    }
  }

  return (
    <Modal open title={resident ? 'Invite resident' : 'Invite staff account'} onDismiss={dismiss}>
      <form className="record-form" onSubmit={submit} aria-busy={busy}>
        {created ? <p>{created.name} is already saved. Reissuing replaces any previous link.</p> : (
          <>
            <TextField label="Name" name="name" required maxLength={150} autoComplete="off" />
            <TextField label="Email" name="email" type="email" required autoComplete="off" />
            {resident && (
              <>
                <UnitSelect units={units} value={unitId} required onChange={setUnitId} />
                {noEligibleUnits && <p>Set a unit to Occupied in Property &amp; occupancy first.</p>}
              </>
            )}
            <label className="check-field">
              <input name="confirmed" type="checkbox" required key={unitId} />
              {resident ? 'I verified this resident’s occupancy in the selected unit.'
                : 'I confirm this staff account has approved onboarding.'}
            </label>
          </>
        )}
        {error && <p className="field-error" role="alert">{error}</p>}
        <button className="button button-primary" type="submit"
          disabled={busy || (!created && resident && noEligibleUnits)}>
          {created ? 'Retry invitation' : 'Send invitation'}
        </button>
      </form>
    </Modal>
  );
}

function ManageDialog({ api, account, units, onDismiss, onSaved, onRefresh }: {
  api: AdminApi; account: ManagedAccount; units: Unit[]; onDismiss(): void;
  onSaved(feedback: Feedback): void; onRefresh(): void;
}) {
  const [unitId, setUnitId] = useState(account.unit_id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const resident = account.role === 'resident';
  const unitChanged = unitId !== (account.unit_id ?? '');
  const { can_reenable: canReenable, can_reissue_invitation: canReissue } = account;

  async function update(changes: AccountChange, message = 'Account saved.') {
    if (busy) {
      return;
    }
    setError('');
    if (!Object.keys(changes).length) {
      setError('Make a change before saving.');
      return;
    }
    setBusy(true);
    try {
      const updated = await api.json(`${accountsPath}/${encodeURIComponent(account.id)}`,
        decodeManagedAccount, {
        method: 'PATCH', json: { ...changes },
      });
      const linkInvalidated = changes.email !== undefined
        || (account.state === 'invited' && changes.unit_id !== undefined);
      const nextStep = updated.can_reissue_invitation
        ? 'Use Reissue invitation in Manage account to send a new link.'
        : 'Verify occupancy before reissuing an invitation.';
      onSaved(linkInvalidated ? {
        text: `${message} The old activation link no longer works. ${nextStep}`, tone: 'warning',
      } : { text: message, tone: 'success' });
    } catch (failure) {
      setError(requestMessage(failure,
        'The change is not allowed, the email is in use, or the unit is no longer eligible.',
        'Could not save this account. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const email = String(form.get('email') ?? '').trim();
    if (unitChanged && unitId && form.get('verified') !== 'on') {
      setError('Confirm that you verified occupancy in the new unit.');
      return;
    }
    const changes: AccountChange = {};
    if (name !== account.name) changes.name = name;
    if (email.toLowerCase() !== account.email.toLowerCase()) changes.email = email;
    if (unitChanged) changes.unit_id = unitId || null;
    void update(changes);
  }

  async function reissue() {
    if (busy) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      await sendInvitation(api, account.id);
      onSaved({ text: relayAccepted, tone: 'success' });
    } catch (failure) {
      onRefresh();
      const detail = requestMessage(failure, 'This account is not eligible for a new invitation.',
        'Check the account status and retry with Reissue invitation if available.');
      setError(`Invitation handoff was not confirmed. ${detail}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Manage account: ${account.name}`} onDismiss={() => { if (!busy) onDismiss(); }}>
      <p>{roleLabels[account.role]} · {accountStates[account.state]}</p>
      <form className="record-form" onSubmit={save} aria-busy={busy}>
        <TextField label="Name" name="name" defaultValue={account.name} required maxLength={150} />
        <TextField label="Email" name="email" type="email" defaultValue={account.email} required
          hint="Changing the email requires a new invitation." />
        {resident && (
          <>
            <UnitSelect units={units} value={unitId} onChange={setUnitId} required={false} />
            {unitChanged && unitId && (
              <label className="check-field">
                <input key={unitId} name="verified" type="checkbox" required />
                I verified occupancy in the newly selected unit.
              </label>
            )}
            <p>Choose No linked unit to end verified occupancy. Changes invalidate prior access.</p>
          </>
        )}
        <button className="button button-primary" type="submit" disabled={busy}>Save account</button>
      </form>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="top-actions">
        {account.state !== 'deactivated' && (
          <button className="button" type="button" disabled={busy}
            onClick={() => void update({ state: 'deactivated' }, 'Account deactivated.')}>
            Deactivate account
          </button>
        )}
        {canReenable && (
          <button className="button" type="button" disabled={busy}
            onClick={() => void update({ state: 'active' }, 'Account re-enabled.')}>
            Re-enable account
          </button>
        )}
        {canReissue && (
          <button className="button" type="button" disabled={busy} onClick={() => void reissue()}>
            Reissue invitation
          </button>
        )}
      </div>
      {canReissue && (
        <p>Reissuing replaces the previous link for an account that has not activated.</p>
      )}
    </Modal>
  );
}

export default function Accounts({ api, accountId, clearAccount }: {
  api: AdminApi; accountId: string | null; clearAccount(): void;
}) {
  const accounts = useAdminResource(api, accountsPath, decodeAccounts);
  const units = useAdminResource(api, `${propertyPath}/units`, decodeUnits);
  const [selected, setSelected] = useState<string | null>(null);
  const [invite, setInvite] = useState<InviteRole | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const selectedId = selected ?? accountId;
  const managed = accounts.data?.find(({ id }) => id === selectedId);

  function close() {
    setSelected(null);
    setInvite(null);
    if (accountId) clearAccount();
  }

  function saved(next: Feedback) {
    close();
    setFeedback(next);
    accounts.reload();
  }

  return (
    <Panel title="Account directory">
      {feedback && <StatusRegion><Notice tone={feedback.tone}>{feedback.text}</Notice></StatusRegion>}
      {(accounts.failed || units.failed) && (
        <Notice tone="danger">
          <p role="alert">Could not load accounts and verified units.</p>
          <button className="button" type="button" onClick={() => {
            accounts.reload();
            units.reload();
          }}>Retry</button>
        </Notice>
      )}
      {!accounts.failed && !units.failed && (!accounts.data || !units.data) && (
        <StatusRegion>Loading accounts and units…</StatusRegion>
      )}
      {accounts.data && units.data && (
        <>
          <div className="top-actions">
            <button className="button button-primary" type="button"
              onClick={() => setInvite('resident')}>Invite resident</button>
            <button className="button" type="button"
              onClick={() => setInvite('staff')}>Invite staff account</button>
          </div>
          {accounts.data.length ? (
            <TableRegion label="Accounts">
              <thead><tr>
                <th scope="col">Name</th><th scope="col">Role</th><th scope="col">Linked unit</th>
                <th scope="col">Status</th><th scope="col">Actions</th>
              </tr></thead>
              <tbody>{accounts.data.map((account) => {
                const unit = units.data?.find(({ id }) => id === account.unit_id);
                return (
                  <tr key={account.id}>
                    <th scope="row">{account.name}</th><td>{roleLabels[account.role]}</td>
                    <td>{unit ? unitLocation(unit) : 'No linked unit'}</td>
                    <td><Badge>{accountStates[account.state]}</Badge></td>
                    <td><button className="button" type="button"
                      onClick={() => setSelected(account.id)}
                      aria-label={`Manage account: ${account.name}`}>
                      Manage account
                    </button></td>
                  </tr>
                );
              })}</tbody>
            </TableRegion>
          ) : <p>No accounts to display.</p>}
          {invite && <InviteDialog api={api} role={invite} units={units.data}
            onDismiss={close} onSaved={saved} />}
          {!invite && managed && <ManageDialog key={managed.id} api={api} account={managed}
            units={units.data} onDismiss={close} onSaved={saved} onRefresh={accounts.reload} />}
          {selectedId && !managed && <p role="alert">This account could not be found.</p>}
        </>
      )}
    </Panel>
  );
}
