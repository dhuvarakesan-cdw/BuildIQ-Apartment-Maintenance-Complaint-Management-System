type ApiErrorKind =
  | 'validation'
  | 'unauthenticated'
  | 'forbidden'
  | 'conflict'
  | 'network'
  | 'response';

export interface FieldIssue {
  path: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind,
    message: string,
    readonly status?: number,
    readonly fields: readonly FieldIssue[] = [],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonOptions = Omit<RequestInit, 'body' | 'cache' | 'redirect'> & (
  { json?: JsonValue; form?: never } | { form: FormData; json?: never }
);
type JsonDecoder<Result> = (content: unknown) => Result;

const apiBase = (import.meta.env.VITE_API_BASE_URL || '/api').replace(/\/+$/, '');

function readFieldIssues(payload: unknown): FieldIssue[] {
  if (typeof payload !== 'object' || payload === null || !('detail' in payload)) {
    return [];
  }

  const { detail } = payload;
  if (!Array.isArray(detail)) {
    return [];
  }

  return detail.flatMap((issue: unknown) => {
    if (typeof issue !== 'object' || issue === null || !('loc' in issue) || !('msg' in issue)) {
      return [];
    }
    const { loc, msg } = issue;
    if (!Array.isArray(loc) || typeof msg !== 'string') {
      return [];
    }
    const path = loc.slice(1)
      .filter((part) => typeof part === 'string' || typeof part === 'number').join('.');
    return [{ path, message: msg }];
  });
}

async function mapHttpError(response: Response): Promise<ApiError> {
  const { status } = response;

  switch (status) {
    case 400:
    case 422: {
      const payload: unknown = await response.json().catch(() => null);
      return new ApiError('validation', 'Check the submitted information.', status,
        readFieldIssues(payload));
    }
    case 401:
      return new ApiError('unauthenticated', 'Sign in to continue.', status);
    case 403:
      return new ApiError('forbidden', 'You do not have access to this action.', status);
    case 409:
      return new ApiError('conflict', 'Refresh the record before trying again.', status);
    default:
      return new ApiError('response', 'The request could not be completed.', status);
  }
}

async function request(
  path: `/${string}`,
  { json, form, headers: extraHeaders, ...options }: JsonOptions = {},
): Promise<Response> {
  if (path.startsWith('//') || path.includes('\\')) {
    throw new TypeError('Use a path relative to the configured API base.');
  }

  const headers = new Headers(extraHeaders);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  let body: string | FormData | undefined = form;
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(json);
  }

  let response: Response;
  try {
    response = await fetch(`${apiBase}${path}`, {
      ...options, headers, body, cache: 'no-store', redirect: 'error',
    });
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    throw new ApiError('network', 'Could not reach the service. Check your connection and retry.');
  }

  if (!response.ok) {
    throw await mapHttpError(response);
  }
  return response;
}

export async function requestJson<Result>(
  path: `/${string}`,
  decode: JsonDecoder<Result>,
  options?: JsonOptions,
): Promise<Result> {
  const response = await request(path, options);
  if (response.status === 204 || response.status === 205) {
    throw new ApiError('response', 'The service returned no content.', response.status);
  }

  try {
    const content: unknown = await response.json();
    return decode(content);
  } catch (error) {
    if (options?.signal?.aborted) {
      throw error;
    }
    throw new ApiError('response', 'The service returned an invalid JSON response.', response.status);
  }
}

export async function requestNoContent(path: `/${string}`, options?: JsonOptions): Promise<void> {
  const { status } = await request(path, options);
  if (status !== 204 && status !== 205) {
    throw new ApiError('response', 'The service returned an unexpected response.', status);
  }
}

export async function requestBlob(path: `/${string}`, options?: JsonOptions): Promise<Blob> {
  const response = await request(path, options);
  try {
    return await response.blob();
  } catch {
    throw new ApiError('response', 'The download could not be completed.', response.status);
  }
}
