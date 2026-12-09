import type { Role } from '../auth/session';
import { readId, readList, readNumber, readString, record } from '../complaints/api';

export const dashboardPath = '/v1/dashboard';

export const metricKeys = {
  admin: ['total', 'pending', 'in_progress', 'resolved', 'overdue'],
  resident: ['total_submitted', 'open', 'in_progress', 'resolved'],
  staff: ['assigned', 'pending', 'in_progress', 'completed', 'overdue'],
} as const satisfies Record<Role, readonly string[]>;

export type MetricKey = typeof metricKeys[Role][number];

function readCount(value: unknown) {
  const count = readNumber(value);
  if (count < 0) throw new TypeError('Expected a nonnegative count');
  return count;
}

function readTime(value: unknown) {
  const time = readNumber(value);
  if (Math.abs(time) > 8_640_000_000_000) throw new TypeError('Invalid dashboard date');
  return time;
}

function decodeRow(value: unknown) {
  const row = record(value);
  return {
    reference: readId(row.reference), title: readString(row.title), status: readString(row.status),
    priority: readString(row.priority_name), updatedAt: readTime(row.updated_at),
    dueAt: readTime(row.due_at),
  };
}

function decodeWorkload(value: unknown) {
  const staff = record(value);
  return { id: readId(staff.staff_id), name: readString(staff.name), count: readCount(staff.active_count) };
}

function decodeCategory(value: unknown) {
  const category = record(value);
  return { id: readId(category.category_id), name: readString(category.name), count: readCount(category.count) };
}

export function decodeDashboard(value: unknown, role: Role) {
  const response = record(value);
  if (response.role !== role) throw new TypeError('Unexpected dashboard role');
  const metrics = record(response.metrics);
  const summary = {
    asOf: readTime(response.as_of),
    recent: readList(response.recent, decodeRow),
    metrics: metricKeys[role].map((key) => {
      const metric = record(metrics[key]);
      return { key, label: readString(metric.label), count: readCount(metric.count) };
    }),
  };
  if (role !== 'admin') return { ...summary, role };
  return {
    ...summary, role, workload: readList(response.staff_workload, decodeWorkload),
    categories: readList(response.category_counts, decodeCategory),
  };
}

export type DashboardData = ReturnType<typeof decodeDashboard>;
