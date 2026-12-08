import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  accountsPath, decodeAccounts, decodeUnits, propertyPath, unitLocation, useAdminResource,
} from '../admin/data';
import { ApiError } from '../api/client';
import type { Account, AdminApi } from '../auth/session';
import { Notice, Panel, StatusRegion, TextField, ValidationSummary } from '../ui/primitives';
import {
  assistedChannels, complaintListRoute, complaintsPath, decodeIntakeOptions,
  isUnconfirmed, submitComplaint,
} from './api';
import type { IntakePayload, UploadPolicy } from './api';

type ResidentChoice = { id: string; name: string; unit: string };
type Draft = Omit<IntakePayload, 'channel' | 'subject_id'> & { channel: string; subject_id: string };
type FieldName = keyof Draft | 'files';
type FieldErrors = Partial<Record<FieldName, string>>;
export type IntakeAttempt = { payload: IntakePayload; key: string; file: File | null };
const emptyDraft: Draft = {
  title: '', description: '', category_id: '', priority_id: '', location: '',
  channel: '', subject_id: '',
};
const fieldLabels: Record<FieldName, string> = {
  subject_id: 'Verified resident', channel: 'Intake channel', title: 'Title',
  description: 'Description', category_id: 'Category', priority_id: 'Priority',
  location: 'Location', files: 'Attachment',
};

function Choice({ id, name, value, choices, error, onChange }: {
  id: string;
  name: FieldName;
  value: string;
  choices: readonly { id: string; name: string }[];
  error?: string;
  onChange(value: string): void;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{fieldLabels[name]}</label>
      <select id={id} required value={value} onChange={(event) => onChange(event.target.value)}
        aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : undefined}>
        <option value="">Select {fieldLabels[name].toLowerCase()}</option>
        {choices.map((choice) => <option value={choice.id} key={choice.id}>{choice.name}</option>)}
      </select>
      {error && <p className="field-error" id={`${id}-error`}>{error}</p>}
    </div>
  );
}

function uploadLimit(maxBytes: number) {
  const mib = 1024 ** 2;
  return maxBytes % mib === 0 ? `${maxBytes / mib} MiB` : `${maxBytes.toLocaleString()} bytes`;
}

function validateDraft(
  draft: Draft, file: File | null, assisted: boolean, policy: UploadPolicy,
): FieldErrors {
  const required: (keyof Draft)[] = ['title', 'description', 'category_id', 'priority_id', 'location'];
  if (assisted) required.unshift('subject_id', 'channel');
  const errors: FieldErrors = {};
  required.forEach((name) => {
    if (!draft[name].trim()) errors[name] = `${fieldLabels[name]} is required.`;
  });
  if (file) {
    const name = file.name.trim().toLowerCase();
    const allowed = policy.formats.some(({ extensions, mediaType }) => (
      extensions.some((extension) => name.endsWith(extension))
      && (!file.type || file.type === 'application/octet-stream' || file.type === mediaType)
    ));
    if (!file.size || !allowed) {
      errors.files = 'Choose a nonempty image in an enabled format or remove the attachment.';
    } else if (file.size > policy.maxBytes) {
      errors.files = `Choose an image no larger than ${uploadLimit(policy.maxBytes)}.`;
    }
  }
  return errors;
}

function responseErrors(error: ApiError, file: File | null, assisted: boolean): FieldErrors {
  const fields: FieldErrors = {};
  if (error.status === 413 && file) {
    fields.files = 'The attachment is too large. Choose a smaller image or remove it.';
  }
  error.fields.forEach(({ path }) => {
    const name = path.split('.')[0];
    if (name === 'files' && file) {
      fields.files = `“${file.name}” was rejected. Try a smaller, valid image in an enabled format or remove it.`;
    } else if (Object.hasOwn(fieldLabels, name) && (assisted || !['channel', 'subject_id'].includes(name))) {
      const field = name as FieldName;
      fields[field] = `Check ${fieldLabels[field].toLowerCase()} and try again.`;
    }
  });
  return fields;
}

type IntakeProps = {
  api: AdminApi;
  account: Account;
  attempt: IntakeAttempt | null;
  onAttemptChange(attempt: IntakeAttempt | null): void;
  onSubmitted(reference: string): void;
};

function IntakeForm({ api, account, attempt, onAttemptChange, onSubmitted,
  residents = [], occupancyError, reloadOccupancy }:
  IntakeProps & { residents?: ResidentChoice[]; occupancyError?: boolean; reloadOccupancy?(): void }) {
  const [editableDraft, setDraft] = useState(emptyDraft);
  const [editableFile, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ fields: FieldErrors; message?: string; count: number }>();
  const failureCount = useRef(0);

  const request = useRef<AbortController | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  const prefix = useId();
  const options = useAdminResource(api, `${complaintsPath}/intake-options`, decodeIntakeOptions);
  const policy = options.data?.uploadPolicy;
  const formats = policy?.formats ?? [];
  const draft = attempt
    ? { ...attempt.payload, subject_id: attempt.payload.subject_id ?? '' } : editableDraft;
  const file = attempt ? attempt.file : editableFile;
  const unconfirmed = Boolean(attempt) && !busy;
  const assisted = account.role === 'admin';
  const selectedResident = residents.find(({ id }) => id === draft.subject_id);
  const linkedUnit = assisted ? selectedResident?.unit : account.unit_id;
  const available = Boolean(options.data?.categories.length && options.data.priorities.length);
  const canSubmit = !occupancyError && !options.failed && available
    && (assisted ? residents.length > 0 : Boolean(linkedUnit));
  const errors = failure?.fields ?? {};
  const fieldId = (name: FieldName) => `${prefix}-${name}`;

  useEffect(() => () => request.current?.abort(), []);

  function change(name: keyof Draft, value: string) {
    setDraft((previous) => ({ ...previous, [name]: value }));
  }

  function report(fields: FieldErrors, message?: string) {
    failureCount.current += 1;
    setFailure({ fields, message, count: failureCount.current });
  }

  function updateFile(value: File | null) {
    setFile(value);
    setFailure((previous) => previous && { ...previous, fields: { ...previous.fields, files: undefined } });
  }

  function discardAttempt() {
    setDraft(emptyDraft);
    setFile(null);
    setFailure(undefined);
    if (upload.current) upload.current.value = '';
    onAttemptChange(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    let current = attempt;
    if (!current) {
      if (!canSubmit || !policy) return;
      const invalid = validateDraft(draft, file, assisted, policy);
      if (assisted && draft.subject_id && !selectedResident) {
        invalid.subject_id = 'Select a currently verified resident.';
      }
      if (draft.category_id && !options.data?.categories.some(({ id }) => id === draft.category_id)) {
        invalid.category_id = 'Select a currently active category.';
      }
      if (draft.priority_id && !options.data?.priorities.some(({ id }) => id === draft.priority_id)) {
        invalid.priority_id = 'Select a currently active priority.';
      }
      if (Object.keys(invalid).length) {
        report(invalid);
        return;
      }
      const { channel, subject_id: subject, ...details } = draft;
      const payload: IntakePayload = {
        ...details, title: details.title.trim(), location: details.location.trim(),
        description: details.description.trim(), channel: channel === 'In person' ? channel : 'Phone',
      };
      if (assisted) payload.subject_id = subject;
      else payload.channel = 'Portal';
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const key = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
      current = { payload, key, file };
    }
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    onAttemptChange(current);
    try {
      const complaint = await submitComplaint(api, current.payload, current.key, current.file,
        controller.signal);
      if (!controller.signal.aborted) {
        onAttemptChange(null);
        onSubmitted(complaint.reference);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (attempt || isUnconfirmed(error) || (error instanceof ApiError && error.status === 409)) {
        report({}, 'Submission could not be confirmed. Retry this same submission or check your complaints.');
      } else {
        onAttemptChange(null);
        const invalid = error instanceof ApiError ? responseErrors(error, current.file, assisted) : {};
        report(invalid, Object.keys(invalid).length ? undefined
          : 'The complaint was not accepted. Review the information and try again.');
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      request.current = null;
    }
  }

  const issueLinks = (Object.keys(errors) as FieldName[]).flatMap((name) => {
    const message = errors[name];
    return message ? [{ fieldId: fieldId(name), message }] : [];
  });
  if (failure?.message) issueLinks.push({ fieldId: `${prefix}-submit`, message: failure.message });
  const locked = busy || unconfirmed;

  return (
    <>
      <Notice tone="warning">
        <p><strong>Immediate danger?</strong> Do not use this form to request emergency help.</p>
        {options.data?.guidance && <p className="complaint-text">{options.data.guidance}</p>}
        <p>{options.data?.notice ?? 'Complaint intake does not request emergency response.'}</p>
        <p>Use this form for a maintenance follow-up only.</p>
      </Notice>
      <Panel title="Complaint information">
        {options.failed ? (
          <div role="alert">
            <p>Could not load categories and priorities.</p>
            <button type="button" className="button" onClick={options.reload}>Retry choices</button>
          </div>
        ) : !options.data ? <StatusRegion>Loading categories and priorities…</StatusRegion> : !available && (
          <div role="status">
            <p>No active category or priority is available. Contact property management for assistance.</p>
            <button type="button" className="button" onClick={options.reload}>Refresh choices</button>
          </div>
        )}
        {occupancyError ? (
          <div role="alert">
            <p>Could not load verified residents.</p>
            <button type="button" className="button" onClick={reloadOccupancy}>Retry residents</button>
          </div>
        ) : assisted && residents.length === 0 && <p>No verified residents are available.</p>}
        {!assisted && !linkedUnit && <p>No verified unit is linked to your account.</p>}
        {unconfirmed && (
          <Notice tone="warning">
            <p>This submission is awaiting confirmation. Checking complaints keeps this attempt.</p>
            <p>Discarding it does not cancel a complaint that may already have been received.</p>
          </Notice>
        )}
        <ValidationSummary failedResult={!busy && failure
          ? { attemptId: failure.count, errors: issueLinks } : undefined} />
        <form className="record-form" noValidate onSubmit={(event) => void submit(event)}>
          <fieldset className="complaint-fields" disabled={locked}>
            <legend className="eyebrow">All fields are required unless marked optional</legend>
            {assisted && (
              <Choice id={fieldId('subject_id')} name="subject_id" value={draft.subject_id}
                choices={residents} error={errors.subject_id}
                onChange={(value) => change('subject_id', value)} />
            )}
            <TextField label="Verified unit" value={linkedUnit ?? ''} readOnly
              placeholder={assisted ? 'Select a verified resident' : undefined} />
            {assisted && (
              <Choice id={fieldId('channel')} name="channel" value={draft.channel}
                choices={assistedChannels.map((name) => ({ name, id: name }))} error={errors.channel}
                onChange={(value) => change('channel', value)} />
            )}
            <TextField id={fieldId('title')} label="Title" value={draft.title} required maxLength={150}
              error={errors.title} onChange={(event) => change('title', event.target.value)} />
            <div className="field">
              <label htmlFor={fieldId('description')}>Description</label>
              <textarea id={fieldId('description')} value={draft.description} required maxLength={8000}
                rows={5} onChange={(event) => change('description', event.target.value)}
                aria-invalid={errors.description ? true : undefined}
                aria-describedby={errors.description ? `${fieldId('description')}-error` : undefined} />
              {errors.description && <p className="field-error" id={`${fieldId('description')}-error`}>
                {errors.description}
              </p>}
            </div>
            <Choice id={fieldId('category_id')} name="category_id" value={draft.category_id}
              choices={options.data?.categories ?? []} error={errors.category_id}
              onChange={(value) => change('category_id', value)} />
            <Choice id={fieldId('priority_id')} name="priority_id" value={draft.priority_id}
              choices={options.data?.priorities ?? []} error={errors.priority_id}
              onChange={(value) => change('priority_id', value)} />
            {(errors.category_id || errors.priority_id) && (
              <button type="button" className="button" onClick={options.reload}>Refresh choices</button>
            )}
            <TextField id={fieldId('location')} label="Location" value={draft.location} required
              maxLength={150} error={errors.location}
              onChange={(event) => change('location', event.target.value)} />
            <TextField id={fieldId('files')} ref={upload} label="Attachment (optional)" type="file"
              accept={formats.flatMap(({ extensions }) => extensions).join(',') || undefined}
              disabled={!formats.length} error={errors.files}
              hint={policy && formats.length
                ? `One ${formats.map(({ name }) => name).join(', ')} image, up to ${uploadLimit(policy.maxBytes)}.`
                : policy ? 'Attachments are not enabled.' : 'Upload rules are not yet available.'}
              onChange={(event) => updateFile(event.target.files?.[0] ?? null)} />
            {file && attempt && <p>Selected attachment: {file.name}</p>}
            {file && (
              <button type="button" className="button" onClick={() => {
                if (upload.current) {
                  upload.current.value = '';
                  upload.current.focus();
                }
                updateFile(null);
              }}>Remove attachment</button>
            )}
          </fieldset>
          <div className="top-actions">
            <button id={`${prefix}-submit`} className="button button-primary" type="submit"
              disabled={busy || (!canSubmit && !unconfirmed)}>
              {unconfirmed ? 'Retry submission' : 'Submit complaint'}
            </button>
            {!busy && <a href={complaintListRoute}>{unconfirmed ? 'Check complaints' : 'Cancel'}</a>}
            {unconfirmed && <button className="button" type="button" onClick={discardAttempt}>
              Discard saved attempt
            </button>}
          </div>
          <StatusRegion>{busy ? 'Submitting complaint…' : null}</StatusRegion>
        </form>
      </Panel>
    </>
  );
}

function AssistedIntake(props: IntakeProps) {
  const { api } = props;
  const accounts = useAdminResource(api, accountsPath, decodeAccounts);
  const units = useAdminResource(api, `${propertyPath}/units`, decodeUnits);
  if (!props.attempt && (!accounts.data || !units.data) && !accounts.failed && !units.failed) {
    return <><StatusRegion>Loading verified residents…</StatusRegion><a href={complaintListRoute}>Cancel</a></>;
  }
  const residents = (accounts.data ?? []).flatMap((account) => {
    if (account.role !== 'resident' || account.state === 'deactivated' || !account.unit_id) return [];
    const unit = units.data?.find(({ id }) => id === account.unit_id);
    return [{ id: account.id, name: `${account.name} (${account.email})`,
      unit: unit ? unitLocation(unit) : account.unit_id }];
  });
  return <IntakeForm {...props} residents={residents} occupancyError={accounts.failed || units.failed}
    reloadOccupancy={() => { accounts.reload(); units.reload(); }} />;
}

export default function Intake(props: IntakeProps) {
  return props.account.role === 'admin' ? <AssistedIntake {...props} /> : <IntakeForm {...props} />;
}
