import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { requestMessage, useAdminResource } from '../admin/data';
import { ApiError } from '../api/client';
import type { Account, AdminApi } from '../auth/session';
import {
  accessDenied, activeStatuses, completionUploadPolicyPath, decodeStaff, decodeStaffDirectory,
  decodeUploadPolicy, formatTime, isUnconfirmed, matchesImageFormat, runWorkflow,
  setEvidenceVisibility, staffPath, staffProfilePath, uploadLimit,
} from '../complaints/api';
import type { ComplaintRecord, WorkflowPayload } from '../complaints/api';
import { Modal, Notice, StatusRegion } from '../ui/primitives';

const labels = {
  review: 'Review complaint', assign: 'Assign', reassign: 'Reassign', reject: 'Reject complaint',
  accept: 'Accept', decline: 'Decline', start: 'Start work', hold: 'Place on hold', resume: 'Resume work',
  'progress-note': 'Record progress', resolve: 'Resolve', 'override-due': 'Change deadline',
  confirm: 'Confirm closure', 'more-work': 'Request more work', 'admin-close': 'Close complaint',
  'note-visibility': 'Change note visibility', 'evidence-visibility': 'Change evidence visibility',
} as const;

type Command = keyof typeof labels;
type Selection = { command: Command; itemId?: string };
export type VisibilityItem = { kind: 'note' | 'evidence'; id: string };
const reasons: Command[] = ['reassign', 'reject', 'decline', 'hold', 'override-due', 'more-work', 'admin-close'];
const staffWork = ['Accepted', 'In Progress', 'On Hold'];

export function availableCommands(data: ComplaintRecord, account: Account, expired: boolean): Command[] {
  const { status } = data;
  if (data.revision === null) return [];
  if (account.role === 'admin') {
    const commands: Command[] = [];
    if (status === 'Submitted') commands.push('review');
    if (status === 'Under Review') commands.push('assign');
    if (status === 'Assigned' || staffWork.includes(status)) commands.push('reassign');
    if (status === 'Submitted' || status === 'Under Review') commands.push('reject');
    if (activeStatuses.includes(status)) commands.push('override-due');
    if (status === 'Resolved' && expired) commands.push('admin-close');
    return commands;
  }
  if (account.role === 'resident') {
    return status === 'Resolved' && data.resolutions.some(({ endedAt }) => endedAt === null)
      ? ['confirm', 'more-work'] : [];
  }
  if (account.id !== data.ownerId || data.declined) return [];
  if (status === 'Assigned') return ['accept', 'decline'];
  if (status === 'Accepted') return ['start', 'progress-note'];
  if (status === 'In Progress') return ['hold', 'progress-note', 'resolve'];
  if (status === 'On Hold') return ['resume', 'progress-note'];
  return [];
}

export function normalizeDeadline(value: string) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!parts) return null;
  const [year, month, day, hour, minute] = parts.slice(1).map(Number);
  const local = new Date(value);
  const matches = (instant: Date) => instant.getFullYear() === year && instant.getMonth() === month - 1
    && instant.getDate() === day && instant.getHours() === hour && instant.getMinutes() === minute;
  if (!matches(local)) return null;
  const timestamp = local.getTime();
  const offset = local.getTimezoneOffset();
  for (const hours of [-24, 24]) {
    const offsetChange = new Date(timestamp + hours * 3_600_000).getTimezoneOffset() - offset;
    if (offsetChange && matches(new Date(timestamp + offsetChange * 60_000))) return null;
  }
  return timestamp / 1000;
}

function Candidates({ api, data, selected, onSelect }: {
  api: AdminApi; data: ComplaintRecord; selected: string; onSelect(id: string): void;
}) {
  const { data: staff, failed, reload } = useAdminResource(api, staffPath, decodeStaffDirectory);
  const candidates = staff?.filter(({ state, available, id }) => (
    state === 'active' && available !== false && id !== data.ownerId
  ));
  return (
    <>
      <p>{data.reference} · {data.category}</p>
      {failed ? <>
        <p role="alert">Could not load eligible staff.</p>
        <button className="button" type="button" onClick={reload}>Retry staff lookup</button>
      </> : !candidates ? <StatusRegion>Loading eligible staff…</StatusRegion> : !candidates.length ? (
        <p role="status">No eligible staff are available for this complaint.</p>
      ) : (
        <fieldset>
          <legend>Eligible staff (required)</legend>
          {candidates.map((staffMember) => (
            <div key={staffMember.id}>
              <label>
                <input type="radio" name="staff" value={staffMember.id} required
                  checked={selected === staffMember.id} onChange={() => onSelect(staffMember.id)} />
                {' '}{staffMember.name} · {staffMember.activeCount} active
              </label>
              <p>Skills: {staffMember.skills.join(', ') || 'Not recorded'}<br />
                Responsibilities: {staffMember.responsibilities || 'Not recorded'}<br />
                Availability: {staffMember.available ? 'Available' : 'Not specified (eligible)'}</p>
            </div>
          ))}
        </fieldset>
      )}
    </>
  );
}

export function AdminOwner({ api, id }: { api: AdminApi; id: string }) {
  const { data, failed } = useAdminResource(api, staffProfilePath(id), decodeStaff);
  if (failed) return 'Name unavailable';
  return data?.name ?? 'Loading staff name…';
}

type WorkflowProps = {
  api: AdminApi; data: ComplaintRecord; account: Account; expired: boolean;
  onUpdated(data: ComplaintRecord): void;
  refresh(signal: AbortSignal): Promise<boolean>;
  onDenied(): void;
  onItemDenied(item: VisibilityItem): void;
};

type DialogProps = Omit<WorkflowProps, 'expired'> & {
  selection: Selection; eligible: boolean; itemLabel?: string; shared?: boolean;
  onClose(): void; onSuccess(message: string): void;
};

function WorkflowDialog({ api, data, account, selection, eligible, itemLabel, shared,
  onUpdated, refresh, onDenied, onItemDenied, onClose, onSuccess }: DialogProps) {
  const { command, itemId } = selection;
  const evidenceUploadHint = useId();
  const { data: uploadPolicy, failed: policyFailed, reload: reloadPolicy } = useAdminResource(
    api, command === 'resolve' ? completionUploadPolicyPath : null, decodeUploadPolicy,
  );
  const [staffId, setStaffId] = useState('');
  const [candidateVersion, setCandidateVersion] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [needsReview, setNeedsReview] = useState(false);
  const [reviewedRevision, setReviewedRevision] = useState<number | null>(null);
  const controller = useRef<AbortController | null>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const assigning = command === 'assign' || command === 'reassign';
  const reviewOwnerId = needsReview && account.role === 'admin' && !data.declined ? data.ownerId : null;
  const { data: reviewOwner, failed: ownerFailed, reload: reloadOwner } = useAdminResource(
    api, reviewOwnerId ? staffProfilePath(reviewOwnerId) : null, decodeStaff,
  );
  const ownerReady = command !== 'reassign' || !reviewOwnerId || Boolean(reviewOwner);
  const reviewPending = needsReview && reviewedRevision !== data.revision;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => { if (error) alert.current?.focus(); }, [error, pending]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!eligible || controller.current || data.revision === null || needsRefresh || reviewPending || !ownerReady) return;
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const payload: WorkflowPayload = { expected_revision: data.revision };
    if (assigning) {
      if (!staffId) { setError('Select an eligible staff member.'); return; }
      payload.staff_id = staffId;
    }
    if (reasons.includes(command)) {
      if (!text('reason')) { setError('Enter a reason.'); return; }
      payload.reason = text('reason');
    }
    if (command === 'override-due') {
      const due = normalizeDeadline(text('deadline'));
      if (due === null || due <= 0 || due < data.submittedAt || due === data.dueAt) {
        setError('Choose a different, unambiguous local date and time on or after submission.');
        return;
      }
      payload.due_at = due;
    }
    if (command === 'progress-note' || command === 'resolve') {
      const required = command === 'resolve' ? 'summary' : 'note';
      if (!text(required)) {
        setError(command === 'resolve' ? 'Enter a resident-visible summary.' : 'Enter a progress note.');
        return;
      }
      payload[required] = text(required);
      if (command === 'resolve' && text('note')) payload.note = text('note');
    }
    const evidence = event.currentTarget.elements.namedItem('evidence');
    const file = evidence instanceof HTMLInputElement && !evidence.disabled
      ? evidence.files?.[0]
      : undefined;
    if (form.has('share-evidence') && !file) { setError('Choose an image to share.'); return; }
    if (file) {
      if (!uploadPolicy || !file.size || !matchesImageFormat(file, uploadPolicy)) {
        setError('Choose a nonempty image in an enabled format or remove the evidence.');
        return;
      }
      if (file.size > uploadPolicy.maxBytes) {
        setError(`Choose an image no larger than ${uploadLimit(uploadPolicy.maxBytes)}.`);
        return;
      }
    }

    const request = new AbortController();
    const { signal } = request;
    controller.current = request;
    setPending(true);
    setError('');
    let saved = false;
    let sharingItem: VisibilityItem | undefined;
    try {
      if (command === 'evidence-visibility' && itemId) {
        sharingItem = { kind: 'evidence', id: itemId };
        const revision = await setEvidenceVisibility(api, data, itemId, form.has('share'), signal);
        if (signal.aborted) return;
        saved = true;
        onUpdated({ ...data, revision });
      } else {
        if (command === 'note-visibility' && itemId) {
          sharingItem = { kind: 'note', id: itemId };
          payload.note_id = itemId;
          payload.shared = form.has('share');
        }
        let updated = await runWorkflow(api, data.reference, command, payload, signal, file);
        if (signal.aborted) return;
        saved = true;
        onUpdated(updated);
        if (file && form.has('share-evidence')) {
          const added = updated.attachments.filter((attachment) => (
            attachment.purpose === 'completion_evidence'
            && !data.attachments.some(({ id }) => id === attachment.id)
          ));
          if (added.length !== 1 || updated.revision === null) throw new Error('Evidence not identified');
          sharingItem = { kind: 'evidence', id: added[0].id };
          const revision = await setEvidenceVisibility(api, updated, added[0].id, true, signal);
          if (signal.aborted) return;
          updated = { ...updated, revision };
          onUpdated(updated);
        } else if (command === 'progress-note' && form.has('share-note')) {
          const added = updated.notes.filter((note) => !data.notes.some(({ id }) => id === note.id));
          if (added.length !== 1 || updated.revision === null) throw new Error('Note not identified');
          sharingItem = { kind: 'note', id: added[0].id };
          const sharedDetail = await runWorkflow(api, data.reference, 'note-visibility', {
            expected_revision: updated.revision, note_id: added[0].id, shared: true,
          }, signal);
          if (!signal.aborted) onUpdated(sharedDetail);
        }
      }
      if (!signal.aborted) onSuccess(`${labels[command]}: saved.`);
    } catch (failure) {
      if (signal.aborted) return;
      if (accessDenied(failure)) {
        if (!sharingItem) { onDenied(); return; }
        onItemDenied(sharingItem);
        await refresh(signal);
        if (!signal.aborted) onSuccess(saved
          ? 'The work was saved, but sharing was denied for this item.'
          : 'Sharing was denied for this item. Its visibility was not changed.');
        return;
      }
      if (saved) {
        await refresh(signal);
        if (!signal.aborted) onSuccess('The work was saved, but the requested sharing was not confirmed.');
      } else if ((failure instanceof ApiError && failure.status === 409) || isUnconfirmed(failure)) {
        const refreshed = await refresh(signal);
        if (signal.aborted) return;
        if (assigning) {
          setStaffId('');
          setCandidateVersion((version) => version + 1);
        }
        setNeedsRefresh(!refreshed);
        setNeedsReview(refreshed);
        setReviewedRevision(null);
        setError(refreshed
          ? 'The complaint was refreshed. Check its current state before deciding whether to submit again.'
          : 'Could not refresh the complaint. Reopen it from the queue before trying again.');
      } else if (assigning && failure instanceof ApiError
        && failure.fields.some(({ path }) => path === 'staff_id')) {
        setStaffId('');
        setCandidateVersion((version) => version + 1);
        setError('That staff member is no longer eligible. Choose another staff member.');
      } else {
        setError(requestMessage(failure, '', 'The action could not be saved. Check your input and try again.'));
      }
    } finally {
      controller.current = null;
      if (!signal.aborted) setPending(false);
    }
  }

  return (
    <Modal open title={labels[command]} dismissDisabled={pending} onDismiss={onClose}>
      <form className="record-form" onSubmit={(event) => void submit(event)} aria-busy={pending}>
        {error && <p role="alert" ref={alert} tabIndex={-1}>{error}</p>}
        {!eligible && <p role="status">This action is no longer available for the current complaint.</p>}
        {needsReview && <fieldset disabled={pending}>
          <legend>Refreshed complaint</legend>
          <p>Status: {data.status}</p>
          {account.role === 'admin' && <p>Current owner: {reviewOwnerId
            ? (reviewOwner?.name ?? (ownerFailed ? 'Name unavailable' : 'Loading staff name…')) : 'Unassigned'}</p>}
          {ownerFailed && <button className="button" type="button" onClick={reloadOwner}>
            Retry owner lookup
          </button>}
          {eligible && <label className="check-field">
            <input type="checkbox" checked={!reviewPending} disabled={!ownerReady} onChange={(event) => {
              setReviewedRevision(event.target.checked ? data.revision : null);
            }} /> I reviewed the refreshed complaint.
          </label>}
        </fieldset>}
        <fieldset disabled={pending || !eligible || needsRefresh} className="complaint-fields">
          <legend>Action details</legend>
          {assigning && <Candidates key={candidateVersion} api={api} data={data}
            selected={staffId} onSelect={setStaffId} />}
          {command === 'override-due' && <>
            <p>Current deadline: {formatTime(data.dueAt)} ({timezone})</p>
            <label className="field">New deadline ({timezone})
              <input type="datetime-local" name="deadline" required />
            </label>
          </>}
          {reasons.includes(command) && (
            <label className="field">Reason <textarea name="reason" required maxLength={8000} /></label>
          )}
          {command === 'resolve' && <label className="field">Resident-visible summary
            <textarea name="summary" required maxLength={8000} /></label>}
          {command === 'progress-note' && <>
            <label className="field">Progress note <textarea name="note" required maxLength={8000} /></label>
            <label className="check-field">
              <input type="checkbox" name="share-note" /> Share this note with the resident
            </label>
          </>}
          {command === 'resolve' && <>
            <label className="field">Internal work note (optional) <textarea name="note" maxLength={8000} /></label>
            <label className="field">Completion evidence (optional) <input name="evidence" type="file"
              disabled={!uploadPolicy?.formats.length} aria-describedby={evidenceUploadHint}
              accept={uploadPolicy?.formats.flatMap(({ extensions, mediaType }) => [
                mediaType, ...extensions,
              ]).join(',')} /></label>
            <p id={evidenceUploadHint} role="status">{uploadPolicy?.formats.length
              ? `One ${uploadPolicy.formats.map(({ name }) => name).join(', ')} image, up to ${uploadLimit(uploadPolicy.maxBytes)}.`
              : policyFailed ? 'Could not load evidence limits. You can resolve without evidence.'
                : uploadPolicy ? 'No image formats are enabled.' : 'Loading evidence limits…'}</p>
            {policyFailed && <button className="button" type="button" onClick={reloadPolicy}>Retry evidence limits</button>}
            <label className="check-field">
              <input type="checkbox" name="share-evidence" disabled={!uploadPolicy?.formats.length} />
              {' '}Share this image with the resident
            </label>
          </>}
          {command === 'confirm' && <p>Confirm that no more work is needed and close this complaint.</p>}
          {itemId && eligible && <>
            <p>{itemLabel}</p>
            <label className="check-field">
              <input type="checkbox" name="share" /> Share this item with the resident
            </label>
            <p>{shared ? 'This note is currently shared. ' : ''}Saving unchecked makes this item private.</p>
          </>}
          <button className="button button-primary" type="submit"
            disabled={reviewPending || !ownerReady || (assigning && !staffId)}>
            {pending ? 'Saving…' : labels[command]}
          </button>
        </fieldset>
      </form>
    </Modal>
  );
}

export default function WorkflowActions(props: WorkflowProps) {
  const { data, account, expired } = props;
  const [selection, setSelection] = useState<Selection | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const outcome = useRef<HTMLParagraphElement>(null);
  const commands = availableCommands(data, account, expired);
  const currentWorker = account.role === 'staff' && data.ownerId === account.id && !data.declined;
  const notes = data.notes.filter((note) => account.role === 'admin'
    || (currentWorker && note.actorId === account.id));
  const evidence = data.attachments.filter(({ canChangeVisibility }) => canChangeVisibility === true);
  const selectedNote = selection?.command === 'note-visibility'
    ? notes.find(({ id }) => id === selection.itemId) : undefined;
  const selectedEvidence = selection?.command === 'evidence-visibility'
    ? evidence.find(({ id }) => id === selection.itemId) : undefined;
  const eligible = selection !== null && (commands.includes(selection.command)
    || Boolean(selectedNote || selectedEvidence));

  useEffect(() => {
    if (!selection && announcement && document.activeElement === document.body) outcome.current?.focus();
  }, [selection, announcement]);

  return (
    <>
      <StatusRegion>{announcement && <p tabIndex={-1} ref={outcome}>{announcement}</p>}</StatusRegion>
      {expired && <Notice tone="warning">The resident response window has expired.</Notice>}
      {(commands.length > 0 || notes.length > 0 || evidence.length > 0) && (
        <div className="top-actions" role="group" aria-label="Complaint actions">
          {commands.map((command) => <button type="button" key={command} className="button"
            onClick={() => setSelection({ command })}>{labels[command]}</button>)}
          {notes.map((note) => <button type="button" key={note.id} className="button"
            onClick={() => setSelection({ command: 'note-visibility', itemId: note.id })}>
            Change note visibility ({formatTime(note.occurredAt)})
          </button>)}
          {evidence.map((item) => <button type="button" key={item.id} className="button"
            onClick={() => setSelection({ command: 'evidence-visibility', itemId: item.id })}>
            Change visibility: {item.filename}</button>)}
        </div>
      )}
      {selection && <WorkflowDialog {...props} selection={selection} eligible={eligible}
        itemLabel={selectedNote?.text ?? selectedEvidence?.filename} shared={selectedNote?.shared}
        onClose={() => setSelection(null)} onSuccess={(message) => {
          setSelection(null);
          setAnnouncement(message);
        }} />}
    </>
  );
}
