import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { Account } from '../auth/session';
import WorkflowActions, { AdminOwner } from '../maintenance/WorkflowActions';
import type { VisibilityItem } from '../maintenance/WorkflowActions';
import { Badge, Panel, StatusRegion } from '../ui/primitives';
import {
  accessDenied, complaintListRoute, complaintPath, decodeDetail, formatTime, tasksRoute,
} from './api';
import type { Attachment, ComplaintApi, ComplaintRecord } from './api';

function DateTime({ value }: { value: number }) {
  return <time dateTime={new Date(value * 1000).toISOString()}>{formatTime(value)}</time>;
}

function AttachmentDownload({ attachment, api, refresh }: {
  attachment: Attachment; api: ComplaintApi; refresh(signal: AbortSignal): Promise<boolean>;
}) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailure('');
    try {
      const blob = await api.download(attachment, controller.signal);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = attachment.filename;
        link.click();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (accessDenied(error)) {
        setUnavailable(true);
        await refresh(controller.signal);
      } else setFailure('Download failed. Try again.');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (unavailable) return <li role="alert">This attachment is no longer available.</li>;
  return (
    <li>
      <button className="button" type="button" disabled={busy} onClick={() => void download()}>
        {busy ? 'Downloading' : 'Download'} {attachment.filename}
      </button>{' '}
      <span>({Math.ceil(attachment.size / 1024)} KB)</span>
      {failure && <p role="alert">{failure}</p>}
    </li>
  );
}

function useResponseExpired(deadline: number | undefined) {
  const [elapsed, setElapsed] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (deadline === undefined) return undefined;
    let timer: number;
    function check() {
      if (deadline === undefined) return;
      const delay = deadline * 1000 - Date.now();
      if (delay <= 0) setElapsed(deadline);
      else timer = window.setTimeout(check, Math.min(delay, 2_147_483_647));
    }
    timer = window.setTimeout(check, 0);
    return () => window.clearTimeout(timer);
  }, [deadline]);
  return deadline !== undefined && deadline === elapsed;
}

function WorkRecord({ data, account }: { data: ComplaintRecord; account: Account }) {
  const shared = data.notes.filter((note) => note.shared);
  const internal = data.notes.filter((note) => !note.shared);
  return (
    <>
      <Panel title="Resident-visible summary">
        {!data.resolutions.length && !shared.length && <p>No summary has been shared yet.</p>}
        {data.resolutions.map((resolution) => <div key={resolution.id}>
          <p className="complaint-text">{resolution.summary}</p>
          <p>Resolved <DateTime value={resolution.resolvedAt} />
            {resolution.endedAt !== null && <> · Response phase ended <DateTime value={resolution.endedAt} /></>}
          </p>
        </div>)}
        {shared.map((note) => <div key={note.id}>
          <p className="complaint-text">{note.text}</p><DateTime value={note.occurredAt} />
        </div>)}
      </Panel>
      {account.role !== 'resident' && <Panel title="Internal work record">
        {!internal.length && !data.decisions.length && <p>No internal work has been recorded.</p>}
        {internal.map((note) => <div key={note.id}>
          <p className="complaint-text">{note.text}</p><DateTime value={note.occurredAt} />
        </div>)}
        {account.role === 'admin' && data.decisions.map((decision, index) => (
          <div key={`${decision.command}-${decision.occurredAt}-${index}`}>
            <p>{decision.command.replaceAll('-', ' ')} — <DateTime value={decision.occurredAt} /></p>
            {decision.reason && <p className="complaint-text">{decision.reason}</p>}
          </div>
        ))}
      </Panel>}
    </>
  );
}

export default function ComplaintDetail({ api, reference, account }: {
  api: ComplaintApi; reference: string; account: Account;
}) {
  const [record, setRecord] = useState<{ data: ComplaintRecord | null; failed: boolean }>({
    data: null, failed: false,
  });
  const [attempt, setAttempt] = useState(0);
  const unavailable = useRef<HTMLParagraphElement>(null);
  const [hiddenItems, setHiddenItems] = useState<VisibilityItem[]>([]);
  const { data: latest, failed } = record;
  const data = latest && {
    ...latest,
    attachments: latest.attachments.filter(({ id }) => !hiddenItems.some((item) => (
      item.id === id && item.kind === 'evidence'
    ))),
    notes: latest.notes.filter(({ id }) => !hiddenItems.some((item) => item.id === id && item.kind === 'note')),
  };
  const admin = account.role === 'admin';
  const staff = account.role === 'staff';
  const resolution = data?.status === 'Resolved' ? data.resolutions.find(({ endedAt }) => endedAt === null) : undefined;
  const deadline = !staff ? resolution?.expiresAt : undefined;
  const elapsed = useResponseExpired(deadline);
  const refreshForExpiry = useEffectEvent((signal: AbortSignal) => refresh(signal));

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api.json(complaintPath(reference), decodeDetail, { signal }).then((current) => {
      if (!signal.aborted) setRecord({ data: current, failed: false });
    }).catch(() => {
      if (!signal.aborted) setRecord({ data: null, failed: true });
    });
    return () => controller.abort();
  }, [api, reference, attempt]);
  useEffect(() => { if (failed) unavailable.current?.focus(); }, [failed]);
  const checkExpiry = admin && elapsed && data?.responseExpired !== true;
  useEffect(() => {
    if (!checkExpiry) return undefined;
    const controller = new AbortController();
    let timer: number | undefined;
    async function check() {
      await refreshForExpiry(controller.signal);
      if (!controller.signal.aborted) {
        timer = window.setTimeout(() => void check(), 30_000);
      }
    }
    void check();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [api, reference, deadline, checkExpiry]);

  function clear() { setRecord({ data: null, failed: true }); }
  function update(current: ComplaintRecord) {
    setRecord((previous) => previous.failed || (previous.data?.revision ?? 0) > (current.revision ?? 0)
      ? previous : { data: current, failed: false });
  }

  async function refresh(signal: AbortSignal) {
    try {
      const current = await api.json(complaintPath(reference), decodeDetail, { signal });
      if (signal.aborted) return false;
      update(current);
      return true;
    } catch (error) {
      if (!signal.aborted && accessDenied(error)) clear();
      return false;
    }
  }
  return (
    <>
      <div><a href={staff ? tasksRoute : complaintListRoute}>
        {staff ? 'Back to my assignments' : admin ? 'Back to complaint queue' : 'Back to complaint history'}
      </a></div>
      {failed ? (
        <Panel title="Complaint unavailable">
          <p role="alert" ref={unavailable} tabIndex={-1}>
            Could not open this complaint. It may not be available to your account.
          </p>
          <div><button type="button" className="button" onClick={() => {
            setRecord({ data: null, failed: false });
            setAttempt((value) => value + 1);
          }}>Retry</button></div>
        </Panel>
      ) : !data ? <StatusRegion>Loading complaint…</StatusRegion> : (
        <>
          <Panel title={data.title}>
            <p className="complaint-reference"><strong>Reference:</strong> {data.reference}</p>
            <p><strong>Status:</strong> <Badge>{data.status}</Badge></p>
            {data.declined && <p><Badge>Assignment declined</Badge></p>}
            <WorkflowActions api={api} data={data} account={account}
              expired={data.status === 'Resolved' && (admin ? data.responseExpired === true : elapsed)}
              onUpdated={update} refresh={refresh} onDenied={clear}
              onItemDenied={(item) => setHiddenItems((previous) => [...previous, item])} />
            <dl className="complaint-meta">
              <div><dt>Category</dt><dd>{data.category}</dd></div>
              <div><dt>Priority</dt><dd>{data.priority}</dd></div>
              <div><dt>Verified unit at intake</dt><dd>{data.unit}</dd></div>
              <div><dt>Location</dt><dd>{data.location}</dd></div>
              <div><dt>Intake channel</dt><dd>{data.channel}</dd></div>
              <div><dt>Submitted</dt><dd><DateTime value={data.submittedAt} /></dd></div>
              <div><dt>Updated</dt><dd><DateTime value={data.updatedAt} /></dd></div>
              {(admin || staff) && <div><dt>Due date</dt><dd><DateTime value={data.dueAt} />
                {data.overdue && <> <Badge>Overdue</Badge></>}
              </dd></div>}
              {admin && <div><dt>Current owner</dt><dd>{data.ownerId && !data.declined
                ? <AdminOwner key={data.ownerId} id={data.ownerId} api={api} /> : 'Unassigned'}</dd></div>}
              {staff && data.ownerId === account.id && !data.declined && (
                <div><dt>Current owner</dt><dd>{account.name} (you)</dd></div>
              )}
              {resolution && !staff && <div><dt>Response deadline</dt>
                <dd><DateTime value={resolution.expiresAt} /></dd></div>}
            </dl>
            <div><h3>Description</h3><p className="complaint-text">{data.description}</p></div>
          </Panel>
          <WorkRecord data={data} account={account} />
          <Panel title="Attachments">
            {data.attachments.length ? <ul className="record-list">{data.attachments.map((attachment) => (
              <AttachmentDownload key={attachment.id} api={api} attachment={attachment} refresh={refresh} />
            ))}</ul> : <p>No attachments are available.</p>}
          </Panel>
          <Panel title="Status history">
            {data.history.length ? <ul className="record-list">{data.history.map((event, index) => (
              <li key={`${event.occurredAt}-${event.status}-${index}`}>
                {event.status} — <DateTime value={event.occurredAt} />
              </li>
            ))}</ul> : <p>No status updates are available.</p>}
          </Panel>
        </>
      )}
    </>
  );
}
