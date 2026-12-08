import { useAdminResource } from '../admin/data';
import type { AdminApi } from '../auth/session';
import { Badge, Panel, StatusRegion, TableRegion } from '../ui/primitives';
import { complaintRoute, complaintsPath, decodeComplaints, formatTime, intakeRoute } from './api';

export default function ComplaintQueue({ api, assisted, hasPendingIntake }: {
  api: AdminApi; assisted: boolean; hasPendingIntake: boolean;
}) {
  const { data, failed, reload } = useAdminResource(api, complaintsPath, decodeComplaints);
  const label = assisted ? 'Complaint queue' : 'Complaint history';
  return (
    <Panel title={assisted ? 'All complaints' : 'Your complaints'}>
      <div><a className="button button-primary" href={intakeRoute}>
        {hasPendingIntake ? 'Resume pending submission' : assisted ? 'Log assisted complaint' : 'Report an issue'}
      </a></div>
      {failed ? (
        <div role="alert">
          <p>Could not load complaints.</p>
          <button className="button" type="button" onClick={reload}>Retry</button>
        </div>
      ) : !data ? <StatusRegion>Loading complaints…</StatusRegion> : !data.length ? (
        <p>{assisted ? 'No complaints in the queue yet.' : 'You have not submitted any complaints yet.'}</p>
      ) : (
        <TableRegion label={label}>
          <thead><tr>
            <th scope="col">Reference / title</th><th scope="col">Category / location</th>
            <th scope="col">Status</th><th scope="col">Priority</th>
            <th scope="col">{assisted ? 'Due date' : 'Updated'}</th>
          </tr></thead>
          <tbody>{data.map((complaint) => {
            const time = assisted ? complaint.dueAt : complaint.updatedAt;
            return (
              <tr key={complaint.reference}>
                <th scope="row"><a href={complaintRoute(complaint.reference)}>
                  {complaint.title}<span className="complaint-reference">{complaint.reference}</span>
                </a></th>
                <td>{complaint.category}<br />{complaint.location}</td>
                <td><Badge>{complaint.status}</Badge></td>
                <td>{complaint.priority}</td>
                <td><time dateTime={new Date(time * 1000).toISOString()}>{formatTime(time)}</time></td>
              </tr>
            );
          })}</tbody>
        </TableRegion>
      )}
    </Panel>
  );
}
