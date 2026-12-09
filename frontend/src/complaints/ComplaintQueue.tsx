import { useState } from 'react';
import type { AdminApi } from '../auth/session';
import { usePoll } from '../communication/poll';
import { Badge, Panel, StatusRegion, TableRegion } from '../ui/primitives';
import { complaintRoute, decodeComplaints, formatTime, intakeRoute, queuePath, queueStatuses } from './api';
import type { QueueView } from './api';

export default function ComplaintQueue({ api, assisted, hasPendingIntake, staff = false, overdue = false }: {
  api: AdminApi; assisted: boolean; hasPendingIntake: boolean; staff?: boolean; overdue?: boolean;
}) {
  const [view, setView] = useState<QueueView>('');
  const [status, setStatus] = useState('');
  const path = queuePath(overdue ? 'overdue' : view);
  const { data, failure, refresh } = usePoll(path, (signal) => api.json(path, decodeComplaints, { signal }));
  const entries = data?.filter((complaint) => !status || complaint.status === status);
  const staffTitle = overdue ? 'Overdue assignments' : 'My assignments';
  const label = staff ? staffTitle : assisted ? 'Complaint queue' : 'Complaint history';
  const due = staff || assisted;
  let title = 'Your complaints';
  if (staff) title = overdue ? staffTitle : 'Your assignments';
  else if (assisted) title = 'All complaints';
  const filtered = staff || Boolean(view) || Boolean(status);

  return (
    <Panel title={title}>
      {!staff && <div><a className="button button-primary" href={intakeRoute}>
        {hasPendingIntake ? 'Resume pending submission' : assisted ? 'Log assisted complaint' : 'Report an issue'}
      </a></div>}
      {overdue && <p>Overdue work includes on-hold assignments whose deadline has passed.</p>}
      {assisted && view === 'overdue' && <p>Overdue work includes on-hold complaints.</p>}
      {(assisted || (staff && !overdue)) && <div className="top-actions">
        <label>{assisted ? 'Follow-up filter' : 'Assignment filter'}{' '}
          <select value={view} onChange={(event) => setView(event.target.value as QueueView)}>
            <option value="">All</option>
            {assisted ? <>
              <option value="follow-up">Needs follow-up</option>
              <option value="overdue">Overdue</option>
            </> : <><option value="active">Active</option><option value="completed">Completed</option></>}
          </select>
        </label>
        {assisted && <label>Status filter{' '}
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            {queueStatuses.map((option) => <option key={option}>{option}</option>)}
          </select>
        </label>}
      </div>}
      {failure && (
        <div role="alert">
          <p>{data ? 'Could not refresh complaints. Showing the last loaded results.' : 'Could not load complaints.'}</p>
          <button className="button" type="button" onClick={refresh}>Retry</button>
        </div>
      )}
      {!entries ? (!failure && <StatusRegion>Loading {staff ? 'assignments' : 'complaints'}…</StatusRegion>) : !entries.length ? (
        !failure && <StatusRegion>{filtered ? 'No work matches this view.' : assisted
          ? 'No complaints in the queue yet.' : 'You have not submitted any complaints yet.'}</StatusRegion>
      ) : (
        <TableRegion label={label}>
          <thead><tr>
            <th scope="col">Reference / title</th><th scope="col">Category / location</th>
            <th scope="col">Status</th><th scope="col">Priority</th>
            <th scope="col">{due ? 'Due date' : 'Updated'}</th>
          </tr></thead>
          <tbody>{entries.map((complaint) => {
            const time = due ? complaint.dueAt : complaint.updatedAt;
            return (
              <tr key={complaint.reference}>
                <th scope="row"><a href={complaintRoute(complaint.reference)}>
                  {complaint.title}<span className="complaint-reference">{complaint.reference}</span>
                </a></th>
                <td>{complaint.category}<br />{complaint.location}</td>
                <td><Badge>{complaint.status}</Badge>
                  {complaint.declined && <> <Badge>Assignment declined</Badge></>}
                  {assisted && complaint.responseReviewRequired && <> <Badge>Response review required</Badge></>}
                  {assisted && complaint.responseExpired && !complaint.responseReviewRequired
                    && <> <Badge>Response expired</Badge></>}
                </td>
                <td>{complaint.priority}</td>
                <td><time dateTime={new Date(time * 1000).toISOString()}>{formatTime(time)}</time>
                  {due && complaint.overdue && <> <Badge>Overdue</Badge></>}
                </td>
              </tr>
            );
          })}</tbody>
        </TableRegion>
      )}
    </Panel>
  );
}
