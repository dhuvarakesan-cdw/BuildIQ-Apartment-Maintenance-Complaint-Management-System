import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../App';
import { ApiError, requestJson, requestNoContent } from '../api/client';

jest.mock('../api/client', () => ({
  ApiError: class extends Error {
    readonly kind: string;

    readonly status?: number;

    constructor(kind: string, message: string, status?: number) {
      super(message);
      this.kind = kind;
      this.status = status;
    }
  },
  requestJson: jest.fn(),
  requestNoContent: jest.fn(),
}));

const json = jest.mocked(requestJson);
const noContent = jest.mocked(requestNoContent);
const sessionKey = 'maintenance:session';
const token = 'a'.repeat(48);
const password = 'a long example password';
const staff = { id: 'staff-1', name: 'Jordan Staff', role: 'staff', state: 'active' };

afterEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  jest.resetAllMocks();
});

test('sign-in hides authentication details, routes by role, and signs out locally', async () => {
  window.history.replaceState(null, '', '/admin/accounts');
  const user = userEvent.setup();
  json.mockImplementation(async (path, decode) => {
    if (path === '/v1/auth/me') return decode(staff);
    return decode({ account: staff, access_token: token, expires_at: Date.now() / 1000 + 3600 });
  }).mockRejectedValueOnce(new ApiError('unauthenticated', 'Private failure detail', 401));
  noContent.mockRejectedValueOnce(new Error('Service unavailable'));

  await act(async () => { render(<App />); });
  expect(screen.queryByRole('link', { name: 'Accounts' })).toBeNull();
  await user.type(screen.getByLabelText('Email'), 'jordan@example.com');
  await user.type(screen.getByLabelText('Password'), password);
  const submit = screen.getByRole('button', { name: 'Sign in' });
  await user.click(submit);
  expect((await screen.findByRole('alert')).textContent).toContain('Could not sign in');
  expect(screen.queryByText('Private failure detail')).toBeNull();
  await user.click(submit);
  await screen.findByText('Welcome, Jordan Staff.');
  expect(window.location.pathname).toBe('/staff');
  expect(window.sessionStorage.getItem(sessionKey)).not.toBeNull();
  await user.click(screen.getByRole('button', { name: 'Sign out' }));
  await screen.findByText(/service could not confirm revocation/);
  expect(screen.queryByText('Welcome, Jordan Staff.')).toBeNull();
  expect(window.sessionStorage.getItem(sessionKey)).toBeNull();
});

test('retries unavailable session verification, then clears admin UI when access is revoked', async () => {
  const user = userEvent.setup();
  const admin = { ...staff, id: 'admin-1', role: 'admin' };
  window.history.replaceState(null, '', '/admin/accounts');
  window.sessionStorage.setItem(sessionKey,
    JSON.stringify({ token, expiresAt: Date.now() + 3600_000 }));
  json.mockImplementation(async (path, decode, options) => {
    expect(new Headers(options?.headers).get('Authorization')).toBe(`Bearer ${token}`);
    return decode(path === '/v1/auth/me' ? admin : []);
  }).mockRejectedValueOnce(new ApiError('network', 'Service unavailable'));

  await act(async () => { render(<App />); });
  await screen.findByText(/Could not verify your session/);
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('No accounts to display.');
  json.mockRejectedValueOnce(new ApiError('unauthenticated', 'Session revoked', 401));
  await act(async () => { fireEvent(window, new Event('focus')); });
  await screen.findByText(/Your session ended/);
  expect(screen.queryByRole('link', { name: 'Accounts' })).toBeNull();
  expect(window.sessionStorage.getItem(sessionKey)).toBeNull();
});

test('activation validates matching passwords and uses the link token after removing the fragment', async () => {
  window.history.replaceState(null, '', `/activate#token=${token}`);
  const user = userEvent.setup();
  noContent.mockResolvedValueOnce(undefined);
  await act(async () => { render(<App />); });
  expect(window.location.hash).toBe('');
  await user.type(screen.getByLabelText('New password', { exact: true }), password);
  const confirmation = screen.getByLabelText('Confirm new password');
  await user.type(confirmation, 'a different example password');
  const submit = screen.getByRole('button', { name: 'Activate account' });
  await user.click(submit);
  expect(screen.getByText(/enter the same password/)).not.toBeNull();
  expect(noContent).not.toHaveBeenCalled();
  await user.clear(confirmation);
  await user.type(confirmation, password);
  await user.click(submit);
  await screen.findByText('Your account is active.');
  expect(noContent).toHaveBeenCalledWith('/v1/auth/activate', expect.objectContaining({
    method: 'POST', json: { token, password },
  }));
  expect(screen.getByRole('link', { name: 'Return to sign in' }).getAttribute('href')).toBe('/sign-in');
});

test('rejects an expired reset link and gives recovery requests a generic response', async () => {
  window.history.replaceState(null, '', `/reset-password#token=${token}`);
  const user = userEvent.setup();
  noContent.mockRejectedValueOnce(new ApiError('unauthenticated', 'Expired', 401));
  json.mockImplementation(async (_path, decode) => decode({ status: 'accepted' }))
    .mockRejectedValueOnce(new Error('Service unavailable'));
  await act(async () => { render(<App />); });
  await user.type(screen.getByLabelText('New password', { exact: true }), password);
  await user.type(screen.getByLabelText('Confirm new password'), password);
  await user.click(screen.getByRole('button', { name: 'Reset password' }));
  expect((await screen.findByRole('alert')).textContent).toContain('expired');

  await user.click(screen.getByRole('link', { name: 'Request another reset link' }));
  await user.type(screen.getByLabelText('Email'), 'resident@example.com');
  const submit = screen.getByRole('button', { name: 'Request reset link' });
  await user.click(submit);
  expect((await screen.findByRole('alert')).textContent).toContain('Try again');
  await user.click(submit);
  await waitFor(() => expect(screen.getByText(/If the account is eligible/)).not.toBeNull());
});

/** 2ac5bac6fe4f4d9890fdb9a7176c6a9b / TASK-003 / AC-004:
 * Clears the session when a protected property request returns 401. */
test('signs out when the unit details request is denied after session verification', async () => {
  const admin = { ...staff, id: 'admin-1', role: 'admin' };
  const unitPath = '/v1/admin/property/units/unit-1';
  window.history.replaceState(null, '', '/admin/property/units/unit-1');
  window.sessionStorage.setItem(sessionKey,
    JSON.stringify({ token, expiresAt: Date.now() + 3600_000 }));
  json.mockImplementation(async (path, decode, options) => {
    if (path === '/v1/auth/me') return decode(admin);
    if (path === unitPath) {
      expect(new Headers(options?.headers).get('Authorization')).toBe(`Bearer ${token}`);
      throw new ApiError('unauthenticated', 'Session revoked', 401);
    }
    return decode([]);
  });

  await act(async () => { render(<App />); });

  await screen.findByText(/Your session ended/);
  expect(window.location.pathname).toBe('/sign-in');
  expect(screen.queryByRole('link', { name: 'Property & occupancy' })).toBeNull();
  expect(window.sessionStorage.getItem(sessionKey)).toBeNull();
});
