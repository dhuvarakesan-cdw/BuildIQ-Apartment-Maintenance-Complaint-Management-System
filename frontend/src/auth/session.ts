import { useEffect, useState } from 'react';
import { ApiError, requestJson, requestNoContent } from '../api/client';

export type Role = 'admin' | 'staff' | 'resident';
export type AccountState = 'invited' | 'active' | 'deactivated';

export interface Account {
  id: string;
  name: string;
  email: string;
  role: Role;
  state: AccountState;
  unit_id: string | null;
  onboarding_approved: boolean;
}

interface Credential {
  token: string;
  expiresAt: number;
}

type Path = `/${string}`;
type Options = NonNullable<Parameters<typeof requestJson>[2]>;

export interface AdminApi {
  json<Result>(path: Path, decode: (value: unknown) => Result, options?: Options): Promise<Result>;
}

const storageKey = 'maintenance:session';
const ended = 'Your session ended. Sign in again to continue.';

export const roleLabels: Record<Role, string> = {
  admin: 'Administrator', staff: 'Staff', resident: 'Resident',
};

export const accountStates: Record<AccountState, string> = {
  invited: 'Invited', active: 'Active', deactivated: 'Deactivated',
};

export function roleHome(role: Role) {
  return `/${role}`;
}

function decodeAccount(value: unknown): Account {
  const account = value as Account | null;
  if (!account || typeof account.id !== 'string' || typeof account.name !== 'string'
    || !Object.hasOwn(roleLabels, account.role) || account.state !== 'active') {
    throw new TypeError('Invalid session account');
  }
  return account;
}

function loadCredential(): Credential | null {
  try {
    const stored = window.sessionStorage.getItem(storageKey);
    const credential = stored ? JSON.parse(stored) as Credential | null : null;
    if (credential && typeof credential.token === 'string'
      && Number.isFinite(credential.expiresAt)) {
      return credential;
    }
  } catch {
    return null;
  }
  return null;
}

function storeCredential(credential: Credential | null) {
  try {
    if (credential) {
      window.sessionStorage.setItem(storageKey, JSON.stringify(credential));
    } else {
      window.sessionStorage.removeItem(storageKey);
    }
  } catch {
    // The current page still works when browser storage is unavailable.
  }
}

function authorize(token: string, options: Options = {}): Options {
  const headers = new Headers(options.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return { ...options, headers };
}

function decodeSession(value: unknown) {
  const result = value as { account: unknown; access_token: string; expires_at: number } | null;
  if (!result || typeof result.access_token !== 'string' || !result.access_token
    || !Number.isFinite(result.expires_at) || result.expires_at * 1000 <= Date.now()) {
    throw new TypeError('Invalid session');
  }
  return {
    token: result.access_token,
    expiresAt: result.expires_at * 1000,
    account: decodeAccount(result.account),
  };
}

export function createAdminApi(token: string, onRevoked: () => void): AdminApi {
  return {
    async json<Result>(path: Path, decode: (value: unknown) => Result, options?: Options) {
      try {
        return await requestJson(path, decode, authorize(token, options));
      } catch (error) {
        if (error instanceof ApiError && error.kind === 'unauthenticated') {
          onRevoked();
        }
        throw error;
      }
    },
  };
}

type SessionState =
  | { phase: 'signed-out'; notice?: string }
  | { phase: 'checking' | 'unavailable'; credential: Credential }
  | { phase: 'signed-in'; credential: Credential; account: Account };

function initializeSession(): SessionState {
  const credential = loadCredential();
  return credential ? { phase: 'checking', credential } : { phase: 'signed-out' };
}

export function useSession() {
  const [state, setState] = useState<SessionState>(initializeSession);
  const credential = state.phase === 'signed-out' ? null : state.credential;
  const shouldCheck = state.phase !== 'unavailable';

  function endSession(current: Credential, notice?: string) {
    if (loadCredential()?.token === current.token) {
      storeCredential(null);
    }
    setState((previous) => (previous.phase === 'signed-out' || previous.credential !== current
      ? previous : { phase: 'signed-out', notice }));
  }

  useEffect(() => {
    if (!credential || !shouldCheck) {
      return undefined;
    }
    const controller = new AbortController();
    let checking = false;

    async function check() {
      if (!credential || controller.signal.aborted) {
        return;
      }
      if (Date.now() >= credential.expiresAt) {
        endSession(credential, ended);
        return;
      }
      if (checking) {
        return;
      }
      checking = true;
      try {
        const account = await requestJson('/v1/auth/me', decodeAccount,
          authorize(credential.token, { signal: controller.signal }));
        if (!controller.signal.aborted) {
          setState((previous) => {
            if (previous.phase === 'signed-out' || previous.credential !== credential) {
              return previous;
            }
            if (previous.phase === 'signed-in' && previous.account.id === account.id
              && previous.account.name === account.name && previous.account.role === account.role
              && previous.account.unit_id === account.unit_id) {
              return previous;
            }
            return { phase: 'signed-in', credential, account };
          });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          if (error instanceof ApiError && error.kind === 'unauthenticated') {
            endSession(credential, ended);
          } else {
            setState((previous) => (previous.phase === 'signed-out'
              || previous.credential !== credential ? previous : { phase: 'unavailable', credential }));
          }
        }
      } finally {
        checking = false;
      }
    }

    void Promise.resolve().then(check);
    const interval = window.setInterval(check, 30_000);
    const expiry = window.setTimeout(check, Math.min(2_147_483_647, Math.max(0,
      credential.expiresAt - Date.now())));
    window.addEventListener('focus', check);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.clearTimeout(expiry);
      window.removeEventListener('focus', check);
    };
  }, [credential, shouldCheck]);

  async function signIn(email: string, password: string, signal: AbortSignal) {
    const { account, token, expiresAt } = await requestJson('/v1/auth/login', decodeSession, {
      method: 'POST', json: { email, password }, signal,
    });
    if (signal.aborted) {
      return null;
    }
    const next = { token, expiresAt };
    storeCredential(next);
    setState({ phase: 'signed-in', credential: next, account });
    return account;
  }

  async function signOut() {
    if (!credential) {
      return;
    }
    endSession(credential);
    try {
      await requestNoContent('/v1/auth/logout', authorize(credential.token, { method: 'POST' }));
    } catch (error) {
      if (!(error instanceof ApiError && error.kind === 'unauthenticated')) {
        setState((previous) => (previous.phase === 'signed-out' ? {
          phase: 'signed-out', notice: 'Signed out here, but the service could not confirm revocation.',
        } : previous));
      }
    }
  }

  function retry() {
    setState((previous) => (previous.phase === 'unavailable' ? {
      phase: 'checking', credential: previous.credential,
    } : previous));
  }

  function revoke() {
    if (credential) {
      endSession(credential, ended);
    }
  }

  return { state, signIn, signOut, retry, revoke };
}
