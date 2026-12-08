import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, requestJson, requestNoContent } from '../api/client';
import { Notice, Panel, StatusRegion, TextField } from '../ui/primitives';

export const accessTitles = {
  '/sign-in': 'Sign in',
  '/activate': 'Activate account',
  '/forgot-password': 'Forgot password',
  '/reset-password': 'Reset password',
} as const;

export type AccessPath = keyof typeof accessTitles;

interface AccessProps {
  path: AccessPath;
  token: string;
  onSignIn(email: string, password: string, signal: AbortSignal): Promise<void>;
  onPasswordSet(): void;
}

export default function AccountAccess({ path, token, onSignIn, onPasswordSet }: AccessProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [success, setSuccess] = useState('');
  const [rejectedLink, setRejectedLink] = useState(false);
  const request = useRef<AbortController | null>(null);
  const signIn = path === '/sign-in';
  const recovery = path === '/forgot-password';
  const activation = path === '/activate';
  const redeem = !signIn && !recovery;
  const unusable = redeem && (rejectedLink || !/^[\w-]{32,128}$/.test(token));

  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || unusable) {
      return;
    }
    const fields = new FormData(event.currentTarget);
    const email = String(fields.get('email') ?? '').trim();
    const password = String(fields.get('password') ?? '');
    setError('');
    setPasswordError('');
    if (redeem && (Array.from(password).length < 15 || password !== fields.get('confirm'))) {
      setPasswordError('Use at least 15 characters and enter the same password in both fields.');
      return;
    }

    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    try {
      if (signIn) {
        await onSignIn(email, password, signal);
      } else if (recovery) {
        await requestJson('/v1/auth/forgot-password', () => null, {
          method: 'POST', json: { email }, signal,
        });
        if (!signal.aborted) {
          setSuccess('If the account is eligible, a password reset link will be sent.');
        }
      } else {
        await requestNoContent(`/v1/auth${path}`, {
          method: 'POST', json: { token, password }, signal,
        });
        if (!signal.aborted) {
          setSuccess(activation ? 'Your account is active.' : 'Your password has been updated.');
          onPasswordSet();
        }
      }
    } catch (failure) {
      if (!signal.aborted) {
        if (signIn) {
          setError('Could not sign in. Check your email and password and try again.');
        } else if (redeem && failure instanceof ApiError && failure.status === 401) {
          setRejectedLink(true);
        } else {
          setError('The request could not be completed. Try again.');
        }
      }
    } finally {
      request.current = null;
      if (!signal.aborted) {
        setBusy(false);
      }
    }
  }

  return (
    <Panel title={redeem ? 'Set a new password' : 'Account access'}>
      {unusable && (
        <Notice tone="danger">
          <p role="alert">This link is invalid, expired, or has already been used.</p>
          {activation ? <p>Ask your administrator to reissue your invitation.</p>
            : <a href="/forgot-password">Request another reset link</a>}
        </Notice>
      )}
      {success && <StatusRegion><Notice tone="success">{success}</Notice></StatusRegion>}
      {!unusable && !success && (
        <form className="record-form" onSubmit={submit} aria-busy={busy}>
          {!redeem && <TextField label="Email" name="email" type="email" required
            autoComplete={signIn ? 'username' : 'email'} />}
          {!recovery && <TextField label={signIn ? 'Password' : 'New password'} name="password"
            type="password" required minLength={redeem ? 15 : undefined} maxLength={128}
            autoComplete={signIn ? 'current-password' : 'new-password'}
            hint={redeem ? 'Use 15–128 characters.' : undefined} error={passwordError || undefined} />}
          {redeem && <TextField label="Confirm new password" name="confirm" type="password"
            required maxLength={128} autoComplete="new-password" />}
          {error && <p className="field-error" role="alert">{error}</p>}
          <button className="button button-primary" type="submit" disabled={busy}>
            {busy ? 'Submitting…' : recovery ? 'Request reset link' : accessTitles[path]}
          </button>
        </form>
      )}
      {signIn ? <a href="/forgot-password">Forgot password?</a>
        : <a href="/sign-in">Return to sign in</a>}
    </Panel>
  );
}
