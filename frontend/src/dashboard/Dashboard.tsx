import { useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { roleLabels } from '../auth/session';
import type { AdminApi, Role } from '../auth/session';
import { usePoll } from '../communication/poll';
import {
  complaintListRoute, complaintRoute, decodeStaffDirectory, formatTime, intakeRoute,
  staffPath, staffRoute, tasksRoute,
} from '../complaints/api';
import { Badge, Notice, Panel, StatusRegion, TableRegion } from '../ui/primitives';
import { dashboardPath, decodeDashboard } from './api';
import type { DashboardData, MetricKey } from './api';

const roleContent = {
  admin: {
    title: 'Maintenance dashboard', action: 'Log assisted complaint', actionHref: intakeRoute,
    recent: 'Complaint queue preview', more: 'View complaint queue', moreHref: complaintListRoute,
    empty: 'No complaints to preview.',
  },
  resident: {
    title: 'My maintenance dashboard', action: 'Report an issue', actionHref: intakeRoute,
    recent: 'Recent updates', more: 'View history', moreHref: complaintListRoute,
    empty: 'No complaint updates yet.',
  },
  staff: {
    title: 'Maintenance work dashboard', action: 'View my assignments', actionHref: tasksRoute,
    recent: 'Recent assignments', more: 'View assignments', moreHref: tasksRoute,
    empty: 'No recent assignments.',
  },
} satisfies Record<Role, Record<string, string>>;

export function dashboardTitle(role: Role) {
  return roleContent[role].title;
}

const metricDetails: Record<MetricKey, { helper: string; icon: string }> = {
  total: { helper: 'All submitted complaints', icon: 'M5 3h14v18H5zM8 8h8m-8 4h8m-8 4h5' },
  total_submitted: { helper: 'Includes reports made on your behalf', icon: 'M5 3h14v18H5zM8 8h8m-8 4h8m-8 4h5' },
  pending: { helper: 'Active, not yet in progress', icon: 'M6 3h12M6 21h12M7 3v4l5 5-5 5v4m10-18v4l-5 5 5 5v4' },
  open: { helper: 'All active complaints', icon: 'M3 8h18v12H3zM3 8l3-5h12l3 5m-12 5h6' },
  in_progress: { helper: 'Includes work on hold', icon: 'M3 18h18M5 14l5-5 4 3 5-6m-4 0h4v4' },
  resolved: { helper: 'Resolved or closed complaints', icon: 'M4 12l5 5L20 6' },
  completed: { helper: 'Resolved or closed work', icon: 'M4 12l5 5L20 6' },
  assigned: { helper: 'Active and completed assignments', icon: 'M3 6h18v14H3zM9 6V3h6v3M3 11h18m-11 0v3h4v-3' },
  overdue: { helper: 'Active work past its due date', icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4v6m0 3v1' },
};

export function DashboardHero({ role, name, children }: {
  role: Role; name: string; children: ReactNode;
}) {
  const content = roleContent[role];
  return (
    <div className="dashboard-hero">
      <div className="dashboard-hero-copy">
        <p className="eyebrow">{roleLabels[role]} workspace</p>
        {children}
        <p>Welcome, {name}.</p>
        <a className="button button-primary" href={content.actionHref}>{content.action}</a>
      </div>
      <svg className="dashboard-blueprint" viewBox="0 0 280 180" aria-hidden="true" fill="none">
        <path className="dashboard-blueprint-guides" d="M8 33h264M8 77h264M8 121h264M8 165h264M24 10v164m58-164v164m58-164v164m58-164v164m58-164v164" />
        <path d="M18 152h245M39 152V68l58-36 58 36v84m-129-78 71-45 71 45m-21 78V87h91v65m-77-65V70h61v17M81 152v-28h32v28M189 152v-23h22v23" />
        <path d="M57 80h17v17H57zm32 0h17v17H89zm32 0h17v17h-17zm-64 27h17v17H57zm64 0h17v17h-17zm45-6h17v15h-17zm24 0h17v15h-17zm24 0h17v15h-17zM27 165h227m-227-4v8m227-8v8" />
      </svg>
    </div>
  );
}

function DashboardTime({ value }: { value: number }) {
  return <time dateTime={new Date(value * 1000).toISOString()}>{formatTime(value)}</time>;
}

function RecentComplaints({ role, rows, failed }: {
  role: Role; rows: DashboardData['recent'] | undefined; failed: boolean;
}) {
  const content = roleContent[role];
  const showDue = role !== 'resident';
  const focusedRow = useRef<HTMLAnchorElement | null>(null);
  const moreLink = useRef<HTMLAnchorElement>(null);

  useLayoutEffect(() => {
    if (focusedRow.current && !focusedRow.current.isConnected) {
      focusedRow.current = null;
      if (document.activeElement === document.body) moreLink.current?.focus();
    }
  }, [rows]);

  return (
    <Panel title={content.recent}>
      <div><a href={content.moreHref} ref={moreLink}>{content.more}</a></div>
      {rows && rows.length === 0 && !failed && <StatusRegion>{content.empty}</StatusRegion>}
      {rows && rows.length > 0 && (
        <TableRegion label={content.recent}>
          <thead><tr>
            <th scope="col">Reference / title</th>
            <th scope="col">Status</th>
            <th scope="col">Priority</th>
            <th scope="col">Updated</th>
            {showDue && <th scope="col">Due date</th>}
          </tr></thead>
          <tbody>{rows.map((row) => (
            <tr key={row.reference}>
              <th scope="row">
                <a href={complaintRoute(row.reference)}
                  onFocus={(event) => { focusedRow.current = event.currentTarget; }}
                  onBlur={(event) => {
                    if (event.currentTarget.isConnected) focusedRow.current = null;
                  }}>
                  <span className="complaint-reference">{row.reference}</span>{' '}{row.title}
                </a>
              </th>
              <td><Badge>{row.status}</Badge></td>
              <td>{row.priority}</td>
              <td><DashboardTime value={row.updatedAt} /></td>
              {showDue && <td><DashboardTime value={row.dueAt} /></td>}
            </tr>
          ))}</tbody>
        </TableRegion>
      )}
    </Panel>
  );
}

function ManagementSidebar({ api, data }: {
  api: AdminApi; data: Extract<DashboardData, { role: 'admin' }>;
}) {
  const hasWorkload = data.workload.length > 0;
  const { data: directory, failure, refresh } = usePoll(hasWorkload ? staffPath : null,
    (signal) => api.json(staffPath, decodeStaffDirectory, { signal }));
  const staffById = new Map(directory?.map((profile) => [profile.id, profile.skills]));
  const maxCount = data.categories.reduce((max, category) => Math.max(max, category.count), 1);

  return (
    <aside className="dashboard-sidebar" aria-label="Management summaries">
      <Panel title="Staff workload">
        <div><a href={staffRoute}>Profiles</a></div>
        {!hasWorkload && <p>No staff profiles yet.</p>}
        {hasWorkload && (failure || !directory) && (
          <StatusRegion>{failure ? (directory
            ? 'Could not refresh staff skills. Showing the last loaded skills.'
            : 'Could not load staff skills.') : 'Loading staff skills…'}</StatusRegion>
        )}
        {hasWorkload && (
          <ul className="dashboard-summary-list">
            {data.workload.map(({ id, name, count }) => (
              <li key={id} className="dashboard-workload-item">
                <strong>{name}</strong>
                <span>{count} active</span>
                {directory && <p>{staffById.get(id)?.join(', ') || 'No skills recorded'}</p>}
              </li>
            ))}
          </ul>
        )}
        {hasWorkload && (
          <div><button className="button" type="button" onClick={refresh}>
            {failure ? 'Retry staff skills' : 'Refresh staff skills'}
          </button></div>
        )}
      </Panel>
      <Panel title="By category">
        {data.categories.length === 0 ? <p>No categories yet.</p> : (
          <ul className="dashboard-summary-list">
            {data.categories.map(({ id, name, count }) => (
              <li key={id}>
                <div className="dashboard-category-label"><span>{name}</span><strong>{count}</strong></div>
                <div className="dashboard-bar" aria-hidden="true">
                  <span style={{ width: `${count / maxCount * 100}%` }} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </aside>
  );
}

export default function Dashboard({ api, role }: { api: AdminApi; role: Role }) {
  const { data, failure, refresh } = usePoll(role,
    (signal) => api.json(dashboardPath, (value) => decodeDashboard(value, role), { signal }));

  return (
    <div className="dashboard">
      <Panel title="At a glance">
        <div className="dashboard-as-of">
          {data && <p>As of <DashboardTime value={data.asOf} /></p>}
          <button className="button" type="button" onClick={refresh}>{failure ? 'Retry' : 'Refresh'}</button>
        </div>
        {failure && <Notice tone="warning"><p role="alert">
          {data ? 'Could not refresh the dashboard. Showing the last loaded snapshot.'
            : 'Could not load the dashboard.'}
        </p></Notice>}
        {!data && !failure && <StatusRegion>Loading dashboard…</StatusRegion>}
        {data && (
          <dl className="dashboard-metrics">
            {data.metrics.map(({ key, label, count }) => (
              <div className="dashboard-metric" key={key}>
                <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"
                  fill="none" stroke="currentColor" strokeWidth="1.5">
                  <path d={metricDetails[key].icon} />
                </svg>
                <dt>{label}</dt>
                <dd><strong>{count}</strong><span>{metricDetails[key].helper}</span></dd>
              </div>
            ))}
          </dl>
        )}
      </Panel>
      <div className="dashboard-details" data-sidebar={data?.role === 'admin'}>
        <RecentComplaints role={role} rows={data?.recent} failed={Boolean(failure)} />
        {data?.role === 'admin' && <ManagementSidebar api={api} data={data} />}
      </div>
    </div>
  );
}
