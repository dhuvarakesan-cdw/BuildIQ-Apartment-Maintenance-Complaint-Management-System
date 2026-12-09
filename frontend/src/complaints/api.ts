import { ApiError, requestBlob } from '../api/client';
import { createAdminApi } from '../auth/session';
import type { AdminApi } from '../auth/session';

export const complaintsPath = '/v1/complaints';
export const complaintListRoute = '/complaints';
export const intakeRoute = '/complaints/new';
export const configurationRoute = '/admin/categories-priorities';
export const staffRoute = '/admin/staff';
export const tasksRoute = '/tasks';
export const assignmentHistoryRoute = '/assignments/history';
export const overdueRoute = '/overdue';
export const staffPath = '/v1/admin/maintenance/staff';
export const assignmentHistoryPath = `${complaintsPath}/assignment-history` as const;
export const activeStatuses = ['Submitted', 'Under Review', 'Assigned', 'Accepted', 'In Progress', 'On Hold'];
export const queueStatuses = [...activeStatuses, 'Resolved', 'Closed', 'Rejected'];
export type QueueView = '' | 'active' | 'completed' | 'overdue' | 'follow-up';
export const maxTargetSeconds = 2_147_483_647;

export const assistedChannels = ['Phone', 'In person'] as const;
export type Channel = 'Portal' | typeof assistedChannels[number];
export type Directory = 'categories' | 'priorities';

const identifier = /^[\w-]{1,64}$/;
const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium', timeStyle: 'short',
});

export function complaintRoute(reference: string) {
  return `${complaintListRoute}/${encodeURIComponent(reference)}`;
}

export function isComplaintRoute(path: string) {
  return path === complaintListRoute || (
    path.startsWith(`${complaintListRoute}/`) && identifier.test(path.slice(complaintListRoute.length + 1))
  );
}

export function formatTime(seconds: number) {
  return dateFormat.format(seconds * 1000);
}

export const staffProfileRoute = (id: string) => `${staffRoute}/${encodeURIComponent(id)}`;
export const staffProfilePath = (id: string) => `${staffPath}/${encodeURIComponent(id)}` as const;
export const isStaffProfileRoute = (path: string) => path === staffRoute || (
  path.startsWith(`${staffRoute}/`) && identifier.test(path.slice(staffRoute.length + 1))
);
export const complaintPath = (reference: string) => `${complaintsPath}/${encodeURIComponent(reference)}` as const;
export const queuePath = (view: QueueView) => view ? `${complaintsPath}?view=${view}` as const : complaintsPath;

export function record(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Expected an object');
  }
  return value as Record<string, unknown>;
}

export function readString(value: unknown) {
  if (typeof value !== 'string') throw new TypeError('Expected text');
  return value;
}

export function readNumber(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError('Expected an integer');
  }
  return value;
}

export function readId(value: unknown) {
  const id = readString(value);
  if (!identifier.test(id)) throw new TypeError('Invalid identifier');
  return id;
}

export function readList<Result>(value: unknown, decode: (entry: unknown) => Result): Result[] {
  if (!Array.isArray(value)) throw new TypeError('Expected a list');
  return value.map(decode);
}

function readBoolean(value: unknown) {
  if (typeof value !== 'boolean') throw new TypeError('Expected a boolean');
  return value;
}

export function optional<Result>(value: unknown, decode: (value: unknown) => Result) {
  return value == null ? null : decode(value);
}

export function decodeStaff(value: unknown) {
  const data = record(value);
  return {
    id: readId(data.id), name: readString(data.name), state: readString(data.state),
    skills: readList(data.skills, readString), contact: optional(data.contact, readString),
    responsibilities: optional(data.responsibilities, readString),
    available: optional(data.available, readBoolean), activeCount: readNumber(data.active_count),
  };
}

export type StaffProfile = ReturnType<typeof decodeStaff>;
export const decodeStaffDirectory = (value: unknown) => readList(value, decodeStaff);

export function decodeAssignments(value: unknown) {
  return readList(value, (entry) => {
    const data = record(entry);
    return {
      id: readId(data.id), reference: readId(data.complaint_reference),
      assignedAt: readNumber(data.assigned_at), acceptedAt: optional(data.accepted_at, readNumber),
      declinedAt: optional(data.declined_at, readNumber), endedAt: optional(data.ended_at, readNumber),
      resolvedAt: optional(data.resolved_at, readNumber), reason: optional(data.decline_reason, readString),
    };
  });
}

export function decodeOption(value: unknown) {
  const { id, name, active, target_seconds: target } = record(value);
  if (typeof active !== 'boolean') throw new TypeError('Invalid option');
  return {
    id: readId(id), name: readString(name), active,
    targetSeconds: target == null ? null : readNumber(target),
  };
}

export type MaintenanceOption = ReturnType<typeof decodeOption>;
export const decodeDirectory = (value: unknown) => readList(value, decodeOption);
export const directoryPath = (directory: Directory) => `/v1/admin/maintenance/${directory}` as const;

const imageFormats = {
  JPEG: { extensions: ['.jpg', '.jpeg'], mediaType: 'image/jpeg' },
  PNG: { extensions: ['.png'], mediaType: 'image/png' },
  WEBP: { extensions: ['.webp'], mediaType: 'image/webp' },
};

export const completionUploadPolicyPath = '/v1/complaints/completion-upload-policy';

export function decodeUploadPolicy(value: unknown) {
  const { allowed_formats: formats, max_file_bytes: limit } = record(value);
  const allowed = readList(formats, (entry) => {
    const name = readString(entry);
    if (!Object.hasOwn(imageFormats, name)) throw new TypeError('Unknown image format');
    return { name, ...imageFormats[name as keyof typeof imageFormats] };
  });
  const maxBytes = readNumber(limit);
  if (maxBytes <= 0) throw new TypeError('Invalid upload size limit');
  return { formats: allowed, maxBytes };
}

export type UploadPolicy = ReturnType<typeof decodeUploadPolicy>;

export function uploadLimit(maxBytes: number) {
  const mib = 1024 ** 2;
  return maxBytes % mib === 0 ? `${maxBytes / mib} MiB` : `${maxBytes.toLocaleString()} bytes`;
}

export function matchesImageFormat(file: File, policy: UploadPolicy) {
  const name = file.name.trim().toLowerCase();
  return policy.formats.some(({ extensions, mediaType }) => (
    extensions.some((extension) => name.endsWith(extension))
    && (!file.type || file.type === 'application/octet-stream' || file.type === mediaType)
  ));
}

export function decodeIntakeOptions(value: unknown) {
  const {
    categories, priorities, emergency_notice: notice, emergency_guidance: guidance,
    upload_policy: uploadPolicy,
  } = record(value);
  return {
    categories: decodeDirectory(categories), priorities: decodeDirectory(priorities),
    notice: readString(notice), guidance: guidance === null ? null : readString(guidance),
    uploadPolicy: decodeUploadPolicy(uploadPolicy),
  };
}

function decodeComplaint(value: unknown) {
  const data = record(value);

  return {
    reference: readId(data.reference), title: readString(data.title),
    description: readString(data.description), location: readString(data.location),
    category: readString(data.category_name), priority: readString(data.priority_name),
    status: readString(data.status), unit: readString(data.unit_id), channel: readString(data.channel),
    submittedAt: readNumber(data.submitted_at), dueAt: readNumber(data.due_at),
    updatedAt: readNumber(data.updated_at),
    revision: optional(data.revision, readNumber), overdue: optional(data.overdue, readBoolean),
    ownerId: optional(data.assigned_staff_id, readId),
    declined: optional(data.assignment_declined, readBoolean),
    responseExpired: optional(data.response_expired, readBoolean),
    responseReviewRequired: optional(data.response_review_required, readBoolean),
  };
}

function decodeAttachment(value: unknown) {
  const { id, filename, size_bytes: size, purpose, can_change_visibility: canChange } = record(value);
  return { id: readId(id), filename: readString(filename), size: readNumber(size),
    purpose: optional(purpose, readString), canChangeVisibility: optional(canChange, readBoolean) };
}

export type Attachment = ReturnType<typeof decodeAttachment>;
export const decodeComplaints = (value: unknown) => readList(value, decodeComplaint);

export function decodeDetail(value: unknown) {
  const complaint = decodeComplaint(value);
  const { attachments, history, resolutions, notes, decisions } = record(value);
  const events = readList(history, (event) => {
    const { to_status: status, occurred_at: occurredAt } = record(event);
    return { status: readString(status), occurredAt: readNumber(occurredAt) };
  });
  return {
    ...complaint, history: events, attachments: readList(attachments, decodeAttachment),
    resolutions: readList(resolutions ?? [], (entry) => {
      const data = record(entry);
      return { id: readId(data.id), summary: readString(data.summary),
        resolvedAt: readNumber(data.resolved_at), expiresAt: readNumber(data.response_expires_at),
        endedAt: optional(data.ended_at, readNumber) };
    }),
    notes: readList(notes ?? [], (entry) => {
      const data = record(entry);
      return { id: readId(data.id), text: readString(data.note),
        occurredAt: readNumber(data.occurred_at), shared: readBoolean(data.shared),
        actorId: optional(data.actor_id, readId) };
    }),
    decisions: readList(decisions ?? [], (entry) => {
      const data = record(entry);
      return { command: readString(data.command), occurredAt: readNumber(data.occurred_at),
        reason: optional(data.reason, readString) };
    }),
  };
}

export type ComplaintRecord = ReturnType<typeof decodeDetail>;
export type WorkflowPayload = Record<string, string | number | boolean>;

export function runWorkflow(api: AdminApi, reference: string, command: string,
  payload: WorkflowPayload, signal: AbortSignal, file?: File) {
  const path = `${complaintPath(reference)}/actions/${command}` as const;
  if (!file) return api.json(path, decodeDetail, { method: 'POST', json: payload, signal });
  const form = new FormData();
  form.append('payload', JSON.stringify({ ...payload, completion_image: true }));
  form.append('purpose', 'completion_evidence');
  form.append('files', file);
  return api.json(path, decodeDetail, { method: 'POST', form, signal });
}

export function setEvidenceVisibility(api: AdminApi, data: ComplaintRecord, id: string,
  share: boolean, signal: AbortSignal) {
  const path = `${complaintPath(data.reference)}/attachments/${encodeURIComponent(id)}/visibility` as const;
  return api.json(path, (value) => readNumber(record(value).revision), {
    method: 'PATCH', signal,
    json: { expected_revision: data.revision, visibility: share ? 'complaint' : 'private' },
  });
}

export function accessDenied(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status ?? 0);
}

export type IntakePayload = {
  title: string;
  description: string;
  category_id: string;
  priority_id: string;
  location: string;
  channel: Channel;
  subject_id?: string;
};

export function submitComplaint(api: AdminApi, payload: IntakePayload, key: string,
  file: File | null, signal: AbortSignal) {
  const options = { method: 'POST', headers: { 'Idempotency-Key': key }, signal };
  if (!file) return api.json(complaintsPath, decodeComplaint, { ...options, json: payload });
  const form = new FormData();
  form.append('payload', JSON.stringify(payload));
  form.append('purpose', 'complaint_intake');
  form.append('files', file);
  return api.json(complaintsPath, decodeComplaint, { ...options, form });
}

export function createComplaintApi(token: string, onRevoked: () => void) {
  return {
    ...createAdminApi(token, onRevoked),
    async download(attachment: Attachment, signal: AbortSignal) {
      try {
        return await requestBlob(`/v1/attachments/${encodeURIComponent(attachment.id)}`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/octet-stream' }, signal,
        });
      } catch (error) {
        if (!signal.aborted && error instanceof ApiError && error.status === 401) onRevoked();
        throw error;
      }
    },
  };
}

export type ComplaintApi = ReturnType<typeof createComplaintApi>;

export function isUnconfirmed(error: unknown) {
  return !(error instanceof ApiError) || error.status === undefined
    || error.status >= 500 || (error.status >= 200 && error.status < 300);
}
