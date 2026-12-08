import { ApiError, requestBlob } from '../api/client';
import { createAdminApi } from '../auth/session';
import type { AdminApi } from '../auth/session';

export const complaintsPath = '/v1/complaints';
export const complaintListRoute = '/complaints';
export const intakeRoute = '/complaints/new';
export const configurationRoute = '/admin/categories-priorities';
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

function record(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Expected an object');
  }
  return value as Record<string, unknown>;
}

function readString(value: unknown) {
  if (typeof value !== 'string') throw new TypeError('Expected text');
  return value;
}

function readNumber(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError('Expected an integer');
  }
  return value;
}

function readId(value: unknown) {
  const id = readString(value);
  if (!identifier.test(id)) throw new TypeError('Invalid identifier');
  return id;
}

function readList<Result>(value: unknown, decode: (entry: unknown) => Result): Result[] {
  if (!Array.isArray(value)) throw new TypeError('Expected a list');
  return value.map(decode);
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

function decodeUploadPolicy(value: unknown) {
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
  };
}

function decodeAttachment(value: unknown) {
  const { id, filename, size_bytes: size } = record(value);
  return { id: readId(id), filename: readString(filename), size: readNumber(size) };
}

export type Attachment = ReturnType<typeof decodeAttachment>;
export const decodeComplaints = (value: unknown) => readList(value, decodeComplaint);

export function decodeDetail(value: unknown) {
  const complaint = decodeComplaint(value);
  const { attachments, history } = record(value);
  const events = readList(history, (event) => {
    const { to_status: status, occurred_at: occurredAt } = record(event);
    return { status: readString(status), occurredAt: readNumber(occurredAt) };
  });
  return { ...complaint, history: events, attachments: readList(attachments, decodeAttachment) };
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
