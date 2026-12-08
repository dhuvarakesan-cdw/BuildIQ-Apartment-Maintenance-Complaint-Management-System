import { useEffect, useRef, useState } from 'react';
import { useAdminResource } from '../admin/data';
import { ApiError } from '../api/client';
import { Badge, Panel, StatusRegion } from '../ui/primitives';
import { complaintListRoute, complaintsPath, decodeDetail, formatTime } from './api';
import type { Attachment, ComplaintApi } from './api';

function DateTime({ value }: { value: number }) {
  return <time dateTime={new Date(value * 1000).toISOString()}>{formatTime(value)}</time>;
}

function AttachmentDownload({ attachment, api }: { attachment: Attachment; api: ComplaintApi }) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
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
      setFailure(error instanceof ApiError && [403, 404].includes(error.status ?? 0)
        ? 'This attachment is no longer available.' : 'Download failed. Try again.');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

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

export default function ComplaintDetail({ api, reference, assisted }: {
  api: ComplaintApi; reference: string; assisted: boolean;
}) {
  const { data, failed, reload } = useAdminResource(api,
    `${complaintsPath}/${encodeURIComponent(reference)}`, decodeDetail);
  return (
    <>
      <div><a href={complaintListRoute}>Back to {assisted ? 'complaint queue' : 'complaint history'}</a></div>
      {failed ? (
        <Panel title="Complaint unavailable">
          <p role="alert">Could not open this complaint. It may not be available to your account.</p>
          <div><button type="button" className="button" onClick={reload}>Retry</button></div>
        </Panel>
      ) : !data ? <StatusRegion>Loading complaint…</StatusRegion> : (
        <>
          <Panel title={data.title}>
            <p className="complaint-reference"><strong>Reference:</strong> {data.reference}</p>
            <p><strong>Status:</strong> <Badge>{data.status}</Badge></p>
            <dl className="complaint-meta">
              <div><dt>Category</dt><dd>{data.category}</dd></div>
              <div><dt>Priority</dt><dd>{data.priority}</dd></div>
              <div><dt>Verified unit at intake</dt><dd>{data.unit}</dd></div>
              <div><dt>Location</dt><dd>{data.location}</dd></div>
              <div><dt>Intake channel</dt><dd>{data.channel}</dd></div>
              <div><dt>Submitted</dt><dd><DateTime value={data.submittedAt} /></dd></div>
              <div><dt>Updated</dt><dd><DateTime value={data.updatedAt} /></dd></div>
              {assisted && <div><dt>Due date</dt><dd><DateTime value={data.dueAt} /></dd></div>}
            </dl>
            <div><h3>Description</h3><p className="complaint-text">{data.description}</p></div>
          </Panel>
          <Panel title="Attachments">
            {data.attachments.length ? <ul className="record-list">{data.attachments.map((attachment) => (
              <AttachmentDownload key={attachment.id} api={api} attachment={attachment} />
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
