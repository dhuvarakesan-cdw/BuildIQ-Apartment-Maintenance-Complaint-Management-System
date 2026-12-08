import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError } from '../api/client';
import type { AdminApi } from '../auth/session';
import {
  decodeDirectory, decodeOption, directoryPath, isUnconfirmed, maxTargetSeconds,
} from '../complaints/api';
import type { Directory, MaintenanceOption } from '../complaints/api';
import { Badge, Modal, Panel, StatusRegion, TableRegion, TextField, ValidationSummary } from '../ui/primitives';
import { useAdminResource } from './data';

const labels = { categories: 'category', priorities: 'priority' };
const secondsPerHour = 3600;
type Errors = { name?: string; target?: string; form?: string };

function OptionEditor({ api, directory, option, onClose, onSaved }: {
  api: AdminApi;
  directory: Directory;
  option: MaintenanceOption | null;
  onClose(): void;
  onSaved(option: MaintenanceOption): void;
}) {
  const [name, setName] = useState(option?.name ?? '');
  const [hours, setHours] = useState(option?.targetSeconds == null ? ''
    : String(option.targetSeconds / secondsPerHour));
  const [active, setActive] = useState(option?.active ?? true);
  const [failure, setFailure] = useState<{ errors: Errors; count: number }>();
  const [busy, setBusy] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const prefix = useId();
  const priority = directory === 'priorities';
  const errors = failure?.errors ?? {};
  useEffect(() => () => request.current?.abort(), []);

  function report(next: Errors) {
    setFailure((previous) => ({ errors: next, count: (previous?.count ?? 0) + 1 }));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || unconfirmed) return;
    const invalid: Errors = {};
    const target = Math.round(Number(hours) * secondsPerHour);
    if (!name.trim()) invalid.name = 'Name is required.';
    if (priority && (!Number.isFinite(target) || target <= 0 || target > maxTargetSeconds)) {
      invalid.target = 'Enter a positive target in hours within the supported range.';
    }
    if (Object.keys(invalid).length) {
      report(invalid);
      return;
    }
    const path = directoryPath(directory);
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      const saved = await api.json(option ? `${path}/${encodeURIComponent(option.id)}` : path,
        decodeOption, {
          method: option ? 'PATCH' : 'POST', signal: controller.signal,
          json: priority ? { name: name.trim(), active, target_seconds: target }
            : { name: name.trim(), active },
        });
      if (!controller.signal.aborted) onSaved(saved);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (isUnconfirmed(error)) {
        setUnconfirmed(true);
        report({ form: 'The save could not be confirmed. Close this dialog to refresh the directory before trying again.' });
      } else if (error instanceof ApiError && error.status === 409) {
        report({ name: 'This name is already used. Choose a different name.' });
      } else {
        report({ form: 'Could not save the option. Review the values and try again.' });
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <Modal open title={`${option ? 'Edit' : 'Add'} ${labels[directory]}`} onDismiss={() => {
      if (!request.current) onClose();
    }}>
      <ValidationSummary failedResult={failure && {
        attemptId: failure.count,
        errors: Object.entries(errors).map(([field, message]) => ({
          fieldId: `${prefix}-${field}`, message,
        })),
      }} />
      <form className="record-form" id={`${prefix}-form`} tabIndex={-1} noValidate
        onSubmit={(event) => void save(event)}>
        <TextField id={`${prefix}-name`} label="Name" value={name} required maxLength={150}
          error={errors.name} disabled={busy || unconfirmed} onChange={(event) => setName(event.target.value)} />
        {priority && <TextField id={`${prefix}-target`} label="Target hours" value={hours}
          type="number" step="any" required error={errors.target} disabled={busy || unconfirmed}
          hint="Enter hours. Decimals are rounded to the nearest second."
          onChange={(event) => setHours(event.target.value)} />}
        <label className="check-field">
          <input type="checkbox" checked={active} disabled={busy || unconfirmed}
            onChange={(event) => setActive(event.target.checked)} /> Active in intake
        </label>
        <button className="button button-primary" type="submit" disabled={busy || unconfirmed}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </form>
    </Modal>
  );
}

function DirectoryPanel({ api, directory }: { api: AdminApi; directory: Directory }) {
  const { data, failed, reload } = useAdminResource(api, directoryPath(directory), decodeDirectory);
  const [editor, setEditor] = useState<{ option: MaintenanceOption | null }>();
  const [notice, setNotice] = useState('');
  const title = directory === 'categories' ? 'Categories' : 'Priorities';
  const priority = directory === 'priorities';
  const formatHours = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });

  return (
    <Panel title={title}>
      <div><button className="button button-primary" type="button"
        onClick={() => { setNotice(''); setEditor({ option: null }); }}>Add {labels[directory]}</button></div>
      <StatusRegion>{notice}</StatusRegion>
      {failed ? (
        <div role="alert">
          <p>Could not load {directory}.</p>
          <button type="button" className="button" onClick={reload}>Retry</button>
        </div>
      ) : !data ? <StatusRegion>Loading {directory}…</StatusRegion> : !data.length ? (
        <p>No {directory} have been configured.</p>
      ) : (
        <TableRegion label={title}>
          <thead><tr>
            <th scope="col">Name</th>{priority && <th scope="col">Target hours</th>}
            <th scope="col">Intake availability</th><th scope="col">Actions</th>
          </tr></thead>
          <tbody>{data.map((option) => (
            <tr key={option.id}>
              <th scope="row">{option.name}</th>
              {priority && <td>{option.targetSeconds === null ? '—'
                : formatHours.format(option.targetSeconds / secondsPerHour)}</td>}
              <td><Badge>{option.active ? 'Active' : 'Inactive'}</Badge></td>
              <td><button type="button" className="button" aria-label={`Edit ${option.name}`}
                onClick={() => { setNotice(''); setEditor({ option }); }}>Edit</button></td>
            </tr>
          ))}</tbody>
        </TableRegion>
      )}
      {editor && <OptionEditor api={api} directory={directory} option={editor.option}
        onClose={() => { setEditor(undefined); reload(); }} onSaved={(option) => {
          setEditor(undefined);
          setNotice(`${option.name} saved. New complaints use the current configuration.`);
          reload();
        }} />}
    </Panel>
  );
}

export default function MaintenanceConfig({ api }: { api: AdminApi }) {
  return <><DirectoryPanel api={api} directory="categories" />
    <DirectoryPanel api={api} directory="priorities" /></>;
}
