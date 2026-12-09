import { useAdminResource } from '../admin/data';
import type { AdminApi } from '../auth/session';
import { Panel, StatusRegion, TableRegion } from '../ui/primitives';
import { assignmentHistoryPath, decodeAssignments, formatTime } from '../complaints/api';

function HistoryDate({ value }: { value: number | null }) {
  return value === null ? '—' : (
    <time dateTime={new Date(value * 1000).toISOString()}>{formatTime(value)}</time>
  );
}

export default function AssignmentHistory({ api, path = assignmentHistoryPath, profile = false }: {
  api: AdminApi; path?: `/${string}`; profile?: boolean;
}) {
  const { data, failed, reload } = useAdminResource(api, path, decodeAssignments);
  const title = profile ? 'Assignment and completion history' : 'Your assignment history';

  return (
    <Panel title={title}>
      {failed ? <>
        <p role="alert">Could not load assignment history. It may not be available to your account.</p>
        <button type="button" className="button" onClick={reload}>Retry</button>
      </> : !data ? <StatusRegion>Loading assignment history…</StatusRegion> : !data.length ? (
        <p>No assignments are recorded.</p>
      ) : (
        <TableRegion label={title}>
          <thead><tr>
            <th scope="col">Reference</th><th scope="col">Assigned</th><th scope="col">Accepted</th>
            <th scope="col">Declined</th><th scope="col">Completed</th><th scope="col">Ended</th>
          </tr></thead>
          <tbody>{data.map((entry) => (
            <tr key={entry.id}>
              <th scope="row">{entry.reference}</th>
              <td><HistoryDate value={entry.assignedAt} /></td>
              <td><HistoryDate value={entry.acceptedAt} /></td>
              <td><HistoryDate value={entry.declinedAt} />{entry.reason && <p>{entry.reason}</p>}</td>
              <td><HistoryDate value={entry.resolvedAt} /></td>
              <td><HistoryDate value={entry.endedAt} /></td>
            </tr>
          ))}</tbody>
        </TableRegion>
      )}
    </Panel>
  );
}
