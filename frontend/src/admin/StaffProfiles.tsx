import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AdminApi } from '../auth/session';
import {
  accessDenied, complaintRoute, decodeComplaints, decodeStaff, decodeStaffDirectory, queuePath,
  staffPath, staffProfilePath, staffProfileRoute, staffRoute,
} from '../complaints/api';
import type { StaffProfile } from '../complaints/api';
import AssignmentHistory from '../maintenance/AssignmentHistory';
import { Modal, Panel, StatusRegion, TableRegion } from '../ui/primitives';
import { requestMessage, useAdminResource } from './data';

function availability({ available }: StaffProfile) {
  if (available === null) return 'Not specified';
  return available ? 'Available' : 'Unavailable';
}

function EditProfile({ api, profile, onClose, onSaved, onDenied }: {
  api: AdminApi; profile: StaffProfile; onClose(): void;
  onSaved(profile: StaffProfile): void; onDenied(): void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => { if (error) alert.current?.focus(); }, [error, pending]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const skills = text('skills').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (skills.length > 40 || skills.some((skill) => skill.length > 150)) {
      setError('Enter up to 40 skills. Each skill must be 150 characters or fewer.');
      return;
    }
    const selected = text('available');
    const available = selected === '' ? null : selected === 'yes';
    const contact = text('contact') || null;
    const responsibilities = text('responsibilities') || null;
    const changes = {
      ...(profile.contact !== contact && { contact }),
      ...(profile.responsibilities !== responsibilities && { responsibilities }),
      ...(profile.available !== available && { available }),
      ...(profile.skills.join('\n') !== skills.join('\n') && { skills }),
    };
    if (!Object.keys(changes).length) {
      setError('No profile changes to save.');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setPending(true);
    setError('');
    try {
      const updated = await api.json(staffPath, decodeStaff, { method: 'PATCH', signal, json: {
        staff_id: profile.id, ...changes,
      } });
      if (!signal.aborted) onSaved(updated);
    } catch (failure) {
      if (signal.aborted) return;
      if (accessDenied(failure)) onDenied();
      else setError(requestMessage(failure, 'Reload the profile before updating it again.',
        'Could not confirm the profile update. Check the profile before trying again.'));
    } finally {
      request.current = null;
      if (!signal.aborted) setPending(false);
    }
  }

  return (
    <Modal open title={`Edit ${profile.name}'s profile`} dismissDisabled={pending} onDismiss={onClose}>
      <form className="record-form" onSubmit={(event) => void submit(event)} aria-busy={pending}>
        {error && <p ref={alert} tabIndex={-1} role="alert">{error}</p>}
        <fieldset className="complaint-fields" disabled={pending}>
          <legend>Staff profile details</legend>
          <label className="field">Skills (one per line)
            <textarea name="skills" defaultValue={profile.skills.join('\n')} />
          </label>
          <label className="field">Contact
            <input name="contact" maxLength={2000} defaultValue={profile.contact ?? ''} />
          </label>
          <label className="field">Responsibilities
            <textarea name="responsibilities" maxLength={2000} defaultValue={profile.responsibilities ?? ''} />
          </label>
          <label className="field">Availability
            <select name="available" defaultValue={profile.available === null ? '' : profile.available ? 'yes' : 'no'}>
              <option value="">Not specified</option><option value="yes">Available</option>
              <option value="no">Unavailable</option>
            </select>
          </label>
          <button className="button button-primary" type="submit">{pending ? 'Saving…' : 'Save profile'}</button>
        </fieldset>
      </form>
    </Modal>
  );
}

function StaffWorkload({ api, id }: { api: AdminApi; id: string }) {
  const { data, failed, reload } = useAdminResource(api, queuePath('active'), decodeComplaints);
  const work = data?.filter((entry) => entry.ownerId === id && !entry.declined);
  return (
    <Panel title="Current workload">
      {failed ? <>
        <p role="alert">Could not load current workload.</p>
        <button className="button" type="button" onClick={reload}>Retry workload</button>
      </> : !work ? <StatusRegion>Loading workload…</StatusRegion> : !work.length ? (
        <p>No active assignments.</p>
      ) : <ul className="record-list">{work.map((entry) => (
        <li key={entry.reference}><a href={complaintRoute(entry.reference)}>{entry.reference} · {entry.title}</a>
          {' — '}{entry.status}</li>
      ))}</ul>}
    </Panel>
  );
}

function Profile({ api, id }: { api: AdminApi; id: string }) {
  const path = staffProfilePath(id);
  const { data, failed, reload } = useAdminResource(api, path, decodeStaff);
  const [saved, setSaved] = useState<StaffProfile | null>(null);
  const [editing, setEditing] = useState(false);
  const [denied, setDenied] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const profile = saved ?? data;
  return (
    <>
      <div><a href={staffRoute}>Back to staff profiles</a></div>
      {failed || denied ? <Panel title="Staff profile unavailable">
        <p role="alert">Could not open this profile. It may not be available to your account.</p>
        {!denied && <button className="button" type="button" onClick={reload}>Retry</button>}
      </Panel> : !profile ? <StatusRegion>Loading staff profile…</StatusRegion> : <>
        <StatusRegion>{announcement}</StatusRegion>
        <Panel title={profile.name}>
          <dl className="complaint-meta">
            <div><dt>Account state</dt><dd>{profile.state}</dd></div>
            <div><dt>Availability</dt><dd>{availability(profile)}</dd></div>
            <div><dt>Skills</dt><dd>{profile.skills.join(', ') || 'Not recorded'}</dd></div>
            <div><dt>Contact</dt><dd>{profile.contact || 'Not recorded'}</dd></div>
            <div><dt>Responsibilities</dt><dd>{profile.responsibilities || 'Not recorded'}</dd></div>
            <div><dt>Active assignments</dt><dd>{profile.activeCount}</dd></div>
          </dl>
          <button className="button" type="button" onClick={() => setEditing(true)}>Edit profile</button>
          {editing && <EditProfile api={api} profile={profile} onClose={() => setEditing(false)}
            onSaved={(updated) => {
              setSaved(updated);
              setEditing(false);
              setAnnouncement('Staff profile saved.');
            }} onDenied={() => {
              setSaved(null);
              setEditing(false);
              setDenied(true);
            }} />}
        </Panel>
        <StaffWorkload api={api} id={id} />
        <AssignmentHistory api={api} path={`${path}/history`} profile />
      </>}
    </>
  );
}

function Directory({ api }: { api: AdminApi }) {
  const { data, failed, reload } = useAdminResource(api, staffPath, decodeStaffDirectory);
  return (
    <Panel title="Staff directory">
      {failed ? <>
        <p role="alert">Could not load staff profiles.</p>
        <button className="button" type="button" onClick={reload}>Retry</button>
      </> : !data ? <StatusRegion>Loading staff profiles…</StatusRegion> : !data.length ? (
        <p>No staff profiles are available.</p>
      ) : <TableRegion label="Staff directory">
        <thead><tr>
          <th scope="col">Name</th><th scope="col">Skills</th><th scope="col">Availability</th>
          <th scope="col">Active assignments</th>
        </tr></thead>
        <tbody>{data.map((profile) => <tr key={profile.id}>
          <th scope="row"><a href={staffProfileRoute(profile.id)}>{profile.name}</a></th>
          <td>{profile.skills.join(', ') || 'Not recorded'}</td>
          <td>{availability(profile)}{profile.state !== 'active' && ` (account ${profile.state})`}</td>
          <td>{profile.activeCount}</td>
        </tr>)}</tbody>
      </TableRegion>}
    </Panel>
  );
}

export default function StaffProfiles({ api, id }: { api: AdminApi; id?: string }) {
  return id ? <Profile key={id} api={api} id={id} /> : <Directory api={api} />;
}
